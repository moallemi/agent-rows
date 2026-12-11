# moallemi-agent-rows

A Claude Code plugin that shows your running subagents above the prompt, one row
each, nested under the agent that started them:

```
○ coordinator     Opus 5.5 - high     1h00  143.1k  14%  my-app - feature/settings  Merging the settings branch
├ ○ builder       Sonnet 5.5 - high    15m     74k   7%  my-app - part-a            Rebasing onto main
└ ● reviewer      Sonnet 5.5 - high     2m   15.8k   1%  my-app - part-b            Running the unit tests
```

The row of the agent whose transcript you are viewing is marked `●` and bold.
The band disappears when no subagent is running.

Claude Code 2.1.323 removed the `subagentStatusLine` setting, which let a script
draw rows like these inside the agent panel. A plugin cannot draw inside that
panel, so these rows sit directly above the input box instead.

## Install

At the prompt of a Claude Code terminal session:

```
/plugin install moallemi-agent-rows --marketplace moallemi/agent-rows
```

Answer `y` to add the marketplace, then pick a scope (user scope makes it load in
every session).

From a shell:

```bash
claude plugin install moallemi-agent-rows --marketplace moallemi/agent-rows
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt
box, then **Plugins**, **Add marketplace** with `moallemi/agent-rows`, then
**Add plugin**.

## What each column shows

- **Name**: the agent type (a teammate shows its name).
- **Model and effort**: from the agent's latest model request.
- **Elapsed**: time since the agent was spawned, or since its first request the
  plugin saw.
- **Tokens**: the token count Claude Code keeps for the agent, the figure its
  agent list shows (in Claude Code's words, "its latest request's input and all
  its output").
- **Percentage**: tokens over the context window Claude Code reports for the
  agent's model, green, then yellow past 75% and red past 90%. Where Claude Code
  reports no window, the row shows tokens without a percentage.
- **Checkout and branch**: the git repository the agent's tool calls work in,
  once that is a different checkout from the session's (for example a worktree
  the agent made). Until then, the session's own repository and branch. The
  name is the repository's folder; a worktree shows the repository it belongs
  to. Branches are re-read every five seconds.
- **Activity**: what the agent's last tool call was doing (a shell command's
  description, otherwise the tool and its target). Before its first tool call,
  the task it was given.

An agent that has finished leaves the list. An idle agent stays for 30 seconds
after its last response. While any agent is listed, the band redraws every five
seconds; the timer stops when none is.

## Privacy

Everything stays on your machine. The plugin reads Claude Code's own agent and
tool-call events, checks which of the paths those calls name exist, and runs
read-only `git` commands (`rev-parse`, `symbolic-ref`) in the checkouts your
agents touch. It makes no network requests and stores
nothing outside the session.

## Development

Run the plugin from a local checkout without installing it:

```bash
claude --plugin-dir /path/to/agent-rows
```

Validate it and run its tests:

```bash
claude plugin validate .
```

```bash
claude plugin test .
```

`tsconfig.json` extends `.claude-plugin/types/tsconfig.json`, which Claude Code
writes (along with the API types) the first time it loads the plugin. After that,
`tsc -p .` type-checks it.

## License

[MIT](LICENSE)
