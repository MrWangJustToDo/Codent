# Hooks

Run a shell command at a moment in the agent's lifecycle — format after an edit, lint before a
commit, refuse a dangerous command — **without writing a TypeScript extension**. One JSON file.

```jsonc
// .agents/hooks.json
{
  "version": 1,
  "hooks": [
    { "event": "tool:after", "tools": ["edit_file", "write_file"], "paths": "\\.tsx?$", "command": "cd \"$CODENT_CWD\" && npx prettier --write \"$CODENT_FILE\"" }
  ]
}
```

## Where the file lives

| File | Scope | Notes |
|------|-------|-------|
| `<workspace>/.agents/hooks.json` | project | committed with the repo, shared by everyone working on it |
| `~/.codent/hooks.json` | user | **outside** the workspace: readable by the agent, never writable by it — otherwise a `hooks.json` the agent can edit is command execution that survives into later sessions |
| `hooks.path` in your config | explicit | one extra file, loaded last; `~` is expanded. It must live inside a root the workspace fs can read (the workspace, `~/.agents`, or the read-only `~/.codent` on the Node host). |

Entries from all three **accumulate** (nothing is overridden). Missing files are silent — the point of
a report is that it only speaks when something is wrong.

Rebuild/restart is not required between sessions: the config is read when the extension loads.

## Entry fields

| Field | Meaning |
|-------|---------|
| `event` | the hook point (table below). Required. |
| `command` | shell command. Required. |
| `tools` | tool names, `*` allowed as a trailing prefix wildcard (`mcp__*`). Tool points only. |
| `paths` | regex tested against the tool call's `path` argument (POSIX, workspace-relative when resolvable). Tool points only. |
| `commands` | regex tested against the tool call's `command` argument (`run_command`). Tool points only. |
| `timeoutMs` | default 5000. Gates cap at 10000 (the whole interceptor chain has 60 s); observation points cap at 30000. |
| `onError` | `deny` (default on `tool:before`), `warn` (default elsewhere), `allow`. See *Failure policy*. |
| `async` | run off the critical path. Only meaningful on observation-only points; a gate refuses it. |
| `inject` | `result` (append output to the model-visible tool result; only on `tool:after`) or `context` (deliver it with the next turn's context). Defaults to `result` for `tool:after` and log-only elsewhere. |
| `env` | extra environment for the command, merged over the inherited one. |

All filters on one entry are **ANDed**: `tools: ["edit_file"]` + `paths: "\.ts$"` fires only for a
TypeScript file edited by that tool.

## Hook points

| `event` | Fires when | Can refuse? |
|---------|-----------|-------------|
| `tool:before` | a tool call is about to run | **yes** — `exit 2` (or `onError: deny`) refuses the call and shows the output to the model |
| `tool:after` | a tool call returned | no |
| `tool:error` | a tool call failed | no |
| `prompt:submit` | a user message is admitted, **before** it reaches the transcript | **yes** — `exit 2` refuses the message and the reason is reported to the user |
| `before_agent_start` | once per user turn, before turn context is collected | no |
| `agent:stop` | the agent's own turn ended | no |
| `subagent:stop` | a subagent's turn ended | no |
| `compact:before` | a compaction (auto / manual / reactive) started | no |
| `session:bootstrap` | the session finished bootstrapping | no |
| `session:shutdown` | the session is shutting down (nothing can be queued for a later turn) | no |

`prompt:submit` covers **every** path into the transcript: direct send, force-submit, and the steer /
follow-up queues (those are admitted when queued, because a queued message is not yet a transcript row).

## What your command receives

Environment variables — usable directly in the command line, no `jq` needed:

| Variable | Value |
|----------|-------|
| `CODENT_HOOK_EVENT` | the config `event` you wrote (e.g. `tool:after`, `compact:before`) |
| `CODENT_CWD` | the directory commands run in (use `cd "$CODENT_CWD"` for path-relative tools) |
| `CODENT_FILE` | the tool call's `path` argument, when it has one |
| `CODENT_COMMAND` | the tool call's `command` argument, when it has one |
| `CODENT_TOOL_NAME` | the tool being called |
| `CODENT_AGENT_ID`, `CODENT_SESSION_ID` | identities, for a hook that wants to key its own state |
| `CODENT_HOOK_PAYLOAD` | the full payload as one line of JSON (clamped, see limits) |
| `CODENT_HOOK_PAYLOAD_FILE` | the full payload on disk, unbounded — for a hook that needs args/results |

## Exit codes

| Code | Gate points (`tool:before`, `prompt:submit`) | Observation points |
|------|--------------------------------------------|--------------------|
| `0` | allowed | fine |
| `2` | **refused**, output shown as the reason | logged |
| other | per `onError`: `deny` refuses, `warn` logs and continues | logged |

`prompt:submit` is the exception to the "other" row: only `exit 2` vetoes. Any other exit — including
a crash or timeout — admits the message (see *Failure policy*).

### Failure policy

A gate defaults to `deny`: a guard that fails open is not a guard. The exception is `prompt:submit`,
which **always** fails open on a crash or timeout — the user's own text is at stake and the transcript
never received it, so a false block loses the message irrecoverably. An explicit `exit 2` from a
`prompt:submit` hook is still a veto.

## Three recipes

**Format what was just edited** — output goes back to the model in the same turn, so it sees the diff:

```json
{
  "version": 1,
  "hooks": [
    {
      "event": "tool:after",
      "tools": ["edit_file", "write_file"],
      "paths": "\\.(ts|tsx|js|jsx)$",
      "command": "cd \"$CODENT_CWD\" && npx prettier --write \"$CODENT_FILE\"",
      "inject": "result"
    }
  ]
}
```

**Refuse a dangerous command before it runs** — `exit 2` is the veto; the message reaches the model:

```json
{
  "version": 1,
  "hooks": [
    {
      "event": "tool:before",
      "tools": ["run_command"],
      "commands": "(^|\\s)(rm\\s+-rf|git\\s+push\\s+--force|DROP\\s+TABLE)",
      "command": "echo 'refused: this command is on the project denylist' >&2; exit 2"
    }
  ]
}
```

**Lint before the turn ends** — the result is queued as context, so the next turn starts with the
failure in view:

```json
{
  "version": 1,
  "hooks": [
    {
      "event": "agent:stop",
      "command": "cd \"$CODENT_CWD\" && npx eslint . 2>&1 | tail -30",
      "inject": "context",
      "timeoutMs": 30000
    }
  ]
}
```

## Limits

- 64 entries per file; 24 KiB for `CODENT_HOOK_PAYLOAD` (the file next to it is unbounded).
- Timeouts: 5 s default, 10 s for gates, 30 s for observation points.
- A malformed entry is reported and skipped — the rest of the file still loads.
- Subagents do not load extensions, so hooks cover the **root** agent only.

## Seeing what happened

`/hooks` lists every configured entry with its run count, average time, and — for a failed entry — the
last exit code and the failure's own output. Configured-but-never-matched entries are marked
`never ran`. Failures also land in the agent log (`hooks: … exited N: …`).
