#!/usr/bin/env bash
# Build, seed and smoke-test the OpenCode tenant demo on a clean machine.
#
# Usage:
#   ./scripts/bootstrap.sh
#   ./scripts/bootstrap.sh --check
#   ./scripts/bootstrap.sh --skip-netbox
#   ./scripts/bootstrap.sh --with-orchestration --run-demo
#
# External dependencies: Docker Compose v2, an OpenAI-compatible LLM gateway,
# a Langfuse project (or three), and a NetBox instance with an API token.

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${ENV_FILE:-$ROOT/.env}"
CHECK=0
SKIP_BUILD=0
SKIP_NETBOX=0
WITH_ORCH=0
RUN_DEMO=0

for arg in "$@"; do
  case "$arg" in
    --check) CHECK=1 ;;
    --skip-build) SKIP_BUILD=1 ;;
    --skip-netbox) SKIP_NETBOX=1 ;;
    --with-orchestration) WITH_ORCH=1 ;;
    --run-demo) RUN_DEMO=1; WITH_ORCH=1 ;;
    *) echo "Unknown argument: $arg" >&2; exit 2 ;;
  esac
done

if [ ! -f "$ENV_FILE" ]; then
  cp "$ROOT/.env.example" "$ENV_FILE"
  echo "Created $ENV_FILE from .env.example. Fill in the secrets, then rerun." >&2
  exit 1
fi

# Load .env without executing its contents.
while IFS='=' read -r key value; do
  key="${key%$'\r'}"
  key="$(printf '%s' "$key" | tr -d '[:space:]')"
  [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || continue
  value="${value%$'\r'}"
  if [ -z "${!key+x}" ]; then
    export "$key=$value"
  fi
done < "$ENV_FILE"

missing=()
require() {
  local name="$1"
  local value="${!name:-}"
  if [ -z "$value" ] || [ "$value" = "change-me" ]; then
    missing+=("$name")
  fi
}

require OPENCODE_SERVER_PASSWORD
require LLM_API_KEY
require NETBOX_URL
require NETBOX_TOKEN
require NETBOX_MCP_AUTH_TOKEN

if ! { [ -n "${LANGFUSE_PUBLIC_KEY:-}" ] && [ -n "${LANGFUSE_SECRET_KEY:-}" ]; } \
   && ! { [ -n "${LANGFUSE_IPAM_PUBLIC_KEY:-}" ] && [ -n "${LANGFUSE_IPAM_SECRET_KEY:-}" ]; }; then
  missing+=("LANGFUSE_PUBLIC_KEY + LANGFUSE_SECRET_KEY")
fi

if [ "$WITH_ORCH" -eq 1 ]; then
  require LANGFUSE_ORCHESTRATOR_PUBLIC_KEY
  require LANGFUSE_ORCHESTRATOR_SECRET_KEY
fi

if [ "${#missing[@]}" -gt 0 ]; then
  printf 'Fill these values in %s:\n' "$ENV_FILE" >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi

echo "Configuration: OK ($ENV_FILE)"
if [ "$CHECK" -eq 1 ]; then
  exit 0
fi

cd "$ROOT"

if [ "$SKIP_BUILD" -eq 0 ]; then
  echo
  echo "Building the runtime image"
  docker compose --env-file "$ENV_FILE" -f containers/ipam/compose.yml build
fi

echo
echo "Starting the IPAM tenant"
docker compose --env-file "$ENV_FILE" -f containers/ipam/compose.yml up -d --wait

echo
echo "Seeding Langfuse prompts and skills"
if command -v node >/dev/null 2>&1; then
  node scripts/seed-langfuse-content.mjs
else
  docker run --rm \
    -v "$ROOT:/work" -w /work \
    --env-file "$ENV_FILE" \
    node:24-alpine node scripts/seed-langfuse-content.mjs
fi

if [ "$SKIP_NETBOX" -eq 0 ]; then
  echo
  echo "Seeding NetBox demo data"
  if command -v pwsh >/dev/null 2>&1; then
    if ! pwsh -NoProfile -File containers/ipam/scripts/seed-netbox-demo.ps1; then
      echo "WARNING: NetBox seed failed; fix the token and rerun." >&2
    fi
  else
    if ! docker run --rm \
      -v "$ROOT:/work" -w /work \
      --env-file "$ENV_FILE" \
      mcr.microsoft.com/powershell:lts-alpine \
      pwsh -NoProfile -File containers/ipam/scripts/seed-netbox-demo.ps1; then
      echo "WARNING: NetBox seed failed; fix the token and rerun." >&2
    fi
  fi
else
  echo
  echo "Skipping NetBox seed (--skip-netbox)"
fi

echo
echo "Smoke-testing the IPAM tenant"
docker compose --env-file "$ENV_FILE" -f containers/ipam/compose.yml exec -T opencode opencode-runtime-smoke

echo
echo "Starting the Routing tenant"
docker compose --env-file "$ENV_FILE" -f containers/routing/compose.yml up -d --wait
docker compose --env-file "$ENV_FILE" -f containers/routing/compose.yml exec -T opencode opencode-runtime-smoke internet-routing

if [ "$WITH_ORCH" -eq 1 ]; then
  echo
  echo "Starting the A2A orchestration demo"
  A2A=(
    compose --env-file "$ENV_FILE"
    -f containers/orchestrator/compose.yml
    -f containers/orchestrator/compose.a2a.yml
  )
  docker "${A2A[@]}" build a2a-orchestrator
  docker "${A2A[@]}" up -d --wait

  if [ "$RUN_DEMO" -eq 1 ]; then
    if ! command -v node >/dev/null 2>&1; then
      echo "Node.js is required for --run-demo. Install Node 20+ and rerun." >&2
      exit 1
    fi
    node containers/orchestrator/demo.mjs --report containers/orchestrator/demo-run.html
  fi
fi

IPAM_PORT="${OPENCODE_HOST_PORT:-14096}"
ROUTING_PORT="${OPENCODE_ROUTING_HOST_PORT:-14097}"

echo
echo "Ready:"
echo "  IPAM      http://127.0.0.1:$IPAM_PORT"
echo "  Routing   http://127.0.0.1:$ROUTING_PORT"
if [ "$WITH_ORCH" -eq 1 ]; then
  echo "  A2A       http://127.0.0.1:14110  (gateway http://127.0.0.1:14130)"
fi
echo "  Password  OPENCODE_SERVER_PASSWORD from .env (user: opencode)"
