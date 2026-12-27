#!/bin/bash
# GitMem Hooks Plugin — Stop Hook (Session Close Check)
# Ensures session_close is called before the session ends.
#
# Logic:
# 1. Check if session is meaningful (registry has entries, or >5 tool calls, or >5 min)
# 2. If session was closed properly (registry empty) → allow stop
# 3. If meaningful but not closed → block with reminder
# 4. Infinite loop guard: if stop_hook_active flag set → always allow
# 5. Trivial sessions skip enforcement
#
# Input: JSON via stdin (hook event data)
# Output: JSON with decision: "block" and message if enforcement triggered

set -e

# Read hook input from stdin
HOOK_INPUT=$(cat -)

# ============================================================================
# Infinite loop guard
# ============================================================================

# GIT-99: resolve .gitmem the way the server does, not from cwd.
. "$(dirname "${BASH_SOURCE[0]}")/resolve-root.sh"
. "$(dirname "${BASH_SOURCE[0]}")/hook-state.sh"
STATE_DIR=$(gitmem_state_dir "$HOOK_INPUT")

# GIT-138: with no session id there is nothing to go by, so do not enforce.
[ -n "$STATE_DIR" ] || exit 0

if [ -f "$STATE_DIR/stop_hook_active" ]; then
    # Already fired once and blocked — don't block again
    exit 0
fi

# ============================================================================
# Check if session is meaningful
# ============================================================================

IS_MEANINGFUL=false

# A live registry entry means a session is open. Entries whose server pid is
# dead are skipped: nobody can close those from here (GIT-99).
SESSION_STARTED=false
[ -n "$(gitmem_own_session_ids)" ] && SESSION_STARTED=true

# Without state dir, we have no tracking data — can't determine meaningfulness.
# This happens when the SessionStart hook didn't fire (plugin hooks issue).
# Don't block with bogus defaults — skip enforcement gracefully.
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
# Trivial session → skip enforcement
# ============================================================================

if [ "$IS_MEANINGFUL" != "true" ]; then
    exit 0
fi

# ============================================================================
# Check if session was closed properly
# ============================================================================

if [ "$SESSION_STARTED" = "true" ]; then
    # Registry still has entries → session not closed
    # Set guard flag to prevent infinite blocking
    gitmem_open_state "$STATE_DIR" || exit 0
    touch "$STATE_DIR/stop_hook_active"

    # GIT-137: same questions and field names as src/constants/closing-questions.ts
    # and the init templates; tests/unit/closing-instructions.test.ts compares them.
    cat <<'HOOKJSON'
{
  "decision": "block",
  "reason": "GITMEM SESSION STILL OPEN — Run the standard closing ceremony:\n\n1. YOU (the agent) ANSWER these 9 reflection questions based on the session. Q1 to Q5 each need an answer ('nothing' is fine):\n   - Q1 what_broke: What broke that you didn't expect?\n   - Q2 what_took_longer: What took longer than it should have?\n   - Q3 do_differently: What would you do differently next time?\n   - Q4 what_worked: What pattern or approach worked well?\n   - Q5 wrong_assumption: What assumption was wrong?\n   - Q6 scars_applied: Which scars did you apply?\n   - Q7 institutional_memory_items: What should be captured as institutional memory?\n   - Q8 collaborative_dynamic: How did the human prefer to work this session?\n   - Q9 rapport_notes: What collaborative dynamic worked or didn't?\n\n2. SHOW the human a 3-4 line summary and ASK: 'Anything to add before I close this session?' WAIT for their response.\n\n3. CALL session_close ONCE with these parameters (there is no file to write): session_id (YOUR session id from session_start), close_type: 'standard', closing_reflection (an object with the 9 fields above), human_corrections (what the human added, or 'none'), and open_threads, decisions and learnings_created if there are any.\n\nFor trivial sessions (< 30min, exploratory only), use close_type: 'quick' instead — no questions needed."
}
HOOKJSON
    exit 0
fi

# Session was closed properly (registry empty) or never started
# Clean up state dir
if [ -d "$STATE_DIR" ]; then
    rm -rf "$STATE_DIR"
fi

exit 0
