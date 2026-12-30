# gitmem-hooks

A Claude Code **plugin** that enforces the GitMem institutional memory lifecycle through hooks. Ships inside the `gitmem-mcp` npm package.

## What It Does

| Hook | Event | Behavior |
|------|-------|----------|
| **Session Start** | `SessionStart` | Detects gitmem MCP, tells Claude to auto-call `session_start` |
| **Recall Check** | `PreToolUse` | Reminds Claude to call `recall` before consequential actions |
| **Audit Trail** | `PostToolUse` | Logs LOOKED/ACTION events to append-only JSONL |
| **Close Check** | `Stop` | Blocks session end if `session_close` wasn't called |

## Installation

```bash
npx gitmem-mcp install-hooks
```

This copies the hooks plugin to `~/.claude/plugins/gitmem-hooks/`. Restart Claude Code to activate.

### Uninstall

```bash
npx gitmem-mcp uninstall-hooks
```

Removes the plugin, cleans up settings and temp state.

## Prerequisites

- **gitmem MCP server** configured in `.mcp.json` or via `--mcp-config`
- `bash` (scripts are pure bash — no Python dependency)
- On Windows: Git Bash, and `node` on the PATH.
- Several chats at once: the session start hook tells the agent to pass its chat's id to `session_start`, and the recall
  check then looks only at that chat's session. If your client's hooks name no chat, on Windows two clients that use the
  same store share the recall check. To keep them apart, set `GITMEM_CLIENT_PID` to a different number for each client,
  for both its MCP server and its hooks.

## How It Works

### Session Start Hook

On every new Claude Code session:
1. Checks `.mcp.json` for a `gitmem` or `gitmem-mcp` server entry
2. If found: injects instruction telling Claude to call `session_start`
3. If not found: outputs a graceful "not detected" message — no errors
4. Creates session state in `~/.gitmem/hook-state/<session id>/`
5. Deletes state folders unused for a day, including the `/tmp/gitmem-hooks-*` ones versions up to 1.12.0 left behind

### Recall Check Hook (PreToolUse)

Before consequential actions:
- **Bash**: `git push`, `git tag`, `npm publish`, deploy commands
- **Linear**: state changes to Done/Complete
- **Write/Edit**: `.sql` migrations, `.env` files

Two enforcement mechanisms:
1. **Confirmation gate** (hard block): If `recall()` surfaced scars but `confirm_scars()` wasn't called
2. **Recall nag** (soft reminder): If recall hasn't been called AND >10 tool calls

### Audit Trail Hook (PostToolUse)

Logs events to `~/.gitmem/hook-state/<session id>/audit.jsonl`:
- **LOOKED events**: After `recall`, `search`, `semantic_search`
- **ACTION events**: After `git push`, Linear Done transitions, `.sql`/`.env` writes

### Close Check Hook (Stop)

After each of Claude's turns:
- **Trivial so far** (5 tool calls or fewer, and 5 minutes or less) → silent
- **gitmem session still open** → one line to you, once per chat: say "closing" when you are finished
- **Closed** → silent

It never blocks and tells Claude nothing. Only you know which turn was the last.

## Session State

Tracked in `~/.gitmem/hook-state/<session id>/`. The id is the `session_id` in the hook's input; without one, no state is kept.

| File | Purpose |
|------|---------|
| `start_time` | Unix epoch of session start |
| `tool_call_count` | Counter incremented by recall-check |
| `last_nag_time` | Cooldown tracking for recall reminders |
| `close_reminded` | Set once the close reminder was shown in this chat |
| `audit.jsonl` | Append-only audit trail |

Removed by the SessionEnd hook, or by the next session start once unused for a day (a crash, or a client with no end event).

## Graceful Degradation

If gitmem MCP is not configured:
- Session start outputs informational message (no error)
- All other hooks become silent no-ops
- No errors, no blocking

## File Structure

```
hooks/
├── .claude-plugin/
│   └── plugin.json              # Plugin metadata
├── hooks/
│   └── hooks.json               # Hook registrations
├── scripts/
│   ├── session-start.sh         # SessionStart → auto-call session_start
│   ├── recall-check.sh          # PreToolUse → recall reminder + confirmation gate
│   ├── session-close-check.sh   # Stop → remind the human to close
│   ├── post-tool-use.sh         # PostToolUse → audit trail
│   ├── session-end.sh           # SessionEnd → remove this session's state
│   ├── resolve-root.sh          # Shared: which store the hooks use
│   └── hook-state.sh            # Shared: one state folder per session
├── tests/
│   └── test-hooks.sh            # Bash test suite
└── README.md
```
