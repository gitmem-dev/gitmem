#!/bin/bash
# GitMem Hooks Plugin — SessionEnd Hook
# Removes this session's hook state folder (GIT-138). A session that ends
# without running this (a crash, a client with no end event) is covered by the
# pruning in session-start.sh.
#
# Input: JSON via stdin (hook event data)
# Output: none. SessionEnd cannot block, and has 1.5 s by default, so this does
# nothing else.

HOOK_INPUT=$(cat -)

. "$(dirname "${BASH_SOURCE[0]}")/resolve-root.sh"
. "$(dirname "${BASH_SOURCE[0]}")/hook-state.sh"

STATE_DIR=$(gitmem_state_dir "$HOOK_INPUT")
[ -n "$STATE_DIR" ] && rm -rf "$STATE_DIR"

exit 0
