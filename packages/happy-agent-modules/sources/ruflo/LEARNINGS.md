# Ruflo learnings

## `--tools` does not disable tools

Ruflo 3.82.0's `mcp start --tools` and `CLAUDE_FLOW_MCP_TOOLS` only filter what `tools/list`
advertises; every registered tool, `managed_agent_create` and `agent_execute` included, still runs
on `tools/call`. `mcp toggle` only prints. The module therefore treats the stdio pipe as the
boundary: it is the server's only client, and `RufloMcpConnection.call` refuses any tool outside
`RUFLO_ALLOWED_TOOLS` before anything is written. No provider key reaches Ruflo's environment and no
AI command-line tool is on its search path, so even a mistaken call could not reach a model.

## `task_list` does not return tags

Tasks are found again by `type: "happy-run"` and a description of `happy-op:<operation id>`;
`task_list` returns both and filters by type, while it drops tags.

## Trust material outlives the store

Ruflo keeps `$XDG_CONFIG_HOME/ruflo/policy-trust/<path hash>` outside the project. Losing the
project's `.claude-flow/` while keeping that directory makes every command fail with
`policy-anchor-log-missing`. Rollback removes both, and the breaker tests use exactly this failure
as a genuine Ruflo failure.

## Ruflo daemons detach and outlive their clients

In a project with a Ruflo marker, Ruflo commands start `daemon start` on their own: parent 1, its
own process group, a 12-hour lifetime. Signals to a client's group never reach it. Servers are
started with `RUFLO_DAEMON_AUTOSTART=0` and a project-level `daemon.autostart: false`, and any
process running this installation's runtime is found by its path and stopped at startup and on
every full stop. `daemon stop --all` would stop other people's daemons and is never used.

## Defects of the first prototype, and what replaced them

The QA prototype (`gate.mjs`) proved the design but had seven defects; each has a test here.

- A probe flag persisted in the half-open state locked the breaker forever after a restart (D1).
  The probe is now a lease with an owner and a deadline, released by the next daemon life.
- The breaker was read once and written without a lock; two instances granted two probes (D2).
  Every change is now a compare-and-swap on a version column.
- Process ownership lived only in memory; after a restart the off switch stopped nothing (D3).
  Groups are recorded before use and found again, with Ruflo's own detached daemons, at startup.
- SIGKILL went only to the leader and the tree was filtered by the runtime path, so descendants
  survived unseen (D4). The tree is now groups plus descendants, taken before signalling, and
  SIGKILL goes to the groups.
- A stop the supervisor asked for counted as a failure (D5). Requested stops, including a stop
  that lands while a server is still spawning, are now marked before any signal.
- Asking the breaker a question consumed the half-open probe (D6). `verdict` only reads.
- A server dying, or a tool erroring or timing out, never reached the breaker (D7). All three do.

## What the independent review of the first version found

- A process was taken as Ruflo's when its command line merely contained a path in Ruflo's home,
  with its whole group: a `tail -f` on the task store, and the session that ran it, would have
  been killed. Ownership by path now requires the shape of a running runtime, `node` plus a
  script under `runtime/node_modules/`, and a group only when its leader is Ruflo's.
- A start that had already passed the machine switch could bring a server up after the switch
  went off, and nothing would stop it. Starts now carry stop generations and recheck the switches
  before spawning and before use.
- A call that was not the probe could close an open breaker, and a crash under a call counted
  twice. Only the probe changes the phase now, and a death is counted by the exit alone.
- A stale record was signalled without checking its start time; records are checked everywhere.
- The second review found that the first fix still took a `tail` whose earlier argument ended in
  `/node`; ownership now needs the command line to start with `bin/node` or its real file. A
  probe whose server died under its own call left the breaker half-open; that death now reopens
  it. A server refused for not leading its own group stayed alive; it is now killed by its handle.
- The third review found that deleting a conversation reset its stop generation and forgot its
  switch, so a run already beginning could still start a server and recreate the home. Deleting
  now advances the generation and records the switch as off at once, before awaiting anything.

## Off must cost nothing

With the machine switch off, `beforeAgentLoop` and `afterAgentSettled` return after reading one
in-memory boolean: no database read, no process listing, no file. Startup recovery is skipped
entirely when `rufloHome` does not exist. Daemon shutdown reads nothing when no server is running.
Deleting a conversation, which is rare and never on a session's path, costs one delete of its
switch row.
