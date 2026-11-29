import type { AgentInfo, On, ToolCallArgs } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

const WS = '/work/site'
const REPO = '/work/my-app'
const TOP = `${REPO}/.worktrees/part-a`

type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
  model: string
} | null

// What the test changes as it goes: the agents the engine lists, the branch the
// worktree is on, the usage the next response reports, the id the next spawn gets.
type World = { list: AgentInfo[]; branch: string; usage: Usage; nextId: string; spawnModel: string }

type AgentExtras = {
  parentId?: string
  status?: AgentInfo['status']
  description?: string
  contextWindowSize?: number
}

// A complete AgentInfo, as the engine lists one, with the fields the mod reads overridable.
function agent(id: string, type: string, rest: AgentExtras = {}): AgentInfo {
  return {
    id,
    type,
    description: `task of ${id}`,
    status: 'running',
    kind: 'local_agent',
    taskStatus: 'running',
    label: type,
    startTime: 0,
    cwd: WS,
    tokenCount: 0,
    tokenSamples: [],
    hasRow: true,
    ...rest,
  }
}

// Nothing sits beneath the mod: each hook here stands for the engine.
function engine(on: On, world: World): void {
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('session.root', () => ({ value: WS }))
  on('fs.stat', (_, e) => ({ value: { kind: e.path === TOP ? 'dir' : 'file', size: 1, mtimeMs: 0, isLink: false } }))
  on('process.run', (_, e) => {
    const dir = e.argv[2] ?? ''
    const inWorktree = dir.startsWith(TOP)
    let out = ''
    if (e.argv.includes('--show-toplevel')) out = inWorktree ? TOP : WS
    else if (e.argv.includes('--git-common-dir')) out = dir.startsWith(REPO) ? `${REPO}/.git` : `${WS}/.git`
    else if (e.argv.includes('symbolic-ref')) out = inWorktree ? world.branch : 'main'
    return { value: { exitCode: 0, stdout: `${out}\n`, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.call', () => ({ result: {} }))
  on('agent.list', () => ({ value: world.list }))
  on('agent.spawn', () => ({ model: world.spawnModel, agentId: world.nextId }))
  on('turn.step', async function* (_, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: 'end_turn' as const, usage: world.usage }
  })
}

// The whole text of each row of the band, top to bottom, and the row elements themselves.
type Drawn = { type?: string; props?: Record<string, unknown>; children?: unknown[] }

function textOf(node: unknown): string {
  if (typeof node === 'string') return node
  if (node === null || typeof node !== 'object') return ''
  return ((node as Drawn).children ?? []).map(textOf).join('')
}

// The band stacks one part per plugin that drew one: the mod's own is the Box marked as
// its part, and its rows are that Box's Texts. No such part: the mod drew nothing.
function rowsOf(tree: unknown): Drawn[] {
  const node = tree as (Drawn & { part?: { plugin?: string } }) | string | null
  if (node === null || typeof node !== 'object') return []
  if (node.part?.plugin === 'moallemi-agent-rows') {
    return ((node.children ?? []) as Drawn[]).filter(child => child?.type === 'Text')
  }
  return (node.children ?? []).flatMap(rowsOf)
}

function band(view: { agentId?: string } = {}) {
  return {
    plugin: 'moallemi-agent-rows',
    surface: 'terminal' as const,
    component: 'AbovePrompt' as const,
    props: {
      view,
      hasSurvey: false,
      isCollapsed: false,
      isWorking: true,
      maxRows: 10,
      bodyColumns: 200,
      scroll: { offset: 0, bodyRows: 10 },
    },
  }
}

async function step($: Engine, agentId: string, model: string): Promise<void> {
  const stream = $.turn.step({ turnId: 't1', index: 0, model, effort: 'high', messageCount: 1, agentId })
  for await (const _ of stream) {
    // no chunks beneath
  }
  await stream.result
}

test('live agents are listed nested, each with its model, tokens, checkout and activity', async ($, on) => {
  const world: World = {
    list: [],
    branch: 'feature/part-a',
    usage: null,
    nextId: 'lead',
    spawnModel: 'claude-opus-5-5',
  }
  engine(on, world)
  const clock = mock.clock(on, { now: 1_000_000 })

  await $.session.start({ cwd: WS, surface: 'terminal', isInteractive: true })

  // The lead is spawned; it has made no request yet.
  const spawn = { prompt: 'land it', description: 'Ship the settings page', subagentType: 'coordinator' }
  await $.agent.spawn(spawn as unknown as Parameters<Engine['agent']['spawn']>[0])
  world.list = [
    agent('lead', 'coordinator', { description: 'Ship the settings page', status: 'waiting' }),
    agent('b1', 'builder', { parentId: 'lead', contextWindowSize: 1_000_000 }),
    agent('old', 'planner', { status: 'completed' }),
  ]

  // The builder: one request answered over 74k tokens, then a shell call in its worktree.
  world.usage = {
    input_tokens: 1000,
    output_tokens: 500,
    cache_read_input_tokens: 70_000,
    cache_creation_input_tokens: 3000,
    model: 'claude-sonnet-5-5',
  }
  await step($, 'b1', 'claude-sonnet-5-5')
  await $.tool.call({
    tool: 'Bash',
    command: `cd ${TOP} && npm test`,
    description: 'Running the unit tests',
    agentId: 'b1',
  })

  // A response that carried no usage leaves the tokens as they were.
  world.usage = null
  await step($, 'b1', 'claude-sonnet-5-5')

  await clock.advance(125_000)

  const ui = await $.ui.mount(band())
  const rows = rowsOf(await ui.drawn()).map(textOf)
  expect(rows.length).toBe(2)

  const [lead = '', builder = ''] = rows
  // The lead: its type, the model its spawn named, the session's repo and branch, its task.
  expect(lead).toMatch(/^○ coordinator\s+Opus 5\.5\s+2m\s+site - main\s+Ship the settings page$/)
  // The builder: under a tree mark, with everything its request and its call told.
  expect(builder).toMatch(
    /^└ ○ builder\s+Sonnet 5\.5 - high\s+2m\s+74k\s+7%\s+my-app - feature\/part-a\s+Running the unit tests$/,
  )
  // The ended agent has no row.
  expect(rows.some(row => row.includes('planner'))).toBe(false)
  await ui.unmount()

  // The worktree moves to another branch: the next period of the timer picks it up.
  world.branch = 'feature/part-b'
  await clock.advance(5000)
  const later = await $.ui.mount(band())
  expect(rowsOf(await later.drawn()).map(textOf)[1]).toMatch(/my-app - feature\/part-b/)
  await later.unmount()

  // With the builder's transcript in view, its row is the marked, bold one.
  const viewing = await $.ui.mount(band({ agentId: 'b1' }))
  const [leadRow, builderRow] = rowsOf(await viewing.drawn())
  expect(textOf(builderRow)).toMatch(/^└ ● builder/)
  expect(builderRow?.props?.weight).toBe('bold')
  expect(textOf(leadRow)).toMatch(/^○ coordinator/)
  expect(leadRow?.props?.weight).toBeUndefined()
  await viewing.unmount()
})

test('an agent the engine reports no window for shows tokens and no percentage', async ($, on) => {
  const world: World = {
    list: [agent('h1', 'Explore')],
    branch: 'main',
    usage: {
      input_tokens: 2000,
      output_tokens: 10,
      cache_read_input_tokens: 10_000,
      cache_creation_input_tokens: 0,
      model: 'claude-haiku-5-5',
    },
    nextId: 'h1',
    spawnModel: 'claude-haiku-5-5',
  }
  engine(on, world)
  mock.clock(on, { now: 5000 })

  await $.session.start({ cwd: WS, surface: 'terminal', isInteractive: true })
  await step($, 'h1', 'claude-haiku-5-5')

  const ui = await $.ui.mount(band())
  const [row = ''] = rowsOf(await ui.drawn()).map(textOf)
  expect(row).toMatch(/^○ Explore\s+Haiku 5\.5 - high\s+0s\s+12k\s/)
  expect(row.includes('%')).toBe(false)
  await ui.unmount()
})

test('the percentage is a share of the window the engine reports for the agent', async ($, on) => {
  const world: World = {
    list: [agent('f1', 'general-purpose', { contextWindowSize: 200_000 })],
    branch: 'main',
    usage: {
      input_tokens: 0,
      output_tokens: 10,
      cache_read_input_tokens: 160_000,
      cache_creation_input_tokens: 0,
      model: 'claude-sonnet-5-5',
    },
    nextId: 'f1',
    spawnModel: 'claude-sonnet-5-5',
  }
  engine(on, world)
  const clock = mock.clock(on, { now: 5000 })

  await $.session.start({ cwd: WS, surface: 'terminal', isInteractive: true })
  await step($, 'f1', 'claude-sonnet-5-5')
  await clock.settle()

  const ui = await $.ui.mount(band())
  const [row = ''] = rowsOf(await ui.drawn()).map(textOf)
  // 160k of the 200k window the engine reports for this agent, whatever its model.
  expect(row).toMatch(/Sonnet 5\.5 - high\s+0s\s+160k\s+80%/)
  await ui.unmount()
})

test('with no live agent the band is left to the engine, and an idle one leaves after 30s', async ($, on) => {
  const world: World = {
    list: [agent('done', 'planner', { status: 'completed' })],
    branch: 'main',
    usage: null,
    nextId: 'i1',
    spawnModel: 'claude-opus-5-5',
  }
  engine(on, world)
  const clock = mock.clock(on, { now: 1000 })
  // Stands for the engine drawing where the mod draws nothing.
  on('ui.render', ($, e) => {
    const { Text } = $.ui.resolve(e)
    return <Text>engine</Text>
  })

  await $.session.start({ cwd: WS, surface: 'terminal', isInteractive: true })

  const none = await $.ui.mount(band())
  expect((await none.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  expect(rowsOf(await none.drawn()).length).toBe(0)
  await none.unmount()

  // An idle agent that answered just now is still listed...
  world.list = [agent('i1', 'explorer', { status: 'idle' })]
  await step($, 'i1', 'claude-opus-5-5')
  const fresh = await $.ui.mount(band())
  expect(rowsOf(await fresh.drawn()).map(textOf)[0]).toMatch(/^○ explorer/)
  await fresh.unmount()

  // ...and gone half a minute later.
  await clock.advance(31_000)
  const stale = await $.ui.mount(band())
  expect((await stale.find({ type: 'Text', text: /engine/ }))?.text).toBe('engine')
  expect(rowsOf(await stale.drawn()).length).toBe(0)
  await stale.unmount()
})

test('a band already on screen gains a row when an agent starts and loses it when the agent ends', async ($, on) => {
  const world: World = { list: [], branch: 'main', usage: null, nextId: 'n1', spawnModel: 'claude-opus-5-5' }
  engine(on, world)
  const clock = mock.clock(on, { now: 1000 })

  await $.session.start({ cwd: WS, surface: 'terminal', isInteractive: true })
  await clock.settle()

  // The main view with nobody running: the mod draws nothing.
  const ui = await $.ui.mount(band())
  expect(rowsOf(await ui.drawn()).length).toBe(0)

  // An agent starts while that band is on screen: the same mount shows its row.
  world.list = [agent('n1', 'planner')]
  await step($, 'n1', 'claude-opus-5-5')
  await clock.settle()
  expect(rowsOf(await ui.drawn()).map(textOf)[0]).toMatch(/^○ planner\s+Opus 5\.5 - high/)

  // It ends: the next period of the timer takes the row away.
  world.list = [agent('n1', 'planner', { status: 'completed' })]
  await clock.advance(5000)
  expect(rowsOf(await ui.drawn()).length).toBe(0)
  await ui.unmount()
})
