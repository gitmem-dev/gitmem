#!/bin/bash
# ============================================================================
# gitmem-hooks — one state folder per client session (GIT-138)
#
# Sourced after resolve-root.sh, once HOOK_INPUT holds the hook's stdin:
#   . "$(dirname "${BASH_SOURCE[0]}")/resolve-root.sh"
#   . "$(dirname "${BASH_SOURCE[0]}")/hook-state.sh"
#   STATE_DIR=$(gitmem_state_dir "$HOOK_INPUT")
#
# The hooks used to name their folder /tmp/gitmem-hooks-${CLAUDE_SESSION_ID:-$$}.
# Claude Code does not set that variable, so every run used its own pid: each
# hook wrote to a folder no other hook read, the counters never passed 1, and
# nothing removed the folders. The session id is in the hook's input.
#
# Provides:
#   gitmem_state_dir INPUT    this session's folder, <store>/hook-state/<id>;
#                             empty when the input names no session. Creates nothing.
#                             The folder's name is the client's id for the chat.
#   gitmem_open_state DIR     create the folder, and mark it as in use
#   DIR.ended                 the chat is over (GIT-103): session-end.sh leaves this,
#                             session-start.sh removes it, and the server reads it
#   gitmem_prune_state        delete folders unused for a day, the old /tmp ones too
# ============================================================================

GITMEM_HOOK_STATE_ROOT="$GITMEM_ROOT/hook-state"
# Where versions up to 1.12.0 kept state. Overridden by the tests only.
GITMEM_LEGACY_STATE_PARENT="${GITMEM_LEGACY_STATE_PARENT:-/tmp}"

gitmem_state_dir() {
    local id=""
    # The top-level field, so parsed as JSON: a tool's own input can hold a
    # "session_id" too. Cursor calls it conversation_id.
    if command -v jq >/dev/null 2>&1; then
        id=$(printf '%s' "$1" | jq -r '(.session_id // .conversation_id // empty) | strings' 2>/dev/null) || id=""
    elif command -v node >/dev/null 2>&1; then
        id=$(printf '%s' "$1" | node -e '
            let d = ""; process.stdin.on("data", (c) => (d += c)).on("end", () => {
              try { const j = JSON.parse(d); const v = j.session_id || j.conversation_id; if (typeof v === "string") process.stdout.write(v); } catch (e) {}
            });' 2>/dev/null) || id=""
    fi
    # The id becomes a folder name that is later deleted: accept only a plain one.
    case "$id" in
        ""|.*|*[!A-Za-z0-9._-]*) return 0 ;;
    esac
    [ "${#id}" -le 128 ] || return 0
    printf '%s' "$GITMEM_HOOK_STATE_ROOT/$id"
}

gitmem_open_state() {
    # The audit trail holds commands, so keep it to this user.
    (umask 077; mkdir -p "$1") 2>/dev/null || return 1
    # Rewriting a file does not change its folder's date, and pruning goes by
    # that date: without this a session open for more than a day would lose it.
    touch "$1" 2>/dev/null || true
}

gitmem_prune_state() {
    # -mmin, not -mtime: BSD and GNU find round days differently. The trailing
    # slash follows /tmp where it is a symlink (macOS). -type d skips symlinks.
    if [ -d "$GITMEM_HOOK_STATE_ROOT" ]; then
        find "$GITMEM_HOOK_STATE_ROOT/" -mindepth 1 -maxdepth 1 -type d -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
        find "$GITMEM_HOOK_STATE_ROOT/" -mindepth 1 -maxdepth 1 -type f -name '*.ended' -mmin +1440 -exec rm -f {} + 2>/dev/null || true
    fi
    find "$GITMEM_LEGACY_STATE_PARENT/" -mindepth 1 -maxdepth 1 -type d -name 'gitmem-hooks-*' -mmin +1440 -exec rm -rf {} + 2>/dev/null || true
}
