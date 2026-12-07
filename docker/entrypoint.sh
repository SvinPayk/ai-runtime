#!/bin/sh
set -eu

if [ -z "${OPENCODE_SERVER_PASSWORD:-}" ]; then
  echo "opencode-runtime: OPENCODE_SERVER_PASSWORD is required" >&2
  exit 64
fi

# The server reads OPENCODE_SERVER_PASSWORD; the CLI also accepts the legacy
# OPENCODE_PASSWORD name. Keep both in sync for in-container tooling.
export OPENCODE_PASSWORD="${OPENCODE_PASSWORD:-$OPENCODE_SERVER_PASSWORD}"

# Build the Basic auth header for the Langfuse REST API from the project
# keys, so the compose file does not need a pre-encoded secret.
if [ -z "${LANGFUSE_AUTH:-}" ] \
  && [ -n "${LANGFUSE_PUBLIC_KEY:-}" ] \
  && [ -n "${LANGFUSE_SECRET_KEY:-}" ]; then
  LANGFUSE_AUTH="$(printf '%s:%s' "$LANGFUSE_PUBLIC_KEY" "$LANGFUSE_SECRET_KEY" | base64 | tr -d '\n')"
  export LANGFUSE_AUTH
fi

if [ "$#" -eq 0 ]; then
  set -- serve
fi

if [ "$1" = "serve" ]; then
  shift
  exec opencode serve \
    --hostname 0.0.0.0 \
    --port "${OPENCODE_PORT:-4096}" \
    --print-logs \
    "$@"
fi

exec opencode "$@"
