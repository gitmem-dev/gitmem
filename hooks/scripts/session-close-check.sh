#!/bin/bash
# GitMem Hooks Plugin — Stop Hook (Session Close Check)
# Reminds the human, once per chat, that the gitmem session is still open.
#
# GIT-68: Stop runs after every turn, not when the work ends, and only the human
# knows which turn was the last. So this speaks to them through systemMessage.
# Anything addressed to the agent here (decision, reason, additionalContext)
# makes it carry on, and agents took it as an order to close mid-work.
#
# Logic:
# 1. Already reminded in this chat → silent
# 2. Trivial so far (<= 5 tool calls and <= 5 min) → silent
# 3. gitmem session still open → remind
# 4. Closed, or never started → clean up, silent
#
# Input: JSON via stdin (hook event data)
# Output: JSON with systemMessage, or nothing

set -e

# Read hook input from stdin
HOOK_INPUT=$(cat -)

# ============================================================================
# Once per chat
# ============================================================================

# GIT-99: resolve .gitmem the way the server does, not from cwd.
. "$(dirname "${BASH_SOURCE[0]}")/resolve-root.sh"
. "$(dirname "${BASH_SOURCE[0]}")/hook-state.sh"
STATE_DIR=$(gitmem_state_dir "$HOOK_INPUT")

# GIT-138: with no session id there is nothing to go by, so stay silent.
[ -n "$STATE_DIR" ] || exit 0

if [ -f "$STATE_DIR/close_reminded" ]; then
    exit 0
fi

# ============================================================================
# Check if session is meaningful
# ============================================================================

IS_MEANINGFUL=false

# A live registry entry means a session is open. Entries whose server pid is
# dead are skipped: nobody can close those from here (GIT-99).
SESSION_STARTED=false
[ -n "$(gitmem_own_session_ids "${STATE_DIR##*/}")" ] && SESSION_STARTED=true

# Without state dir, we have no tracking data — can't determine meaningfulness.
# This happens when the SessionStart hook didn't fire (plugin hooks issue).
# Don't remind on bogus defaults.
if [ ! -d "$STATE_DIR" ]; then
    if [ "$SESSION_STARTED" = "true" ]; then
        # Session exists but no tracking — create state dir NOW so future
        # Stop attempts can track from this point forward.
        gitmem_open_state "$STATE_DIR" || exit 0
        date +%s > "$STATE_DIR/start_time"
        echo "0" > "$STATE_DIR/tool_call_count"
    fi
    # First time seeing this — not meaningful yet
    exit 0
fi

# Criterion 1: >5 tool calls
TOOL_COUNT=0
if [ -f "$STATE_DIR/tool_call_count" ]; then
    TOOL_COUNT=$(cat "$STATE_DIR/tool_call_count" 2>/dev/null || echo "0")
fi
if [ "$TOOL_COUNT" -gt 5 ]; then
    IS_MEANINGFUL=true
fi

# Criterion 2: >5 minutes duration
NOW=$(date +%s)
if [ -f "$STATE_DIR/start_time" ]; then
    START_TIME=$(cat "$STATE_DIR/start_time" 2>/dev/null || echo "$NOW")
    DURATION=$((NOW - START_TIME))
    if [ "$DURATION" -gt 300 ]; then
        IS_MEANINGFUL=true
    fi
fi

# ============================================================================
# Trivial session → silent
# ============================================================================

if [ "$IS_MEANINGFUL" != "true" ]; then
    exit 0
fi

# ============================================================================
# Check if session was closed properly
# ============================================================================

if [ "$SESSION_STARTED" = "true" ]; then
    # Registry still has entries → session not closed
    gitmem_open_state "$STATE_DIR" || exit 0
    touch "$STATE_DIR/close_reminded"

    cat <<'HOOKJSON'
{"systemMessage": "gitmem: this session is still open. When you are finished, say \"closing\" and your agent will save what it learned."}
HOOKJSON
    exit 0
fi

# Session was closed properly (registry empty) or never started
# Clean up state dir
if [ -d "$STATE_DIR" ]; then
    rm -rf "$STATE_DIR"
fi

exit 0
