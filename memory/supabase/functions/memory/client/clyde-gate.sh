#!/bin/sh
# clyde-gate.sh prompt|pre|post: what older settings of Claude Code still run. It hands each call to clyde-hook.sh, which never
# refuses one: prompt is UserPromptSubmit, pre is PreToolUse, post is PostToolUse. Always exits 0.
hook="$HOME/.config/memory/clyde-hook.sh"
case ${1:-} in
  prompt) [ -x "$hook" ] && exec "$hook" claude UserPromptSubmit ;;
  pre) [ -x "$hook" ] && exec "$hook" claude PreToolUse ;;
  post) [ -x "$hook" ] && exec "$hook" claude PostToolUse ;;
esac
cat >/dev/null 2>&1
exit 0
