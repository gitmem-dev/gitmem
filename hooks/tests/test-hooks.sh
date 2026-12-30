#!/bin/bash
# ============================================================================
# gitmem-hooks — Integration Tests
# Tests the hook scripts against real scenarios
#
# Uses multi-session registry format:
#   - active-sessions.json with {"sessions": [...]} array
#   - Per-session data at .gitmem/sessions/{session_id}/session.json
# ============================================================================

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0
FAIL=0
TOTAL=0

# Colors
GREEN='\033[0;32m'
RED='\033[0;31m'
YELLOW='\033[1;33m'
NC='\033[0m'

pass() {
    PASS=$((PASS + 1))
    TOTAL=$((TOTAL + 1))
    echo -e "  ${GREEN}PASS${NC}: $1"
}

fail() {
    FAIL=$((FAIL + 1))
    TOTAL=$((TOTAL + 1))
    echo -e "  ${RED}FAIL${NC}: $1"
    echo -e "        Expected: $2"
    echo -e "        Got:      $3"
}

# ============================================================================
# Setup: create a temp workspace that simulates the project directory
# ============================================================================

TMPDIR=$(mktemp -d)
trap 'rm -rf "$TMPDIR"' EXIT

cd "$TMPDIR"

# GIT-99: the hooks resolve .gitmem like the server does (GITMEM_DIR, then
# GITMEM_HOME/.gitmem, then ~/.gitmem), no longer from cwd. These tests used to
# rely on cwd = $TMPDIR finding $TMPDIR/.gitmem; point the hooks there
# explicitly instead — and, unpointed, they would read the developer's ~/.gitmem.
export GITMEM_DIR="$TMPDIR/.gitmem"
unset GITMEM_HOME

# GIT-124: the suite ran `rm -rf "$STATE_ROOT"`, wiping the state of every
# live session on the machine. State is in the store now, which is private here;
# point the clean-up of the old location at a private folder as well.
export GITMEM_LEGACY_STATE_PARENT="$TMPDIR/legacy-tmp"
mkdir -p "$GITMEM_LEGACY_STATE_PARENT"
STATE_ROOT="$GITMEM_DIR/hook-state"
SID="hook-test"
STATE_DIR="$STATE_ROOT/$SID"
IN="{\"session_id\":\"$SID\"}"
for DIR in "$STATE_ROOT" "$GITMEM_LEGACY_STATE_PARENT"; do
    case "$DIR" in
        "$TMPDIR"/?*) ;;
        *) echo "REFUSING TO RUN: $DIR is not under this run's scratch folder"; exit 2 ;;
    esac
done
unset GITMEM_PROJECT GITMEM_ENABLED GITMEM_SERVER_PATH MCP_CONFIG_PATH GITMEM_CLIENT_PID CLAUDE_SESSION_ID LOCALAPPDATA

# GIT-136: the suite also runs in Git Bash on Windows. Paths reach node there as
# C:/..., and the pid the hooks check is the Windows one, not bash's own.
case "$OSTYPE" in msys*|cygwin*) WINDOWS=1 ;; *) WINDOWS="" ;; esac
native() { if [ -n "$WINDOWS" ]; then cygpath -m "$1"; else printf '%s' "$1"; fi; }
if [ -n "$WINDOWS" ]; then LIVE_PID=$(cat "/proc/$$/winpid"); else LIVE_PID=$$; fi

# A link is a full copy in Git Bash, and Windows has thousands of commands: leave
# out the folders that hold a named one, and put back what the hooks need.
path_without_windows() {
    local out="$1" d n found rest="" old_ifs="$IFS"; shift
    IFS=:
    for d in $PATH; do
        IFS="$old_ifs"; found=""
        for n in "$@"; do
            if [ -e "$d/$n" ] || [ -e "$d/$n.exe" ] || [ -e "$d/$n.cmd" ]; then found=1; fi
        done
        if [ -z "$found" ]; then rest="$rest:$d"; continue; fi
        for n in node jq; do
            case " $* " in *" $n "*) continue ;; esac
            if [ -e "$d/$n.exe" ] && [ ! -e "$out/$n" ]; then
                printf '#!/bin/sh\nexec "%s" "$@"\n' "$d/$n.exe" > "$out/$n"
            fi
        done
    done
    IFS="$old_ifs"
    echo "$out$rest"
}

# A PATH holding every command on the current PATH except the ones named.
path_without() {
    local out="$1"; shift
    mkdir -p "$out"
    if [ -n "$WINDOWS" ]; then path_without_windows "$out" "$@"; return; fi
    local d f n old_ifs="$IFS"
    IFS=:
    for d in $PATH; do
        [ -d "$d" ] || continue
        for f in "$d"/*; do
            n="${f##*/}"
            [ -x "$f" ] && [ ! -e "$out/$n" ] && ln -s "$f" "$out/$n" 2>/dev/null || true
        done
    done
    IFS="$old_ifs"
    for n in "$@"; do rm -f "$out/$n"; done
    echo "$out"
}

# A gitmem on the developer's PATH, or configured in their home, is found by the
# detection tests: run without either.
export HOME="$TMPDIR/home"; mkdir -p "$HOME"
if command -v gitmem >/dev/null 2>&1 || command -v gitmem-mcp >/dev/null 2>&1; then
    PATH=$(path_without "$TMPDIR/bin-stock" gitmem gitmem-mcp); export PATH
fi

# ============================================================================
# Helpers: multi-session registry format
# ============================================================================

# Create multi-session registry (replaces old active-session.json singular)
create_session_registry() {
    local sid="${1:-test-session}"
    mkdir -p "$TMPDIR/.gitmem"
    echo "{\"sessions\":[{\"session_id\":\"$sid\"}]}" > "$TMPDIR/.gitmem/active-sessions.json"
}

# Remove session registry and per-session data
remove_session_registry() {
    rm -f "$TMPDIR/.gitmem/active-sessions.json"
    rm -rf "$TMPDIR/.gitmem/sessions"
}

# Create per-session data file (needed by recall-check.sh for scar/confirmation checks)
create_session_data() {
    local sid="${1:-test-session}"
    local surfaced_scars="${2:-[]}"
    local confirmations="${3:-[]}"
    mkdir -p "$TMPDIR/.gitmem/sessions/$sid"
    echo "{\"surfaced_scars\":$surfaced_scars,\"confirmations\":$confirmations}" > "$TMPDIR/.gitmem/sessions/$sid/session.json"
}

# Helper: check if gitmem binary exists on disk (affects detection tests)
gitmem_binary_on_disk() {
    for p in "/workspace/gitmem/dist/index.js"; do
        [ -f "$p" ] && return 0
    done
    command -v gitmem &>/dev/null && return 0
    return 1
}

# Helper: set up state dir with known values
setup_state() {
    local tool_count="${1:-0}"
    local start_offset="${2:-0}"  # seconds ago

    rm -rf "$STATE_ROOT"
    mkdir -p "$STATE_DIR"
    echo "$tool_count" > "$STATE_DIR/tool_call_count"
    echo $(($(date +%s) - start_offset)) > "$STATE_DIR/start_time"
    rm -f "$STATE_DIR/close_reminded"
}

# ============================================================================
# TEST GROUP 1: session-start.sh
# ============================================================================

echo ""
echo -e "${YELLOW}=== SessionStart Hook ===${NC}"

# Test 1.1: Gitmem detected in .mcp.json
echo '{"mcpServers":{"gitmem":{"command":"node","args":["/path/to/gitmem"]}}}' > "$TMPDIR/.mcp.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "SESSION START"; then
    pass "Gitmem detected → outputs session start instruction"
else
    fail "Gitmem detected → outputs session start instruction" \
         "Contains 'SESSION START'" \
         "$OUTPUT"
fi

# Test 1.2: Output is plain text, not JSON
if echo "$OUTPUT" | grep -q "additionalContext"; then
    fail "Output is plain text, not JSON" \
         "No JSON additionalContext" \
         "Found 'additionalContext' in output"
else
    pass "Output is plain text, not JSON"
fi

# Test 1.2b (GIT-115): the project hint comes from the repo's .gitmem/config.json,
# with or without jq (node fallback).
# A repo of its own: the suite's GITMEM_DIR ($TMPDIR/.gitmem) is the store.
mkdir -p "$TMPDIR/repo-git115/.gitmem"
cp "$TMPDIR/.mcp.json" "$TMPDIR/repo-git115/.mcp.json"
echo '{"project":"acme-hooks"}' > "$TMPDIR/repo-git115/.gitmem/config.json"
OUTPUT=$(cd "$TMPDIR/repo-git115" && echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null)
if echo "$OUTPUT" | grep -q 'session_start(project: "acme-hooks", chat_id: "'; then
    pass "Project hint read from the repo's .gitmem/config.json"
else
    fail "Project hint read from the repo's .gitmem/config.json" \
         'Contains session_start(project: "acme-hooks", chat_id: ' \
         "$OUTPUT"
fi

# Test 1.2c (GIT-144): GITMEM_PROJECT wins over the repo's config, the config is
# found from a subfolder, and the search ends at the repository root. The last
# case has no jq.
hint_in() { (cd "$1" && echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null | grep -o 'session_start(.*)' | head -1 | sed -E 's/(, )?chat_id: "[^"]*"//'); }
expect_hint() { # name, expected, actual
    if [ "$3" = "$2" ]; then pass "$1"; else fail "$1" "$2" "$3"; fi
}
export GITMEM_ENABLED=true
SUB="$TMPDIR/repo-git115/packages/api"
mkdir -p "$SUB" "$TMPDIR/repo-git115/vendor/lib/.git"
expect_hint "Project found from a subfolder of the repo" 'session_start(project: "acme-hooks")' "$(hint_in "$SUB")"
expect_hint "GITMEM_PROJECT wins over the repo's config" 'session_start(project: "from-env")' "$(GITMEM_PROJECT=from-env hint_in "$SUB")"
expect_hint "A blank GITMEM_PROJECT counts as unset" 'session_start(project: "acme-hooks")' "$(GITMEM_PROJECT=' ' hint_in "$SUB")"
expect_hint "A repository inside another does not take its project" 'session_start()' "$(hint_in "$TMPDIR/repo-git115/vendor/lib")"
expect_hint "A quote or a line break in the name cannot leave the instruction" 'session_start(project: "a\" b")' "$(GITMEM_PROJECT=$'a"\nb' hint_in "$SUB")"
mkdir -p "$HOME/.gitmem" "$HOME/loose"
echo '{"project":"store-name"}' > "$HOME/.gitmem/config.json"
expect_hint "The home folder's config is the store's, and is left to the server" 'session_start()' "$(hint_in "$HOME/loose")"
rm -rf "$HOME/.gitmem" "$HOME/loose"
if command -v node >/dev/null 2>&1; then
    NOJQ=$(path_without "$TMPDIR/bin-nojq" jq)
    expect_hint "Project read without jq" 'session_start(project: "acme-hooks")' "$(PATH="$NOJQ" hint_in "$SUB")"
fi
unset GITMEM_ENABLED
rm -rf "$TMPDIR/repo-git115"

# Test 1.3: Gitmem NOT in .mcp.json (may still detect via disk fallback)
rm "$TMPDIR/.mcp.json"
echo '{"mcpServers":{"other-tool":{}}}' > "$TMPDIR/.mcp.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null)

if gitmem_binary_on_disk; then
    # Gitmem binary exists on disk — detection cascade finds it even without .mcp.json
    if echo "$OUTPUT" | grep -q "SESSION START"; then
        pass "Gitmem not in .mcp.json but found on disk → still detected (correct cascade)"
    else
        fail "Gitmem not in .mcp.json but found on disk → still detected" \
             "Contains 'SESSION START' (disk fallback)" \
             "$OUTPUT"
    fi
else
    if echo "$OUTPUT" | grep -q "not detected"; then
        pass "Gitmem not in .mcp.json, no binary → outputs 'not detected' message"
    else
        fail "Gitmem not in .mcp.json, no binary → outputs 'not detected'" \
             "Contains 'not detected'" \
             "$OUTPUT"
    fi
fi

# Test 1.4: No .mcp.json at all (may still detect via disk fallback)
rm "$TMPDIR/.mcp.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null)

if gitmem_binary_on_disk; then
    if echo "$OUTPUT" | grep -q "SESSION START"; then
        pass "No .mcp.json but gitmem on disk → still detected (correct cascade)"
    else
        fail "No .mcp.json but gitmem on disk → still detected" \
             "Contains 'SESSION START' (disk fallback)" \
             "$OUTPUT"
    fi
else
    if echo "$OUTPUT" | grep -q "not detected"; then
        pass "No .mcp.json file, no binary → outputs 'not detected' message"
    else
        fail "No .mcp.json file, no binary → outputs 'not detected'" \
             "Contains 'not detected'" \
             "$OUTPUT"
    fi
fi

# Test 1.5: gitmem-mcp alternate name detected
echo '{"mcpServers":{"gitmem-mcp":{"command":"node"}}}' > "$TMPDIR/.mcp.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "SESSION START"; then
    pass "gitmem-mcp alternate name → detected"
else
    fail "gitmem-mcp alternate name → detected" \
         "Contains 'SESSION START'" \
         "$OUTPUT"
fi

# Test 1.6: Creates state directory
if [ "$(cat "$STATE_DIR/tool_call_count" 2>/dev/null)" = "0" ] && [ -f "$STATE_DIR/start_time" ]; then
    pass "Creates <store>/hook-state/<session id>"
else
    fail "Creates <store>/hook-state/<session id>" "$STATE_DIR with start_time and tool_call_count" "$(ls -R "$STATE_ROOT" 2>&1)"
fi

# Clean up state dirs created by tests
rm -rf "$STATE_ROOT"

# ============================================================================
# TEST GROUP 2: session-close-check.sh (Stop hook)
# ============================================================================

echo ""
echo -e "${YELLOW}=== Stop Hook (Session Close Check) ===${NC}"

# GIT-68: the reminder is one systemMessage, which the client shows the human.
# Any other field would keep the agent going: decision, reason, additionalContext.
is_reminder() {
    echo "$1" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{
        const o=JSON.parse(d); process.exit(Object.keys(o).join()==="systemMessage" && o.systemMessage.includes("\"closing\"") ? 0 : 1)})' 2>/dev/null
}

# Test 2.1: No session, no work → allows stop
setup_state 0 0
remove_session_registry
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "No session, no work → allows stop (exit 0, no output)"
else
    fail "No session, no work → allows stop" \
         "exit 0, no output" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.2: THE BUG FIX — session_start called, <5 calls, <5 min → allows stop
setup_state 2 60  # 2 tool calls, 60 seconds ago
create_session_registry "test-session"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "session_start + <5 calls + <5 min → allows stop (BUG FIX)"
else
    fail "session_start + <5 calls + <5 min → allows stop (BUG FIX)" \
         "exit 0, no output" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.3: session_start called, >5 tool calls → reminds
setup_state 10 60  # 10 tool calls, 60 seconds ago
create_session_registry "test-session"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)

if is_reminder "$OUTPUT"; then
    pass "session_start + >5 calls → reminds the human, blocks nothing"
else
    fail "session_start + >5 calls → reminds the human" \
         "only a systemMessage" \
         "$OUTPUT"
fi

# Test 2.4: session_start called, >5 min → reminds
setup_state 2 600  # 2 tool calls, 600 seconds (10 min) ago
create_session_registry "test-session"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)

if is_reminder "$OUTPUT"; then
    pass "session_start + >5 min → reminds the human, blocks nothing"
else
    fail "session_start + >5 min → reminds the human" \
         "only a systemMessage" \
         "$OUTPUT"
fi

# Test 2.5: Session properly closed (registry empty) → allows stop
setup_state 10 600  # meaningful work
remove_session_registry
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "Session closed (registry removed) → allows stop"
else
    fail "Session closed → allows stop" \
         "exit 0, no output" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.6: once per chat — the second stop is silent
setup_state 10 60
create_session_registry "test-session"
# First stop — reminds
echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null > /dev/null
# Second stop — silent
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "Once per chat → the second stop is silent"
else
    fail "Once per chat → the second stop is silent" \
         "exit 0, no output the second time" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.7: No state dir at all, no session → allows stop
rm -rf "$STATE_ROOT"
remove_session_registry
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "No state dir, no session → allows stop"
else
    fail "No state dir → allows stop" \
         "exit 0, no output" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.8: >5 calls but NO session_start → should NOT block
# (meaningful by tool count but no session to close)
setup_state 10 60
remove_session_registry
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass ">5 calls but no session_start → allows stop (nothing to close)"
else
    fail ">5 calls but no session_start → allows stop" \
         "exit 0, no output" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.9: THE REAL BUG — No state dir + active session registry → allows stop
# (Plugin SessionStart hook didn't fire, user called session_start manually,
#  but no tracking data exists. Must NOT block with bogus duration calculation.)
rm -rf "$STATE_ROOT"
create_session_registry "test-session"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "No state dir + active session → allows stop (no tracking data)"
else
    fail "No state dir + active session → allows stop" \
         "exit 0, no output (graceful degradation)" \
         "exit=$EXIT_CODE, output=$OUTPUT"
fi

# Test 2.10: No state dir + active session → creates state dir for next time
rm -rf "$STATE_ROOT"
create_session_registry "test-session"
echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null > /dev/null
if [ -d "$STATE_DIR" ] && [ -f "$STATE_DIR/start_time" ]; then
    pass "No state dir + session → creates state dir for future tracking"
else
    fail "No state dir + session → creates state dir" \
         "State dir exists with start_time" \
         "Dir or file missing"
fi

# ============================================================================
# TEST GROUP 3: recall-check.sh (PreToolUse hook)
# ============================================================================

echo ""
echo -e "${YELLOW}=== PreToolUse Hook (Recall Check) ===${NC}"

# Test 3.1: No active session → passes silently
remove_session_registry
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "No active session → passes silently"
else
    fail "No active session → passes silently" \
         "exit 0, empty output" \
         "exit=$EXIT_CODE, output='$OUTPUT'"
fi

# Test 3.2: Non-consequential Bash with few tool calls → passes silently
setup_state 3 60  # Only 3 calls — below the 10-call nag threshold
create_session_registry "test-session"
create_session_data "test-session" "[]" "[]"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"ls -la"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ]; then
    pass "Non-consequential Bash (ls) + few calls → passes silently"
else
    fail "Non-consequential Bash + few calls → passes silently" \
         "exit 0, empty output" \
         "exit=$EXIT_CODE, output='$OUTPUT'"
fi

# Test 3.3: Non-consequential Bash with many tool calls + no recall → nags
# (Key fix: nag now fires for ALL Bash/Write/Edit, not just consequential)
setup_state 12 0
create_session_registry "test-session"
create_session_data "test-session" "[]" "[]"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"npm test"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "RECALL REMINDER"; then
    pass "Non-consequential Bash + no recall + >10 calls → nags (UX audit fix)"
else
    fail "Non-consequential Bash + >10 calls → nags" \
         "Contains 'RECALL REMINDER'" \
         "$OUTPUT"
fi

# Test 3.4: Write to .ts file + many calls + no recall → nags
# (Previously only .sql/.env files triggered nag; now all Write actions count)
setup_state 15 0
create_session_registry "test-session"
create_session_data "test-session" "[]" "[]"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Write","tool_input":{"file_path":"/path/to/component.ts"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "RECALL REMINDER"; then
    pass "Write .ts file + no recall + >10 calls → nags (UX audit fix)"
else
    fail "Write .ts file + >10 calls → nags" \
         "Contains 'RECALL REMINDER'" \
         "$OUTPUT"
fi

# Test 3.5: Confirmation gate still only blocks on consequential actions
setup_state 0 0
create_session_registry "test-session"
SCARS='[{"scar_id":"s1","scar_title":"Test scar","scar_severity":"high","surfaced_at":"2026-01-01T00:00:00Z","source":"recall"}]'
create_session_data "test-session" "$SCARS" "[]"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"npm test"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "block"; then
    fail "Non-consequential + unconfirmed scars → does NOT block" \
         "No block decision" \
         "$OUTPUT"
else
    pass "Non-consequential + unconfirmed scars → does NOT block (gate is consequential-only)"
fi

# Test 3.6: Confirmation gate DOES block consequential actions with unconfirmed scars
setup_state 0 0
create_session_registry "test-session"
SCARS='[{"scar_id":"s1","scar_title":"Test scar","scar_severity":"high","surfaced_at":"2026-01-01T00:00:00Z","source":"recall"}]'
create_session_data "test-session" "$SCARS" "[]"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if echo "$OUTPUT" | grep -q "block"; then
    pass "Consequential + unconfirmed scars → blocks"
else
    fail "Consequential + unconfirmed scars → blocks" \
         "Contains 'block'" \
         "$OUTPUT"
fi

# Test 3.7: Nag cooldown — second nag within 90s is suppressed
setup_state 15 0
create_session_registry "test-session"
create_session_data "test-session" "[]" "[]"
# First call triggers nag
echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"npm test"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null > /dev/null
# Second call within 90s — should be suppressed
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"npm run build"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if [ -z "$OUTPUT" ]; then
    pass "Nag cooldown → second nag within 90s suppressed"
else
    fail "Nag cooldown → suppressed" \
         "Empty output (cooldown active)" \
         "$OUTPUT"
fi

# Test 3.8: Agent that already recalled → no nag even with many tool calls
setup_state 20 0
create_session_registry "test-session"
SCARS='[{"scar_id":"s1","scar_title":"Test scar","scar_severity":"high","surfaced_at":"2026-01-01T00:00:00Z","source":"recall"}]'
CONFS='[{"scar_id":"s1","decision":"APPLYING","evidence":"test"}]'
create_session_data "test-session" "$SCARS" "$CONFS"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"npm test"}}' | \
    bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)

if [ -z "$OUTPUT" ]; then
    pass "Agent already recalled + confirmed → no nag"
else
    fail "Already recalled → no nag" \
         "Empty output" \
         "$OUTPUT"
fi

# Clean up
rm -rf "$STATE_ROOT"

# ============================================================================
# TEST GROUP 4: post-tool-use.sh (PostToolUse hook — audit trail)
# ============================================================================

echo ""
echo -e "${YELLOW}=== PostToolUse Hook (Audit Trail) ===${NC}"

# Test 4.1: No active session → passes silently (no audit written)
remove_session_registry
rm -rf "$STATE_ROOT"
setup_state 0 0
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"mcp__gitmem__recall","tool_input":{"query":"test"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ -z "$OUTPUT" ] && [ ! -f "$STATE_DIR/audit.jsonl" ]; then
    pass "No active session → no audit written"
else
    fail "No active session → no audit written" \
         "exit 0, no output, no audit.jsonl" \
         "exit=$EXIT_CODE, output='$OUTPUT', audit exists=$([ -f $STATE_DIR/audit.jsonl ] && echo yes || echo no)"
fi

# Test 4.2: recall call → LOOKED event logged
setup_state 0 0
create_session_registry "test-session"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"mcp__gitmem__recall","tool_input":{"query":"deployment verification"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)
EXIT_CODE=$?

AUDIT_FILE="$STATE_DIR/audit.jsonl"
if [ $EXIT_CODE -eq 0 ] && [ -f "$AUDIT_FILE" ] && grep -q '"type":"LOOKED"' "$AUDIT_FILE"; then
    pass "recall call → LOOKED event in audit.jsonl"
else
    fail "recall call → LOOKED event" \
         "exit 0, audit.jsonl contains LOOKED" \
         "exit=$EXIT_CODE, file=$([ -f $AUDIT_FILE ] && cat $AUDIT_FILE || echo 'missing')"
fi

# Test 4.3: Consequential Bash (git push) → ACTION event logged
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)

if [ -f "$AUDIT_FILE" ] && grep -q '"type":"ACTION"' "$AUDIT_FILE" && grep -q 'git push' "$AUDIT_FILE"; then
    pass "git push → ACTION event in audit.jsonl"
else
    fail "git push → ACTION event" \
         "audit.jsonl contains ACTION + git push" \
         "$([ -f $AUDIT_FILE ] && cat $AUDIT_FILE || echo 'missing')"
fi

# Test 4.4: Non-consequential Bash (ls) → no audit entry
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"ls -la"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ] && [ ! -f "$AUDIT_FILE" ]; then
    pass "Non-consequential Bash (ls) → no audit entry"
else
    fail "Non-consequential Bash → no audit" \
         "exit 0, no audit.jsonl" \
         "exit=$EXIT_CODE, audit=$([ -f $AUDIT_FILE ] && cat $AUDIT_FILE || echo 'missing')"
fi

# Test 4.5: Write .sql file → ACTION event
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Write","tool_input":{"file_path":"/path/to/migration.sql"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)

if [ -f "$AUDIT_FILE" ] && grep -q '"type":"ACTION"' "$AUDIT_FILE" && grep -q 'migration.sql' "$AUDIT_FILE"; then
    pass "Write .sql → ACTION event"
else
    fail "Write .sql → ACTION event" \
         "audit.jsonl contains ACTION + migration.sql" \
         "$([ -f $AUDIT_FILE ] && cat $AUDIT_FILE || echo 'missing')"
fi

# Test 4.9: Write .ts file → no audit entry (non-sensitive)
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Write","tool_input":{"file_path":"/path/to/component.ts"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null)

if [ ! -f "$AUDIT_FILE" ]; then
    pass "Write .ts → no audit entry (non-sensitive)"
else
    fail "Write .ts → no audit" \
         "no audit.jsonl" \
         "$(cat $AUDIT_FILE)"
fi

# Test 4.10: Multiple events → JSONL appends (multiple lines)
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
echo '{"session_id":"hook-test","tool_name":"mcp__gitmem__recall","tool_input":{"query":"test"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null
echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null
echo '{"session_id":"hook-test","tool_name":"mcp__gitmem__search","tool_input":{"query":"hooks"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null

LINE_COUNT=$(wc -l < "$AUDIT_FILE" 2>/dev/null || echo "0")
LOOKED_COUNT=$(grep -c '"type":"LOOKED"' "$AUDIT_FILE" 2>/dev/null || echo "0")
ACTION_COUNT=$(grep -c '"type":"ACTION"' "$AUDIT_FILE" 2>/dev/null || echo "0")

if [ "$LINE_COUNT" -eq 3 ] && [ "$LOOKED_COUNT" -eq 2 ] && [ "$ACTION_COUNT" -eq 1 ]; then
    pass "Multiple events → JSONL appends correctly (2 LOOKED, 1 ACTION)"
else
    fail "Multiple events → correct JSONL" \
         "3 lines, 2 LOOKED, 1 ACTION" \
         "lines=$LINE_COUNT, looked=$LOOKED_COUNT, action=$ACTION_COUNT"
fi

# Test 4.11: Hook always exits 0 (never blocks)
setup_state 0 0
create_session_registry "test-session"
rm -f "$STATE_DIR/audit.jsonl"
echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | \
    bash "$SCRIPT_DIR/scripts/post-tool-use.sh" 2>/dev/null
EXIT_CODE=$?

if [ $EXIT_CODE -eq 0 ]; then
    pass "PostToolUse hook always exits 0 (non-blocking)"
else
    fail "PostToolUse exits 0" \
         "exit 0" \
         "exit=$EXIT_CODE"
fi

# Clean up
rm -rf "$STATE_ROOT"

# ============================================================================
# TEST GROUP: .gitmem root resolution (GIT-99)
# ============================================================================

echo ""
echo -e "${YELLOW}=== Root Resolution (GIT-99) ===${NC}"

# Resolve in a clean subshell and print GITMEM_ROOT.
resolve_root() {
    ( cd "$1" && shift && env -u GITMEM_DIR -u GITMEM_HOME "$@" bash -c '. "$0/scripts/resolve-root.sh"; printf "%s" "$GITMEM_ROOT"' "$SCRIPT_DIR" )
}
R_HOME="$TMPDIR/r-home"; R_GH="$TMPDIR/r-gh"; R_DIR="$TMPDIR/r-dir/.gitmem"; R_CWD="$TMPDIR/r-cwd"
mkdir -p "$R_HOME" "$R_GH" "$R_DIR" "$R_CWD/.gitmem"

GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" GITMEM_HOME="$R_GH" GITMEM_DIR="$R_DIR")
[ "$GOT" = "$(native "$R_DIR")" ] && pass "GITMEM_DIR wins over GITMEM_HOME and HOME" \
    || fail "GITMEM_DIR precedence" "$R_DIR" "$GOT"

GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" GITMEM_HOME="$R_GH")
[ "$GOT" = "$(native "$R_GH/.gitmem")" ] && pass "GITMEM_HOME/.gitmem wins over HOME" \
    || fail "GITMEM_HOME precedence" "$R_GH/.gitmem" "$GOT"

GOT=$(resolve_root "$R_CWD" HOME="$R_HOME")
[ "$GOT" = "$(native "$R_HOME/.gitmem")" ] && pass "falls back to ~/.gitmem — never cwd/.gitmem" \
    || fail "HOME fallback" "$R_HOME/.gitmem" "$GOT"

GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" GITMEM_DIR="rel/.gitmem")
[ "$GOT" = "$(native "$R_CWD/rel/.gitmem")" ] && pass "relative GITMEM_DIR is made absolute" \
    || fail "relative GITMEM_DIR" "$R_CWD/rel/.gitmem" "$GOT"

# GIT-136: Git Bash on Windows, imitated: OSTYPE says msys, and a stub cygpath
# answers as the real one does for /c/... paths.
GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" OSTYPE=msys GITMEM_DIR='C:\Users\me\.gitmem')
[ "$GOT" = "C:/Users/me/.gitmem" ] && pass "Windows: GITMEM_DIR with a drive letter is absolute" \
    || fail "Windows GITMEM_DIR" "C:/Users/me/.gitmem" "$GOT"

GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" OSTYPE=msys GITMEM_HOME='D:\data')
[ "$GOT" = "D:/data/.gitmem" ] && pass "Windows: GITMEM_HOME with a drive letter is absolute" \
    || fail "Windows GITMEM_HOME" "D:/data/.gitmem" "$GOT"

mkdir -p "$TMPDIR/cygpath-bin"
printf '#!/bin/sh\nprintf "%%s" "$2" | sed "s|^/c/|C:/|"\n' > "$TMPDIR/cygpath-bin/cygpath"
chmod +x "$TMPDIR/cygpath-bin/cygpath"
GOT=$(resolve_root "$R_CWD" HOME="/c/Users/me" OSTYPE=msys PATH="$TMPDIR/cygpath-bin:$PATH")
[ "$GOT" = "C:/Users/me/.gitmem" ] && pass "Windows: a /c/... home becomes C:/..., which node can open" \
    || fail "Windows HOME" "C:/Users/me/.gitmem" "$GOT"

if [ -z "$WINDOWS" ]; then
    GOT=$(resolve_root "$R_CWD" HOME="$R_HOME" GITMEM_DIR='C:/odd')
    [ "$GOT" = "$R_CWD/C:/odd" ] && pass "elsewhere C:/odd is still a relative path" \
        || fail "C:/ off Windows" "$R_CWD/C:/odd" "$GOT"
fi

# Hooks find the store from any cwd, and ignore a decoy .gitmem in cwd.
setup_state 10 60
create_session_registry "test-session"
echo '{"sessions":[]}' > "$R_CWD/.gitmem/active-sessions.json"
OUTPUT=$( cd "$R_CWD" && echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null )
is_reminder "$OUTPUT" && pass "Stop hook reads GITMEM_DIR from an unrelated cwd (decoy cwd/.gitmem ignored)" \
    || fail "Stop hook cwd independence" "a reminder" "$OUTPUT"

# A store path with a quote in it still reminds, with valid JSON. Windows allows
# no quote in a name.
if [ -z "$WINDOWS" ]; then
Q_DIR="$TMPDIR/q\"uote/.gitmem"; mkdir -p "$Q_DIR"
echo '{"sessions":[{"session_id":"q"}]}' > "$Q_DIR/active-sessions.json"
setup_state 10 60
mkdir -p "$Q_DIR/hook-state"; cp -R "$STATE_DIR" "$Q_DIR/hook-state/"
OUTPUT=$( echo "$IN" | GITMEM_DIR="$Q_DIR" bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null )
is_reminder "$OUTPUT" && pass "store path with a quote: still reminds, valid JSON" \
    || fail "store path with a quote" "a reminder" "$OUTPUT"
fi

# Registry entries whose pid is dead on this host are skipped.
DEAD_PID=99999999
while kill -0 "$DEAD_PID" 2>/dev/null; do DEAD_PID=$((DEAD_PID - 1)); done
HOST=$(hostname)
setup_state 10 60
echo "{\"sessions\":[{\"session_id\":\"dead-one\",\"pid\":$DEAD_PID,\"hostname\":\"$HOST\",\"started_at\":\"2026-09-21T00:00:00Z\"}]}" > "$GITMEM_DIR/active-sessions.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
[ -z "$OUTPUT" ] && pass "Stop hook ignores a registry entry whose server pid is dead" \
    || fail "dead pid skipped (Stop)" "no output" "$OUTPUT"

setup_state 10 60
echo "{\"sessions\":[{\"session_id\":\"dead-one\",\"pid\":$DEAD_PID,\"hostname\":\"other-host-$HOST\",\"started_at\":\"2026-09-21T00:00:00Z\"}]}" > "$GITMEM_DIR/active-sessions.json"
OUTPUT=$(echo "$IN" | bash "$SCRIPT_DIR/scripts/session-close-check.sh" 2>/dev/null)
is_reminder "$OUTPUT" && pass "an entry from another host is kept (its pid cannot be checked here)" \
    || fail "other-host entry kept" "a reminder" "$OUTPUT"

# recall-check uses the newest LIVE session, not sessions[0].
remove_session_registry
echo "{\"sessions\":[
  {\"session_id\":\"live-old\",\"pid\":$LIVE_PID,\"hostname\":\"$HOST\",\"started_at\":\"2026-09-21T00:00:00Z\"},
  {\"session_id\":\"dead-new\",\"pid\":$DEAD_PID,\"hostname\":\"$HOST\",\"started_at\":\"2026-09-21T09:00:00Z\"}]}" > "$GITMEM_DIR/active-sessions.json"
create_session_data "live-old" '[{"scar_id":"s1","scar_title":"Unconfirmed","source":"recall"}]' '[]'
create_session_data "dead-new" '[]' '[]'
GOT=$(bash -c '. "$0/scripts/resolve-root.sh"; gitmem_live_session_ids | tr "\n" " "' "$SCRIPT_DIR")
[ "$GOT" = "live-old " ] && pass "gitmem_live_session_ids: newest first, dead pid skipped" \
    || fail "live session ids" "live-old" "$GOT"
setup_state 0 0
OUTPUT=$(echo '{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' | bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
echo "$OUTPUT" | grep -q "block" && pass "recall-check reads the live session's scars (dead newer entry skipped)" \
    || fail "recall-check live session" "block on unconfirmed scar of live-old" "$OUTPUT"

# GIT-136: Git Bash's own kill does not know Windows pids. A bash function
# stands in for that: it knows no pid at all.
GOT=$(OSTYPE=msys bash -c 'kill() { return 1; }; ps() { return 1; }; . "$0/scripts/resolve-root.sh"; gitmem_live_session_ids | tr "\n" " "' "$SCRIPT_DIR")
[ "$GOT" = "live-old " ] && pass "Windows: live sessions are found, the dead one skipped, without bash's kill" \
    || fail "Windows live session ids" "live-old" "$GOT"

# The pid check needs no `ps` (minimal images have none). On Windows node does it.
if [ -z "$WINDOWS" ]; then
GOT=$(PATH="$TMPDIR/no-ps-bin" "$BASH" -c '. "$0/scripts/resolve-root.sh"; gitmem_pid_alive $$ && echo alive; gitmem_pid_alive '"$DEAD_PID"' || echo dead' "$SCRIPT_DIR" 2>/dev/null | tr "\n" " ")
[ "$GOT" = "alive dead " ] && pass "gitmem_pid_alive works with no ps on PATH" \
    || fail "pid check without ps" "alive dead" "$GOT"
GOT=$(bash -c '. "$0/scripts/resolve-root.sh"; gitmem_pid_alive 1 && echo alive' "$SCRIPT_DIR")
[ "$GOT" = "alive" ] && pass "a live pid owned by another user (EPERM) counts as alive" \
    || fail "EPERM pid alive" "alive" "$GOT"
fi

remove_session_registry

# ============================================================================
# TEST GROUP: portability (GIT-116)
# ============================================================================

echo ""
echo -e "${YELLOW}=== Portability (GIT-116) ===${NC}"

# A fake installed package: hooks/scripts next to dist/hooks/quick-retrieve.js.
PKG="$TMPDIR/pkg"
mkdir -p "$PKG/hooks/scripts" "$PKG/dist/hooks"
cp "$SCRIPT_DIR"/scripts/*.sh "$PKG/hooks/scripts/"
cat > "$PKG/dist/hooks/quick-retrieve.js" <<'STUB'
process.stdout.write("STUB-SCAR for: " + process.argv[2]);
STUB
PROMPT_JSON='{"prompt":"add a retry to the deploy script before the migration"}'

# Git Bash always has timeout, in the folder that holds everything else it needs.
if [ -n "$WINDOWS" ]; then NO_TIMEOUT_PATH="$PATH"; else NO_TIMEOUT_PATH=$(path_without "$TMPDIR/bin-no-timeout" timeout gtimeout); fi
OUT=$(echo "$PROMPT_JSON" | PATH="$NO_TIMEOUT_PATH" bash "$PKG/hooks/scripts/auto-retrieve-hook.sh" 2>/dev/null) || true
echo "$OUT" | grep -q "STUB-SCAR" && pass "auto-retrieve works with no timeout/gtimeout on PATH (stock macOS)" \
    || fail "auto-retrieve without timeout" "STUB-SCAR in additionalContext" "$OUT"

NO_NODE_PATH=$(path_without "$TMPDIR/bin-no-node" node)
set +e
ERR=$(echo "$PROMPT_JSON" | PATH="$NO_NODE_PATH" bash "$PKG/hooks/scripts/auto-retrieve-hook.sh" 2>&1 >/dev/null); CODE=$?
set -e
[ "$CODE" = "1" ] && echo "$ERR" | grep -q "node is not on the hook's PATH" \
    && pass "no node: visible non-blocking error (exit 1, reason on stderr)" \
    || fail "no node visible" "exit 1 + reason" "exit=$CODE err=$ERR"

# Hooks copied into a repo (init / install-hooks): no dist beside them.
COPIED="$TMPDIR/repo/.gitmem/hooks"; mkdir -p "$COPIED"; cp "$SCRIPT_DIR"/scripts/*.sh "$COPIED/"
EMPTY_HOME="$TMPDIR/empty-home"; mkdir -p "$EMPTY_HOME"
NO_PKG_PATH=$(path_without "$TMPDIR/bin-no-pkg" gitmem-mcp npm)
set +e
ERR=$(echo "$PROMPT_JSON" | HOME="$EMPTY_HOME" PATH="$NO_PKG_PATH" bash "$COPIED/auto-retrieve-hook.sh" 2>&1 >/dev/null); CODE=$?
set -e
[ "$CODE" = "1" ] && echo "$ERR" | grep -q "quick-retrieve.js not found" \
    && pass "module not found: visible non-blocking error, not a silent 'nothing relevant'" \
    || fail "module not found visible" "exit 1 + reason" "exit=$CODE err=$ERR"

NPX_HOME="$TMPDIR/npx-home"
mkdir -p "$NPX_HOME/.npm/_npx/abc123/node_modules/gitmem-mcp/dist/hooks"
cp "$PKG/dist/hooks/quick-retrieve.js" "$NPX_HOME/.npm/_npx/abc123/node_modules/gitmem-mcp/dist/hooks/"
OUT=$(echo "$PROMPT_JSON" | HOME="$NPX_HOME" PATH="$NO_PKG_PATH" bash "$COPIED/auto-retrieve-hook.sh" 2>/dev/null) || true
echo "$OUT" | grep -q "STUB-SCAR" && pass "copied hooks find gitmem-mcp in npx's cache" \
    || fail "npx cache lookup" "STUB-SCAR" "$OUT"

# GIT-136: on Windows npx keeps its cache in %LOCALAPPDATA%, a path with
# backslashes, and a user name may hold a space.
WIN_LOCAL="$TMPDIR/Jane Doe/Local"
mkdir -p "$WIN_LOCAL/npm-cache"; cp -R "$NPX_HOME/.npm/_npx" "$WIN_LOCAL/npm-cache/"
OUT=$(echo "$PROMPT_JSON" | HOME="$EMPTY_HOME" LOCALAPPDATA="$(native "$WIN_LOCAL" | tr '/' '\\')" PATH="$NO_PKG_PATH" bash "$COPIED/auto-retrieve-hook.sh" 2>/dev/null) || true
echo "$OUT" | grep -q "STUB-SCAR" && pass "copied hooks find gitmem-mcp in npx's cache on Windows" \
    || fail "npx cache on Windows" "STUB-SCAR" "$OUT"

# gitmem set up for the user, not the repo, is found without jq.
USER_HOME="$TMPDIR/user-home"; mkdir -p "$USER_HOME"
echo '{"mcpServers":{"gitmem":{"command":"npx"}}}' > "$USER_HOME/.claude.json"
NO_JQ_PATH=$(path_without "$TMPDIR/bin-no-jq" jq pgrep)
OUT=$(cd "$EMPTY_HOME" && echo "$IN" | HOME="$USER_HOME" PATH="$NO_JQ_PATH" bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null) || true
echo "$OUT" | grep -q "SESSION START" && pass "session-start finds gitmem in ~/.claude.json without jq" \
    || fail "~/.claude.json without jq" "SESSION START" "$OUT"

# jq on Windows ends its lines with \r\n: a stand-in for it, and for the system.
mkdir -p "$TMPDIR/crlf-bin"
cat > "$TMPDIR/crlf-bin/jq" <<'STUB'
#!/bin/sh
exec node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{const v=process.argv[1].split(" ")[0].split(".").filter(Boolean).reduce((o,k)=>o?.[k],JSON.parse(d));if(v!=null)process.stdout.write(v+"\r\n")})' "$2"
STUB
chmod +x "$TMPDIR/crlf-bin/jq"
OUT=$(echo '{"tool_name":"Read","tool_input":{"file_path":"/x/.env"}}' | OSTYPE=msys PATH="$TMPDIR/crlf-bin:$PATH" bash "$SCRIPT_DIR/scripts/credential-guard.sh" 2>/dev/null) || true
echo "$OUT" | grep -q '"decision": "block"' && pass "Windows: credential-guard blocks with a jq that writes CRLF" \
    || fail "credential-guard with CRLF jq" "decision block" "$OUT"

# session-start: no pgrep must not stall the 10 s hook for the 7 s gate.
NO_PGREP_PATH=$(path_without "$TMPDIR/bin-no-pgrep" pgrep)
T0=$(date +%s)
OUT=$(echo "$IN" | GITMEM_ENABLED=true PATH="$NO_PGREP_PATH" bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null) || true
ELAPSED=$(( $(date +%s) - T0 ))
[ "$ELAPSED" -lt 4 ] && echo "$OUT" | grep -q "SESSION START" \
    && pass "session-start without pgrep does not stall (${ELAPSED}s)" \
    || fail "session-start without pgrep" "<4s and SESSION START" "${ELAPSED}s: $OUT"

# session-start: an unwritable debug log must not kill the hook under set -e.
BAD_TMP="$TMPDIR/bad-tmp"; mkdir -p "$BAD_TMP/gitmem-hooks-plugin-debug-$(id -u).log"
OUT=$(echo "$IN" | GITMEM_ENABLED=true TMPDIR="$BAD_TMP" PATH="$NO_PGREP_PATH" bash "$SCRIPT_DIR/scripts/session-start.sh" 2>/dev/null) || true
echo "$OUT" | grep -q "SESSION START" && pass "session-start survives an unwritable debug log" \
    || fail "unwritable debug log" "SESSION START" "$OUT"

# credential-guard: a quote or backslash in the path must still produce JSON that blocks.
OUT=$(printf '{"tool_name":"Read","tool_input":{"file_path":"/x/we\\"ird\\\\d/.env"}}' | bash "$SCRIPT_DIR/scripts/credential-guard.sh" 2>/dev/null) || true
echo "$OUT" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{process.exit(JSON.parse(d).decision==="block"?0:1)})' 2>/dev/null \
    && pass "credential-guard block is valid JSON for a path with quotes" \
    || fail "credential-guard JSON" "valid JSON, decision block" "$OUT"

# credential-guard: gitmem's own config.json holds the license, Supabase and
# OpenRouter keys after `activate`. Best effort: the default ".gitmem" folder name.
guard_read() { printf '{"tool_name":"Read","tool_input":{"file_path":"%s"}}' "$1" | bash "$SCRIPT_DIR/scripts/credential-guard.sh" 2>/dev/null || true; }
guard_bash() {
    node -e 'process.stdout.write(JSON.stringify({tool_name:"Bash",tool_input:{command:process.argv[1]}}))' "$1" \
        | bash "$SCRIPT_DIR/scripts/credential-guard.sh" 2>/dev/null || true
}
is_block() { echo "$1" | node -e 'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>{process.exit(JSON.parse(d).decision==="block"?0:1)})' 2>/dev/null; }

OUT=$(guard_read '/home/u/.gitmem/config.json')
is_block "$OUT" && pass "credential-guard blocks Read of .gitmem/config.json" \
    || fail "Read .gitmem/config.json" "decision block" "$OUT"

OUT=$(guard_read 'C:\\Users\\u\\.gitmem\\config.json')
is_block "$OUT" && pass "credential-guard blocks Read of a Windows .gitmem\\config.json path" \
    || fail "Read Windows .gitmem\\config.json" "decision block" "$OUT"

OUT=$(guard_read '/x/we\"ird/.gitmem/config.json')
is_block "$OUT" && pass "credential-guard block for .gitmem/config.json is valid JSON for a path with a quote" \
    || fail "Read .gitmem/config.json with a quote" "valid JSON, decision block" "$OUT"

for P in /repo/config.json /repo/tsconfig.json; do
    OUT=$(guard_read "$P")
    [ -z "$OUT" ] && pass "credential-guard allows Read of $P" \
        || fail "Read $P" "no output" "$OUT"
done

OUT=$(guard_bash 'cat ~/.gitmem/config.json')
is_block "$OUT" && pass "credential-guard blocks cat of .gitmem/config.json" \
    || fail "cat .gitmem/config.json" "decision block" "$OUT"

OUT=$(guard_bash 'head -c 400 ~/.gitmem/config.json')
is_block "$OUT" && pass "credential-guard blocks head -c of .gitmem/config.json" \
    || fail "head .gitmem/config.json" "decision block" "$OUT"

for CMD in "grep -c '\"api_key\"' ~/.gitmem/config.json" \
           "jq .project .gitmem/config.json | head -3" \
           "grep -c detail ~/.gitmem/config.json"; do
    OUT=$(guard_bash "$CMD")
    [ -z "$OUT" ] && pass "credential-guard allows: $CMD" \
        || fail "allowed: $CMD" "no output" "$OUT"
done

# ============================================================================
# TEST GROUP: one machine, two clients (GIT-128)
# ============================================================================

echo ""
echo -e "${YELLOW}=== Two clients, one store (GIT-128) ===${NC}"

HOST_NOW="${HOSTNAME:-$(hostname)}"
SCAR_A='{"scar_id":"aaaa1111","scar_title":"Scar A","scar_severity":"high","surfaced_at":"2026-01-01T00:00:00Z","source":"recall"}'
SCAR_A2='{"scar_id":"aaaa2222","scar_title":"Scar A2","scar_severity":"high","surfaced_at":"2026-01-01T00:01:00Z","source":"recall"}'
SCAR_B='{"scar_id":"bbbb1111","scar_title":"Scar B","scar_severity":"high","surfaced_at":"2026-01-01T00:00:00Z","source":"recall"}'
CONF_A='{"scar_id":"aaaa1111","decision":"N_A","evidence":"x"}'
CONF_B='{"scar_id":"bbbb1111","decision":"N_A","evidence":"x"}'
PUSH='{"session_id":"hook-test","tool_name":"Bash","tool_input":{"command":"git push origin main"}}'

# Two live sessions (server pid = this shell, alive): A owned by client 1111,
# B owned by client 2222 and started later, so B is the newest.
two_client_registry() {
    remove_session_registry
    mkdir -p "$TMPDIR/.gitmem"
    cat > "$TMPDIR/.gitmem/active-sessions.json" <<REG
{"sessions":[
 {"session_id":"sess-a","started_at":"2026-01-01T00:00:00Z","hostname":"$HOST_NOW","pid":$LIVE_PID,"client_pid":1111},
 {"session_id":"sess-b","started_at":"2026-01-01T00:05:00Z","hostname":"$HOST_NOW","pid":$LIVE_PID,"client_pid":2222}
]}
REG
}

setup_state 0 0
two_client_registry
create_session_data "sess-a" "[$SCAR_A]" "[]"
create_session_data "sess-b" "[$SCAR_B]" "[$CONF_B]"
OUT=$(echo "$PUSH" | GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
echo "$OUT" | grep -q '"decision": "block"' && echo "$OUT" | grep -q "Scar A" \
    && pass "A unconfirmed, B (newer session) confirmed its own → A's push still blocked" \
    || fail "A's gate survives B's confirmations" "block naming Scar A" "$OUT"

OUT=$(echo "$PUSH" | GITMEM_CLIENT_PID=2222 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
[ -z "$OUT" ] && pass "B's gate reads only B's session (confirmed) → not blocked by A's scars" \
    || fail "B's gate reads B's session" "empty output" "$OUT"

OUT=$(echo "$PUSH" | GITMEM_CLIENT_PID=3333 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
[ -z "$OUT" ] && pass "a client with no session of its own is not gated by other clients' sessions" \
    || fail "no own session" "empty output" "$OUT"

# Per scar: one confirmation no longer opens the gate for a later recall's scar.
setup_state 0 0
two_client_registry
create_session_data "sess-a" "[$SCAR_A,$SCAR_A2]" "[$CONF_A]"
OUT=$(echo "$PUSH" | GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
echo "$OUT" | grep -q '"decision": "block"' && echo "$OUT" | grep -q "Scar A2" && ! echo "$OUT" | grep -q "Scar A," \
    && pass "a scar surfaced after the last confirmation keeps the gate shut (names only that scar)" \
    || fail "per-scar gate" "block naming only Scar A2" "$OUT"

# Registries from servers older than GIT-128 carry no client_pid: still gated.
setup_state 0 0
remove_session_registry
mkdir -p "$TMPDIR/.gitmem"
echo "{\"sessions\":[{\"session_id\":\"legacy\",\"started_at\":\"2026-01-01T00:00:00Z\",\"hostname\":\"$HOST_NOW\",\"pid\":$LIVE_PID}]}" > "$TMPDIR/.gitmem/active-sessions.json"
create_session_data "legacy" "[$SCAR_A]" "[]"
OUT=$(echo "$PUSH" | GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
echo "$OUT" | grep -q '"decision": "block"' && pass "legacy entry without client_pid is still gated" \
    || fail "legacy entry gated" "block" "$OUT"

# GIT-103: two chats of one client. The desktop app looks like this, and so does
# Windows, where the client is not known at all.
chat_push() { printf '{"session_id":"%s","tool_name":"Bash","tool_input":{"command":"git push origin main"}}' "$1"; }
two_chat_registry() { # the client_pid field, or nothing
    remove_session_registry
    mkdir -p "$TMPDIR/.gitmem"
    cat > "$TMPDIR/.gitmem/active-sessions.json" <<REG
{"sessions":[
 {"session_id":"sess-a","started_at":"2026-01-01T00:00:00Z","hostname":"$HOST_NOW","pid":$LIVE_PID,$1"chat_id":"chat-a"},
 {"session_id":"sess-b","started_at":"2026-01-01T00:05:00Z","hostname":"$HOST_NOW","pid":$LIVE_PID,$1"chat_id":"chat-b"}
]}
REG
    create_session_data "sess-a" "[$SCAR_A]" "[]"
    create_session_data "sess-b" "[$SCAR_B]" "[$CONF_B]"
}
two_chats() { # name, client_pid field, PATH
    two_chat_registry "$2"
    OUT=$(chat_push chat-a | PATH="$3" GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
    echo "$OUT" | grep -q "Scar A" && pass "$1: a chat's own unconfirmed scar blocks its push" \
        || fail "$1: own scar" "block naming Scar A" "$OUT"
    OUT=$(chat_push chat-b | PATH="$3" GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
    [ -z "$OUT" ] && pass "$1: another chat's does not" || fail "$1: other chat's scar" "empty output" "$OUT"
    OUT=$(chat_push chat-c | PATH="$3" GITMEM_CLIENT_PID=1111 bash "$SCRIPT_DIR/scripts/recall-check.sh" 2>/dev/null)
    [ -z "$OUT" ] && pass "$1: a chat with no session is not held up" || fail "$1: no session" "empty output" "$OUT"
}
two_chats "one client" '"client_pid":1111,' "$PATH"
two_chats "client not known" '' "$PATH"
if command -v node >/dev/null 2>&1; then
    two_chats "without jq" '' "$(path_without "$TMPDIR/bin-nojq" jq)"
fi

# The end of a chat is marked for the server, only when it leaves a session open.
two_chat_registry ''
echo '{"session_id":"chat-a","reason":"other"}' | bash "$SCRIPT_DIR/scripts/session-end.sh"
echo '{"session_id":"chat-c","reason":"other"}' | bash "$SCRIPT_DIR/scripts/session-end.sh"
[ -f "$TMPDIR/.gitmem/hook-state/chat-a.ended" ] && [ ! -e "$TMPDIR/.gitmem/hook-state/chat-c.ended" ] \
    && pass "a chat that ends with its session open is marked as over" \
    || fail "ended marker" "chat-a.ended only" "$(ls "$TMPDIR/.gitmem/hook-state" 2>&1)"
echo '{"session_id":"chat-a","source":"resume"}' | GITMEM_ENABLED=true bash "$SCRIPT_DIR/scripts/session-start.sh" >/dev/null 2>&1
[ ! -e "$TMPDIR/.gitmem/hook-state/chat-a.ended" ] && pass "and no longer, once it is resumed" \
    || fail "ended marker removed" "no chat-a.ended" "still there"

# Detection without the override: the hook's client is its nearest non-shell
# ancestor. A node process stands in for Claude Code: it registers sessions with
# its own pid as client_pid and runs the hook through a shell, as Claude does.
# Windows has no such ancestry (src/services/process-identity.ts).
if [ -z "$WINDOWS" ]; then
setup_state 0 0
remove_session_registry
create_session_data "sess-a" "[$SCAR_A]" "[]"
create_session_data "sess-b" "[$SCAR_B]" "[$CONF_B]"
OUT=$(env -u GITMEM_CLIENT_PID REG="$TMPDIR/.gitmem/active-sessions.json" HOOK="$SCRIPT_DIR/scripts/recall-check.sh" \
    HOSTN="$HOST_NOW" SRV=$$ PUSH="$PUSH" node -e '
    const fs = require("fs"); const { spawnSync } = require("child_process");
    fs.writeFileSync(process.env.REG, JSON.stringify({ sessions: [
      { session_id: "sess-a", started_at: "2026-01-01T00:00:00Z", hostname: process.env.HOSTN, pid: Number(process.env.SRV), client_pid: process.pid },
      { session_id: "sess-b", started_at: "2026-01-01T00:05:00Z", hostname: process.env.HOSTN, pid: Number(process.env.SRV), client_pid: 2222 },
    ] }));
    const r = spawnSync("/bin/sh", ["-c", "bash \"$HOOK\""], { input: process.env.PUSH, encoding: "utf8" });
    process.stdout.write(r.stdout);' 2>/dev/null)
echo "$OUT" | grep -q '"decision": "block"' && pass "client detected from process ancestry (no override) → own session gated" \
    || fail "ancestry detection" "block" "$OUT"
fi

remove_session_registry

# ============================================================================
# TEST GROUP: one state folder per session, and none left behind (GIT-138)
# ============================================================================

echo ""
echo -e "${YELLOW}=== Session State (GIT-138) ===${NC}"

run_hook() { echo "$2" | GITMEM_ENABLED=true PATH="$NO_PGREP_PATH" bash "$SCRIPT_DIR/scripts/$1.sh" 2>/dev/null || true; }
folders() { find "$1" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | wc -l | tr -d ' '; }
input() { echo "{\"session_id\":\"$1\",\"tool_name\":\"Bash\",\"tool_input\":{\"command\":\"$2\",\"session_id\":\"not-this-one\"}}"; }
days_ago() { node -e 'const t=Date.now()/1000-86400*process.argv[1];for(const f of process.argv.slice(2))require("fs").utimesSync(f,t,t)' "$@"; }
# Pruning runs in the background.
wait_folders() { local i; for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do [ "$(folders "$1")" = "$2" ] && return 0; sleep 0.25; done; return 1; }

rm -rf "$STATE_ROOT"; create_session_registry "test-session"; create_session_data "test-session"

# All of them in one folder, each run a new process, as the client runs them.
run_hook session-start "$(input one ls)" >/dev/null
run_hook recall-check "$(input one ls)" >/dev/null
run_hook recall-check "$(input one 'git push')" >/dev/null
run_hook post-tool-use "$(input one 'git push')" >/dev/null
run_hook session-close-check "$(input one ls)" >/dev/null
[ "$(ls "$STATE_ROOT")" = "one" ] && [ "$(cat "$STATE_ROOT/one/tool_call_count")" = "2" ] && [ -s "$STATE_ROOT/one/audit.jsonl" ] \
    && pass "all four hooks share one folder, named by the input's own session_id" \
    || fail "one folder per session" "one/ with count 2 and an audit entry" "$(ls "$STATE_ROOT") count=$(cat "$STATE_ROOT"/*/tool_call_count 2>/dev/null)"

run_hook session-start "$(input one ls)" >/dev/null
[ "$(cat "$STATE_ROOT/one/tool_call_count")" = "2" ] && pass "SessionStart again in the same session (compaction) keeps its counters" \
    || fail "compaction keeps counters" "2" "$(cat "$STATE_ROOT/one/tool_call_count")"

# The nag, counted by the hooks themselves.
FIRST=0
for N in 1 2 3 4 5 6 7 8 9 10 11 12 13; do
    run_hook recall-check "$(input nag ls)" | grep -q "RECALL REMINDER" && [ "$FIRST" = "0" ] && FIRST=$N
done
[ "$FIRST" = "11" ] && pass "recall nag fires on the 11th tool call of a session" || fail "recall nag" "first at call 11" "first at call $FIRST"

# No usable id: no state, never a folder named after a pid.
rm -rf "$STATE_ROOT"
for BAD in '{}' 'not json' '{"session_id":""}' '{"session_id":7}' '{"session_id":"../../sessions"}' '{"session_id":".."}' '{"tool_input":{"session_id":"x"}}'; do
    for H in session-start recall-check post-tool-use session-close-check session-end; do run_hook $H "$BAD" >/dev/null; done
done
[ "$(folders "$STATE_ROOT")" = "0" ] && [ -d "$GITMEM_DIR/sessions/test-session" ] && pass "no usable session id → no state kept, nothing else touched" \
    || fail "no session id" "no folders, sessions/ intact" "$(ls -R "$STATE_ROOT" 2>&1)"
create_session_data "test-session" "[$SCAR_A]" "[]"
run_hook recall-check '{"tool_name":"Bash","tool_input":{"command":"git push"}}' | grep -q '"decision": "block"' \
    && pass "the confirmation gate still blocks without a session id" || fail "gate without id" "block" "no block"

# Cursor names it conversation_id.
run_hook session-start '{"conversation_id":"cur-1"}' >/dev/null
[ -d "$STATE_ROOT/cur-1" ] && pass "conversation_id is used when there is no session_id" || fail "conversation_id" "cur-1" "$(ls "$STATE_ROOT" 2>&1)"

# 20 sessions, started, used and ended.
rm -rf "$STATE_ROOT"; PEAK=0
for N in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
    run_hook session-start "$(input "s-$N" ls)" >/dev/null; run_hook recall-check "$(input "s-$N" ls)" >/dev/null
done
PEAK=$(folders "$STATE_ROOT")
for N in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do run_hook session-end "$(input "s-$N" ls)" >/dev/null; done
[ "$PEAK" = "20" ] && [ "$(folders "$STATE_ROOT")" = "0" ] && [ "$(folders "$GITMEM_LEGACY_STATE_PARENT")" = "0" ] \
    && pass "20 sessions started and ended → 0 state folders" || fail "20 sessions" "20 then 0" "$PEAK then $(folders "$STATE_ROOT")"

# Left behind: 50 old ones here, 50 in the old location. A session that has been
# open for two days and is still in use is not left behind.
OLD=()
for N in $(seq 1 50); do
    for D in "$STATE_ROOT/old-$N" "$GITMEM_LEGACY_STATE_PARENT/gitmem-hooks-$N"; do mkdir -p "$D"; echo 1 > "$D/tool_call_count"; OLD+=("$D"); done
done
mkdir -p "$STATE_ROOT/long-session" "$GITMEM_LEGACY_STATE_PARENT/gitmem-hooks-live" "$GITMEM_LEGACY_STATE_PARENT/someone-elses"
echo 5 > "$STATE_ROOT/long-session/tool_call_count"
days_ago 2 "${OLD[@]}" "$STATE_ROOT/long-session" "$GITMEM_LEGACY_STATE_PARENT/someone-elses"
run_hook recall-check "$(input long-session ls)" >/dev/null
run_hook session-start "$(input fresh ls)" >/dev/null
wait_folders "$STATE_ROOT" 2; wait_folders "$GITMEM_LEGACY_STATE_PARENT" 2
[ "$(ls "$STATE_ROOT" | tr '\n' ' ')" = "fresh long-session " ] && pass "one session start removes 50 stale folders, keeps a two-day-old session in use" \
    || fail "stale folders" "fresh long-session" "$(ls "$STATE_ROOT" | head -5)"
[ "$(ls "$GITMEM_LEGACY_STATE_PARENT" | tr '\n' ' ')" = "gitmem-hooks-live someone-elses " ] && pass "and 50 in the old temp location, touching nothing else there" \
    || fail "old location" "gitmem-hooks-live someone-elses" "$(ls "$GITMEM_LEGACY_STATE_PARENT" | head -5)"

remove_session_registry

# ============================================================================
# Summary
# ============================================================================

echo ""
echo -e "${YELLOW}=== Results ===${NC}"
echo -e "  Total: $TOTAL | ${GREEN}Pass: $PASS${NC} | ${RED}Fail: $FAIL${NC}"
echo ""

if [ $FAIL -gt 0 ]; then
    echo -e "${RED}SOME TESTS FAILED${NC}"
    exit 1
else
    echo -e "${GREEN}ALL TESTS PASSED${NC}"
    exit 0
fi
