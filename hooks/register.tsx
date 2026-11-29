import { atom, read, update } from 'claude-code'
import type { AgentInfo, EngineInterface, Register, Timer, ToolCallInput } from 'claude-code'

import type { AgentRow, SessionView } from '../types'

// One record per agent id: what its spawn, its model requests and its tool calls told us.
const agents = atom({ plugin: 'moallemi-agent-rows', key: 'agents' } as const, {} as Record<string, AgentRow>)
// The session's own repo and branch.
const session = atom({ plugin: 'moallemi-agent-rows', key: 'session' } as const, {} as SessionView)
// Bumped by the timer while agents are listed, so elapsed times move and ended agents leave.
const tick = atom({ plugin: 'moallemi-agent-rows', key: 'tick' } as const, 0)

const TICK_MS = 5000
// An idle agent stays listed this long after its last response, as the agent panel keeps it.
const IDLE_SHOWN_MS = 30_000
// The status line's own colors: 256-color 214 for the model, 141 for the branch.
const MODEL_COLOR = '#ffaf00'
const BRANCH_COLOR = '#af87ff'
const ENDED: ReadonlySet<string> = new Set(['completed', 'failed', 'killed'])

// Module-local caches (start over on a reload, which is fine): directory -> git toplevel,
// toplevel -> repository name, agent id -> the toplevel already recorded for it.
const topOf = new Map<string, string | null>()
const repoOf = new Map<string, string>()
const located = new Map<string, string>()
let rootDir: string | undefined
let timer: Timer | undefined
let isTicking = false

// ---------------------------------------------------------------- formatting

// claude-sonnet-5-5 -> "Sonnet 5.5"; claude-opus-4-1-20250805 -> "Opus 4.1"; "haiku" -> "Haiku"
function displayModel(id: string): string {
  const bare = id.replace(/^claude-/, '').replace(/\[.*\]$/, '').split('@')[0] ?? id
  const parts = bare.split('-')
  const head = parts[0] ?? bare
  const family = head.charAt(0).toUpperCase() + head.slice(1)
  const version = parts
    .slice(1)
    .filter(p => /^\d{1,2}$/.test(p))
    .join('.')
  return version ? `${family} ${version}` : family
}

function modelLabel(row: AgentRow): string {
  if (!row.model) return ''
  const model = displayModel(row.model)
  return row.effort !== undefined ? `${model} - ${row.effort}` : model
}

// 42s, 15m, 1h00, 2d03
function elapsed(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000))
  const two = (n: number) => String(n).padStart(2, '0')
  if (s < 60) return `${s}s`
  if (s < 3600) return `${Math.floor(s / 60)}m`
  if (s < 86400) return `${Math.floor(s / 3600)}h${two(Math.floor((s % 3600) / 60))}`
  return `${Math.floor(s / 86400)}d${two(Math.floor((s % 86400) / 3600))}`
}

// 950, 74k, 143.1k, 1.2M
function tokenLabel(tokens: number | undefined): string {
  if (!tokens) return ''
  if (tokens >= 1_000_000) return `${Math.floor(tokens / 100_000) / 10}M`
  if (tokens >= 1000) return `${Math.floor(tokens / 100) / 10}k`
  return String(tokens)
}

function basename(path: string): string {
  const trimmed = path.replace(/\/+$/, '')
  return trimmed.slice(trimmed.lastIndexOf('/') + 1) || '/'
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 200)
}

// How full the agent's context is, as a share of its model's window: the window the engine
// reports for the agent. Where it reports none, the row shows tokens alone.
function percentOf(row: AgentRow, agent: AgentInfo): number | undefined {
  const window = agent.contextWindowSize
  if (!row.tokens || !window) return undefined
  return Math.floor((row.tokens * 100) / window)
}

// "my-app - feature/x": the agent's own checkout once it has one, else the session's.
function whereOf(row: AgentRow, sess: SessionView): string {
  const repo = row.cwd ? row.repo : sess.repo
  const branch = row.cwd ? row.branch : sess.branch
  if (!branch) return ''
  return repo ? `${repo} - ${branch}` : branch
}

// The agent type, as the agent panel's rows named it; a teammate spawned as none by its name.
function labelOf(agent: AgentInfo): string {
  if (agent.type && agent.type !== 'teammate') return agent.type
  return agent.name ?? agent.type ?? agent.id
}

// What a tool call is doing, in a few words. The engine's own activity line is not
// given to a mod, so this stands in for it: Bash's description, else the tool and its target.
function activityOf(e: ToolCallInput): string {
  const fields = e as unknown as Record<string, unknown>
  const text = (key: string): string | undefined => {
    const value = fields[key]
    return typeof value === 'string' && value ? value : undefined
  }
  const file = (key: string): string => {
    const path = text(key)
    return path ? basename(path) : 'a file'
  }
  const tool: string = e.tool
  switch (tool) {
    case 'Bash':
      return oneLine(text('description') ?? text('command') ?? 'Bash')
    case 'Read':
      return `Reading ${file('file_path')}`
    case 'Edit':
      return `Editing ${file('file_path')}`
    case 'Write':
      return `Writing ${file('file_path')}`
    case 'NotebookEdit':
      return `Editing ${file('notebook_path')}`
    case 'Grep':
      return oneLine(`Searching for ${text('pattern') ?? 'a pattern'}`)
    case 'Glob':
      return oneLine(`Finding ${text('pattern') ?? 'files'}`)
    case 'Agent':
      return oneLine(`Dispatching ${text('description') ?? text('subagent_type') ?? 'an agent'}`)
    case 'Skill':
      return oneLine(`Running skill ${text('skill') ?? ''}`)
    case 'WebSearch':
      return oneLine(`Searching the web for ${text('query') ?? ''}`)
    case 'WebFetch':
      return oneLine(`Fetching ${text('url') ?? 'a page'}`)
    default:
      // mcp__github__create_issue -> "github: create_issue"
      return tool.startsWith('mcp__') ? tool.slice(5).replace('__', ': ') : tool
  }
}

// ------------------------------------------------------------------ tracking

// Merges what is defined in `patch` into the agent's record; writes only on a change.
async function remember($: EngineInterface, id: string, patch: AgentRow): Promise<void> {
  const entries = Object.entries(patch).filter(([, value]) => value !== undefined)
  const current: Record<string, unknown> = (await read($, agents))[id] ?? {}
  if (entries.every(([key, value]) => current[key] === value)) return
  const defined = Object.fromEntries(entries) as AgentRow
  await update($, agents, all => ({ ...all, [id]: { ...all[id], ...defined } }))
}

async function git($: EngineInterface, dir: string, args: string[]): Promise<string | undefined> {
  try {
    const run = await $.process.run(['git', '-C', dir, ...args], {
      env: { GIT_OPTIONAL_LOCKS: '0' },
      timeoutMs: 3000,
    })
    return run.exitCode === 0 ? run.stdout.trim() || undefined : undefined
  } catch {
    return undefined
  }
}

// The branch a checkout is on, or its short commit when detached.
async function branchOf($: EngineInterface, top: string): Promise<string | undefined> {
  return (await git($, top, ['symbolic-ref', '--short', 'HEAD'])) ?? (await git($, top, ['rev-parse', '--short', 'HEAD']))
}

// The session's project root: the checkout an agent starts in.
async function rootOf($: EngineInterface): Promise<string> {
  rootDir ??= await $.session.root()
  return rootDir
}

// What a checkout is called: its repository's folder name. A worktree answers for the
// repository it belongs to.
async function repoName($: EngineInterface, top: string): Promise<string> {
  const known = repoOf.get(top)
  if (known) return known
  const common = await git($, top, ['rev-parse', '--path-format=absolute', '--git-common-dir'])
  const main = common && /\/\.git\/?$/.test(common) ? common.replace(/\/\.git\/?$/, '') : top
  const name = basename(main)
  repoOf.set(top, name)
  return name
}

// The absolute paths a tool call touches, most specific first.
function pathsOf(e: ToolCallInput): string[] {
  switch (e.tool) {
    case 'Edit':
    case 'Write':
    case 'Read':
      return [e.file_path]
    case 'NotebookEdit':
      return [e.notebook_path]
    case 'Bash':
      return e.command.match(/\/[A-Za-z0-9._~/@+-]+/g) ?? []
    default: {
      // Glob and Grep carry an optional `path`; any other tool with one is treated alike.
      const path = (e as { path?: unknown }).path
      return typeof path === 'string' ? [path] : []
    }
  }
}

// The git toplevel that contains `path` (a file or a directory), or null.
async function toplevelOf($: EngineInterface, path: string): Promise<string | null> {
  if (!path.startsWith('/')) return null
  const stat = await $.fs.stat(path).catch(() => undefined)
  let dir: string
  if (stat?.kind === 'dir') dir = path
  else if (stat) dir = path.slice(0, path.lastIndexOf('/')) || '/'
  else return null
  const cached = topOf.get(dir)
  if (cached !== undefined) return cached
  const top = (await git($, dir, ['rev-parse', '--show-toplevel'])) ?? null
  topOf.set(dir, top)
  return top
}

// The checkout a tool call shows its agent working in, when it is a new one and not the
// session's own (an agent that makes its own worktree with git says nothing of it at its spawn).
async function locate($: EngineInterface, agentId: string, e: ToolCallInput): Promise<AgentRow> {
  const root = await rootOf($)
  for (const path of pathsOf(e)) {
    const top = await toplevelOf($, path)
    if (!top || top === root) continue
    if (located.get(agentId) === top) return {}
    located.set(agentId, top)
    return { cwd: top, repo: await repoName($, top), branch: await branchOf($, top) }
  }
  return {}
}

async function refreshSession($: EngineInterface): Promise<void> {
  const root = await rootOf($)
  const top = (await git($, root, ['rev-parse', '--show-toplevel'])) ?? root
  const fresh: SessionView = {
    repo: await repoName($, top),
    branch: await branchOf($, top),
  }
  const current = await read($, session)
  const isSame = current.repo === fresh.repo && current.branch === fresh.branch
  if (!isSame) await update($, session, () => fresh)
}

// Whether an agent has a row: every agent that has not ended, an idle one for 30s.
function isShown(agent: AgentInfo, row: AgentRow | undefined, now: number): boolean {
  if (ENDED.has(agent.status)) return false
  if (agent.status !== 'idle') return true
  return now - (row?.seenAt ?? row?.startedAt ?? 0) < IDLE_SHOWN_MS
}

// One period of the timer: re-reads what goes stale by itself (the session's and each
// listed agent's branch), then bumps `tick` so the band draws again. Stops the timer
// once no agent is listed; a spawn or an agent's next request starts it again.
async function refresh($: EngineInterface): Promise<void> {
  if (isTicking) return
  isTicking = true
  try {
    const now = await $.clock.now()
    const known = await read($, agents)
    const shown = (await $.agent.list()).filter(agent => isShown(agent, known[agent.id], now))
    if (shown.length === 0) {
      timer?.cancel()
      timer = undefined
    } else {
      await refreshSession($)
      for (const agent of shown) {
        const row = known[agent.id]
        if (!row?.cwd) continue
        const branch = await branchOf($, row.cwd)
        if (branch && branch !== row.branch) await remember($, agent.id, { branch })
      }
    }
    await update($, tick, n => n + 1)
  } catch {
    // A period that fails is skipped; the next one tries again.
  } finally {
    isTicking = false
  }
}

function wake($: EngineInterface): void {
  if (timer) return
  timer = $.clock.every(TICK_MS, () => {
    void refresh($)
  })
  // The first period, now: the session's repo and branch are known before the first row.
  $.clock.after(0, () => {
    void refresh($)
  })
}

// ------------------------------------------------------------------- drawing

type Line = { agent: AgentInfo; prefix: string }

// Parents before their children, each child under a tree mark, as the agent panel nests them.
function arrange(shown: AgentInfo[]): Line[] {
  const ids = new Set(shown.map(agent => agent.id))
  const children = new Map<string, AgentInfo[]>()
  for (const agent of shown) {
    const parent = agent.parentId && ids.has(agent.parentId) ? agent.parentId : ''
    children.set(parent, [...(children.get(parent) ?? []), agent])
  }
  const lines: Line[] = []
  const walk = (parent: string, indent: string): void => {
    const list = children.get(parent) ?? []
    list.forEach((agent, i) => {
      const isLast = i === list.length - 1
      const isRoot = parent === ''
      lines.push({ agent, prefix: isRoot ? '' : `${indent}${isLast ? '└' : '├'} ` })
      walk(agent.id, isRoot ? '' : `${indent}${isLast ? ' ' : '│'} `)
    })
  }
  walk('', '')
  return lines
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const result = await next(e)
    try {
      rootDir = await $.session.root()
      // After a reload agents may already be running; with none, the first period stops it.
      wake($)
    } catch {
      // The root is asked for again at the first tool call.
    }
    return result
  })

  // The spawn is when an agent's clock starts, and names the model it will run on.
  on('agent.spawn', async ($, e, next) => {
    const result = await next(e)
    try {
      if ('agentId' in result && result.agentId) {
        await remember($, result.agentId, { startedAt: await $.clock.now(), model: result.model })
        wake($)
      }
    } catch {
      // The row fills in from the agent's first request instead.
    }
    return result
  }).catch(($, e, next) => next(e)) // a failure here never blocks the spawn

  // Every model request of a subagent's loop names the model and effort in force, and its
  // response says how many tokens it was answered over: how full that agent's context is.
  on('turn.step', async function* ($, e, next) {
    const id = e.agentId
    if (!id) return yield* next(e)
    try {
      const known = (await read($, agents))[id]
      await remember($, id, {
        model: e.model,
        effort: e.effort,
        startedAt: known?.startedAt ?? (await $.clock.now()),
      })
      wake($)
    } catch {
      // Bookkeeping never stands in the way of the request.
    }
    const result = yield* next(e)
    try {
      const usage = result.usage
      await remember($, id, {
        seenAt: await $.clock.now(),
        tokens: usage
          ? usage.input_tokens + usage.cache_read_input_tokens + usage.cache_creation_input_tokens
          : undefined,
      })
    } catch {
      // As above.
    }
    return result
  })

  // A subagent's tool call says what it is doing and reveals the checkout it works in.
  on('tool.call', async ($, e, next) => {
    if (e.agentId) {
      try {
        await remember($, e.agentId, { activity: activityOf(e), ...(await locate($, e.agentId, e)) })
      } catch {
        // The row keeps what it had.
      }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  // One row per listed agent, above the prompt. The reads subscribe the band: a change to
  // an agent's record, the session's, or the timer's tick draws it again.
  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)

    const known = await read($, agents)
    const sess = await read($, session)
    await read($, tick)
    const now = await $.clock.now()
    const shown = (await $.agent.list()).filter(agent => isShown(agent, known[agent.id], now))
    if (shown.length === 0) return next(e)

    const viewed = e.props.view?.agentId
    const lines = arrange(shown).map(({ agent, prefix }) => {
      const row = known[agent.id] ?? {}
      const percent = percentOf(row, agent)
      return {
        agent,
        percent,
        name: `${prefix}${agent.id === viewed ? '●' : '○'} ${labelOf(agent)}`,
        model: modelLabel(row),
        elapsed: row.startedAt ? elapsed(now - row.startedAt) : '',
        tokens: tokenLabel(row.tokens),
        percentLabel: percent === undefined ? '' : `${percent}%`,
        where: whereOf(row, sess),
        // Before its first tool call, the task it was given.
        activity: row.activity ?? oneLine(agent.description ?? ''),
      }
    })
    const widest = (pick: (line: (typeof lines)[number]) => string): number =>
      Math.max(0, ...lines.map(line => pick(line).length))
    const nameWidth = widest(line => line.name)
    const modelWidth = widest(line => line.model)
    const whereWidth = widest(line => line.where)

    const { Box, Text } = $.ui.resolve(e)

    return (
      <Box flexDirection="column">
        {lines.map(line => {
          const isViewed = line.agent.id === viewed
          // green, then yellow past 75% of the window, red past 90%: the footer's own scale
          const tone =
            line.percent === undefined
              ? {}
              : { color: line.percent >= 90 ? 'error' : line.percent >= 75 ? 'warning' : 'success' }
          return (
            <Text
              wrap="truncate-end"
              dimColor={!isViewed && line.agent.status === 'idle'}
              {...(isViewed ? { weight: 'bold' as const } : {})}
            >
              {`${line.name.padEnd(nameWidth)}  `}
              {modelWidth > 0 ? <Text color={MODEL_COLOR}>{`${line.model.padEnd(modelWidth)}  `}</Text> : null}
              {`${line.elapsed.padStart(5)}  `}
              <Text {...tone}>{`${line.tokens.padStart(6)} ${line.percentLabel.padStart(4)}  `}</Text>
              {whereWidth > 0 ? <Text color={BRANCH_COLOR}>{`${line.where.padEnd(whereWidth)}  `}</Text> : null}
              {line.activity ? line.activity : null}
            </Text>
          )
        })}
      </Box>
    )
  })
}
