// What the mod knows about one agent, gathered from its spawn, its model
// requests and its tool calls.
export type AgentRow = {
  /** When this run began: the spawn, or the first model request seen. Milliseconds. */
  startedAt?: number
  /** When its last model response arrived: an idle agent leaves the list 30s later. */
  seenAt?: number
  model?: string
  effort?: string | number
  /** Input tokens its last response was answered over: how full its context is. */
  tokens?: number
  /** What its last tool call was doing. */
  activity?: string
  /** The git toplevel it works in, once it has touched one that is not the session's. */
  cwd?: string
  /** That checkout's repository folder name. */
  repo?: string
  branch?: string
}

// The session's own repo and branch: what a row shows for an agent that has not
// left the session's directory.
export type SessionView = {
  repo?: string
  branch?: string
}

declare module 'claude-code' {
  interface PluginState {
    'moallemi-agent-rows': { agents: Record<string, AgentRow>; session: SessionView; tick: number }
  }
}
