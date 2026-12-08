#!/bin/sh
set -eu

if [ -z "${OPENCODE_SERVER_PASSWORD:-}" ]; then
  echo "opencode-runtime: OPENCODE_SERVER_PASSWORD is required" >&2
  exit 64
fi

# The server reads OPENCODE_SERVER_PASSWORD; the CLI also accepts the legacy
# OPENCODE_PASSWORD name. Keep both in sync for in-container tooling.
export OPENCODE_PASSWORD="${OPENCODE_PASSWORD:-$OPENCODE_SERVER_PASSWORD}"

# V1 discovers local plugins in ~/.config/opencode/plugins. Copy the packaged
# plugin into the runtime user's home on every start so the image stays the
# source of truth even when the named volume already exists.
if [ -d /opt/opencode/plugins/langfuse-chat ]; then
  mkdir -p "${HOME}/.config/opencode/plugins"
  cp /opt/opencode/plugins/langfuse-chat/index.ts "${HOME}/.config/opencode/plugins/langfuse-chat.ts"
  cp /opt/opencode/plugins/langfuse-chat/registry.ts "${HOME}/.config/opencode/registry.ts"
  cp /opt/opencode/plugins/langfuse-chat/exporter.ts "${HOME}/.config/opencode/exporter.ts"
  chmod 0444 "${HOME}/.config/opencode/plugins/langfuse-chat.ts" \
    "${HOME}/.config/opencode/registry.ts" \
    "${HOME}/.config/opencode/exporter.ts"
fi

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
