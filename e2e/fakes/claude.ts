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
# Agents can start at the same time, and only one of them can create the directory.
while ! mkdir "${calls}.$n.lock" 2>/dev/null; do n=$((n + 1)); done
printf '%s' "$*" > "${calls}.$n.args"
cat > "${calls}.$n.prompt"
session="session-$(basename "$PWD")"
mkdir -p "$CLAUDE_CONFIG_DIR/projects/p"
echo "call $n" >> "$CLAUDE_CONFIG_DIR/projects/p/$session.jsonl"
echo '{"type":"system","subtype":"init","model":"claude-opus-5-5","session_id":"'"$session"'"}'
if echo "$*" | grep -q "unattended job"; then
  if grep -q "missing permission" "${calls}.$n.prompt"; then
    node -e 'console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:JSON.stringify({verdict:"blocked",summary:"missing permission"})}))'
    exit
  fi
  if echo "$*" | grep -q "You are the build"; then
    if grep -q "missing detail" "${calls}.$n.prompt"; then echo detail >> README.md
    else echo built >> README.md
    fi
    if grep -q "large resource" "${calls}.$n.prompt"; then
      head -c 4194000 /dev/zero | tr '\\000' x > resource.txt
      git add resource.txt
    fi
    if grep -q "extra file" "${calls}.$n.prompt"; then
      if [ -e extra.txt ]; then
        git rm -q extra.txt
      else
        echo extra > extra.txt
        git add extra.txt
      fi
    fi
    git commit -q -a -m "Build"
  fi
  verdict=approved
  summary=ok
  if echo "$*" | grep -q "You are the review" && ! grep -q detail README.md; then
    verdict=fix
    summary="missing detail"
  fi
  node -e 'console.log(JSON.stringify({type:"result",subtype:"success",is_error:false,result:JSON.stringify({verdict:process.argv[1],summary:process.argv[2],...(process.argv[3].includes("What the docs miss") && {notes:"Ask @alice about #1."})})}))' "$verdict" "$summary" "$*"
  exit
fi
result="Nothing to do."
if grep -q "fix the README" "${calls}.$n.prompt" && ! grep -q fixed README.md; then
  echo fixed >> README.md
  git commit -q -a -m "Fix the README"
  git push -q origin HEAD
  result="I fixed the README."
fi
echo '{"type":"result","subtype":"success","is_error":false,"result":"'"$result"'","session_id":"'"$session"'"}'
`;
