# Ruflo

Optional Ruflo coordination for conversations, off by default. Ruflo never does a run's work and
never calls a model: Happy does the work, and Ruflo, given only its task and session tools, records
each run and checkpoints the conversation's session in a home of its own. Turning Ruflo off, or
removing it, leaves Happy exactly as it was.

```
            machine switch  [feature.ruflo] enabled   (off by default, this machine only)
                  │
                  ▼
 run starts ─▶ decide ─▶ noRuntime › turnedOff › conversationOff › projectNotEligible
                  │        › agentLimit › usageLimit › breakerOpen / halfOpenProbeBusy
                  │
         allowed  ▼                                     refused by a limit or the breaker
   ┌──────────────────────────────┐                     ┌─────────────────────────────┐
   │ one MCP server per           │                     │ ledger: done, native,       │
   │ conversation, own process    │                     │ with the refusal            │
   │ group, env built from nothing│                     └─────────────────────────────┘
   │ task_create  → ledger running│
   └──────────────┬───────────────┘
 run ends ─▶ task_complete / task_cancel → ledger done (ruflo)
 switch off ─▶ cancel pending tasks, session_save, ledger done (native), SIGTERM group,
               SIGKILL group and descendants after the grace period
```

## What it owns

`rufloHome` (from the config module, `<agent home>/ruflo`) holds everything Ruflo ever writes:

```
ruflo/
  runtime/          npm ci of runtime/package.json + package-lock.json (ruflo@3.82.0)
  bin/node          the only program on Ruflo's search path
  conversations/<agent id>/
    home/  xdg/{config,data,cache,state}/  tmp/
    project/        Ruflo's cwd and project root; .claude-flow/ store and sessions
    xdg/config/ruflo/policy-trust/   Ruflo's per-project trust material
  npm-cache/  install-home/
```

Four tables hold the rest: the breaker (`happy_agent_ruflo_state`, compare-and-swap by version),
the process groups the supervisor started (`happy_agent_ruflo_process`), each conversation's switch
(`happy_agent_ruflo_conversation`), and the run ledger (`happy_agent_ruflo_operation`).

## Switches and limits

- `[feature.ruflo]` in the machine's `happy.toml`: `enabled` (false), `max_agents` (4 servers),
  `max_operations_per_hour` (120 runs Ruflo takes on), `projects` (Happy project IDs or repository
  paths; empty means none). A repository's `happy.toml` cannot set any of it. `setEnabled` writes
  the live switch to `runtime.toml`.
- A conversation's own switch, `setConversationEnabled`, is off until set. The machine switch
  outranks it: with the machine switch off nothing starts, whatever a conversation says.
- Ruflo never changes a conversation's model, effort, speed, permission mode, account, or cost
  route. The module contributes no tools and no prompt; its only hooks are `afterStart`,
  `beforeAgentLoop`, `afterAgentSettled`, `agentArchived`, and `agentErased`.

## Processes

- Each server is `node runtime/node_modules/ruflo/bin/ruflo.js mcp start --tools task,session`,
  started detached so it leads its own process group, with an environment built from nothing:
  conversation-private `HOME`/XDG/`TMPDIR`, `PATH` of `bin/` plus the system directories (checked
  to contain no `claude`, `codex`, `gemini`, `opencode`, `ollama`, or `grok`), no credential or
  provider key, `RUFLO_DAEMON_AUTOSTART=0`, telemetry and update checks off. The project directory
  carries `claude-flow.config.json` with `daemon.autostart: false`, which is also Ruflo's project
  marker, so Ruflo anchors there and never walks up into a directory of the person's.
- `--tools` only narrows what Ruflo advertises; every tool stays callable. The supervisor is the
  server's only client, and `RufloMcpConnection.call` refuses anything outside
  `RUFLO_ALLOWED_TOOLS` (`task_create`, `task_complete`, `task_cancel`, `task_list`,
  `session_save`). `managed_agent_*`, `agent_execute`, providers, shell, and network tools are
  never sent.
- A server is recorded (PID, PGID, `ps` start time, daemon life) before it is used. A stop takes
  the process tree before signalling: every member of each owned group and every descendant,
  never the daemon, its ancestors, or its group. SIGTERM goes to the groups and loose
  descendants; SIGKILL follows after the grace period to the same groups and whatever is left;
  survivors are reported. Ruflo's own `daemon stop --all` is never used.
- A record is trusted only while its PID still has the recorded start time, or its group still
  has members. A process with no record is Ruflo's only when it is running this installation's
  runtime: a command line that starts with `bin/node`, or the real file it links to (which is
  what Ruflo relaunches itself on), followed by a script under `<rufloHome>/runtime/node_modules/`,
  such as a daemon Ruflo started on its own. A process that merely names such paths (a `tail`, an
  editor, a search) is never taken, and a group is taken whole only when its leader is Ruflo's. A stop freezes the owned tree with SIGSTOP until a listing shows nothing new, so a
  fork during the stop cannot escape it, and freezes it again before SIGKILL. A server that does
  not lead its own group is refused at start and killed through its own handle.
- At startup, when `rufloHome` exists, the module releases a breaker probe a previous daemon life
  held, hands that life's unfinished runs to Happy, forgets finished runs older than 7 days, and
  stops every recorded group from another life and every unrecorded runtime process.
- Every full stop advances a stop generation, and every conversation stop that conversation's. A
  start remembers both before it decides and gives up, before spawning and again before using the
  server, when either moved or a switch is off; so no stop is ever overtaken by a start already
  under way. A server whose switch is off is stopped when idle even if it still holds a run.

## Runs

The operation ID of a run is `loop:<agent id>:<loop id>`. The ledger row is inserted once; repeated
calls return it. A task is attached to a run only while Ruflo still holds the run, so a stop that
lands in between wins. Switching off — machine or conversation, or daemon shutdown — first lets
Ruflo cancel every pending Happy task and save a session checkpoint (bounded to 3 s), then marks
each running run `done`/`native`, then stops the processes. The run itself never stops: Happy was
doing it all along, so nothing is repeated. A task created too late to be cancelled is cancelled
by reconciliation the next time the conversation's server starts.

## Circuit breaker

Three consecutive failures open it for 30 s; then exactly one probe is let through (a lease that
names the daemon life and the run, and expires after 60 s). Only the probe's own outcome changes
the phase: its success closes the breaker, its failure reopens it. Results of other calls, such as
finishing an older run on a server that was already up, are counted only while the breaker is
closed. Failures are a server that does not start, exits on its own, or answers a tool call with
an error or not in time; a server that dies under a call is counted once, by its exit. A stop the
supervisor asked for is never a failure, and a probe a stop interrupted is given back. `verdict`
only reads; `beginOperation` acquires. Every change is a compare-and-swap, so two writers cannot
both take the probe.

## Install and rollback

- `install` builds the runtime with `npm ci --ignore-scripts --omit=optional` from the committed
  lock, after checking that the lock pins `ruflo` and `@claude-flow/cli` 3.82.0 at their reviewed
  integrity, then swaps it in and links `bin/node`. It needs Node.js and npm, and network access
  to the registry.
- `rollback` switches the machine off, stops everything, hands every run to Happy, removes each
  conversation's `policy-trust`, then the whole of `rufloHome`, and clears the switch, breaker,
  and process rows. It is also scheduled as a durable function, so it finishes after a crash.

## Retention

Finished runs older than 7 days leave the ledger at startup; running ones stay until handed off.
Each stop writes one checkpoint, and only a conversation's 5 newest are kept. Deleting a
conversation removes its Ruflo home and switch.

## Not covered

- Windows: the runtime reports missing there; process groups are POSIX.
- Ruflo's own network use is limited by its environment (update checks, telemetry, and model
  downloads off) and by the tools it may be asked to run, not by a sandbox.
- The module is not registered in the daemon's runtime assembly, which `AGENTS.md` locks; until
  a person decides that, the daemon never loads it and behaves exactly as it does without Ruflo.
- There is no Happy Agent API route for these switches yet; adding one is an `API.md` change.
- Ruflo runs as the same user: it can read any file of the person's by absolute path. Its tools
  are limited to task and session bookkeeping, but there is no filesystem sandbox around it.
- No gym scenario covers it, and the real-process tests run on Node, not on the Bun build.
