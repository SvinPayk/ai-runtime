#!/bin/sh
# Run inside the runtime container: docker compose exec opencode opencode-runtime-smoke
set -eu

base="http://127.0.0.1:${OPENCODE_PORT:-4096}"
auth="opencode:${OPENCODE_SERVER_PASSWORD:?OPENCODE_SERVER_PASSWORD is not set}"
agent="${1:-network-design}"

echo "checking health"
curl -fsS -u "$auth" "$base/api/info" | jq -e '.version != null' >/dev/null

echo "waiting for the ${agent} agent"
i=0
while [ "$i" -lt 60 ]; do
  if curl -fsS -u "$auth" "$base/api/agent" \
    | jq -e --arg agent "$agent" '.data | map(.id) | index($agent) != null' >/dev/null 2>&1; then
    break
  fi
  i=$((i + 1))
  sleep 2
done
if [ "$i" -ge 60 ]; then
  echo "opencode-runtime: ${agent} agent did not register" >&2
  exit 1
fi

echo "creating a session in /workspace"
session="$(curl -fsS -u "$auth" \
  -H 'content-type: application/json' \
  -d "$(jq -nc --arg agent "$agent" '{title:"runtime-smoke",agent:$agent,location:{directory:"/workspace"}}')" \
  "$base/api/session")"
session_id="$(printf '%s' "$session" | jq -er '.data.id')"

cleanup() {
  curl -fsS -u "$auth" -X DELETE "$base/api/session/$session_id" >/dev/null 2>&1 || true
}
trap cleanup EXIT INT TERM

echo "queueing a prompt without starting the model (resume=false)"
curl -fsS -u "$auth" \
  -H 'content-type: application/json' \
  -d '{"text":"runtime smoke test","resume":false}' \
  "$base/api/session/$session_id/prompt" >/dev/null

if curl -fsS -u "$auth" "$base/api/model" | jq -e '[.data[].id] | index("default") != null' >/dev/null 2>&1; then
  echo "model alias openai/default is registered"
else
  echo "warning: model alias openai/default is not registered yet; check LLM_API_KEY and LLM_BASE_URL" >&2
fi

echo "smoke test passed: session ${session_id}"
