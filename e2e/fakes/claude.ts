/**
 * A `claude` command. It answers with stream-json, as Claude Code's CLI
 * does, and keeps its session in a transcript file. When the prompt asks it
 * to fix the README, it commits a change and pushes the branch. It writes
 * each call's arguments and prompt to `<calls>.<n>.args` and
 * `<calls>.<n>.prompt`.
 */
export const fakeClaude = (calls: string) => `#!/bin/sh
set -e
n=1
while [ -e "${calls}.$n.args" ]; do n=$((n + 1)); done
printf '%s' "$*" > "${calls}.$n.args"
cat > "${calls}.$n.prompt"
session="session-$(basename "$PWD")"
mkdir -p "$CLAUDE_CONFIG_DIR/projects/p"
echo "call $n" >> "$CLAUDE_CONFIG_DIR/projects/p/$session.jsonl"
echo '{"type":"system","subtype":"init","model":"claude-opus-5-5","session_id":"'"$session"'"}'
result="Nothing to do."
if grep -q "fix the README" "${calls}.$n.prompt" && ! grep -q fixed README.md; then
  echo fixed >> README.md
  git commit -q -a -m "Fix the README"
  git push -q origin HEAD
  result="I fixed the README."
fi
echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$result"'","session_id":"'"$session"'"}'
`;
