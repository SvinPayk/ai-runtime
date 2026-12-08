#!/bin/sh
# Run inside the runtime container: docker compose exec opencode opencode-runtime-smoke
set -eu

base="http://127.0.0.1:${OPENCODE_PORT:-4096}"
auth="opencode:${OPENCODE_SERVER_PASSWORD:?OPENCODE_SERVER_PASSWORD is not set}"
agent="${1:-network-design}"

echo "checking health"
curl -fsS -u "$auth" "$base/doc" | jq -e '.openapi != null' >/dev/null

echo "waiting for the ${agent} agent"
i=0
while [ "$i" -lt 90 ]; do
  if curl -fsS -u "$auth" "$base/agent" \
    | jq -e --arg agent "$agent" 'map(.name) | index($agent) != null' >/dev/null 2>&1; then
    break
  fi
  i=$((i + 1))
  sleep 2
done
if [ "$i" -ge 90 ]; then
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

echo "queueing a prompt without starting the model (noReply)"
curl -fsS -u "$auth" \
  -H 'content-type: application/json' \
  -d "$(jq -nc --arg agent "$agent" '{agent:$agent,noReply:true,parts:[{type:"text",text:"runtime smoke test"}]}')" \
  "$base/session/$session_id/message" >/dev/null

model="$(curl -fsS -u "$auth" "$base/config" | jq -r '.model // empty')"
if [ -n "$model" ]; then
  echo "model is configured: ${model}"
else
  echo "warning: model is not configured; check LLM_API_KEY and LLM_BASE_URL" >&2
fi

echo "smoke test passed: session ${session_id}"
