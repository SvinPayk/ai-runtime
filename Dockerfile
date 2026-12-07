# syntax=docker/dockerfile:1.7

# Pinned official OpenCode V2 image. Never use :latest here: the runtime version
# is part of the tenant contract.
ARG OPENCODE_IMAGE=ghcr.io/anomalyco/opencode
ARG OPENCODE_VERSION=2.4.4

FROM ${OPENCODE_IMAGE}:${OPENCODE_VERSION}

# Redeclare build args so they are available inside the stage (image labels).
ARG OPENCODE_IMAGE
ARG OPENCODE_VERSION

LABEL org.opencontainers.image.title="opencode-runtime" \
      org.opencontainers.image.description="Local OpenCode V2 tenant runtime for the isolated-agent platform" \
      org.opencontainers.image.base.name="ghcr.io/anomalyco/opencode:${OPENCODE_VERSION}" \
      org.opencontainers.image.source="https://github.com/anomalyco/opencode"

USER root

# Some Docker networks cannot reach dl-cdn.alpinelinux.org; the official CDN
# mirror serves the same repositories.
# tini: PID 1 that forwards signals and reaps children.
# curl, jq: health check and smoke test.
# ca-certificates: HTTPS to the LLM gateway and Langfuse Cloud.
RUN sed -i 's|dl-cdn.alpinelinux.org|cdn.alpinelinux.org|' /etc/apk/repositories \
 && apk add --no-cache ca-certificates tini curl jq \
 && addgroup -S -g 10001 opencode \
 && adduser -S -D -H -u 10001 -G opencode -h /home/opencode opencode \
 && mkdir -p /home/opencode/.local/share/opencode /home/opencode/.cache /workspace /etc/opencode \
 && chown -R opencode:opencode /home/opencode /workspace

# Managed configuration has the highest precedence in OpenCode. Config is
# readable by the runtime user but not writable by it. In Docker Compose the
# same directory is bind-mounted read-only so agents and skills stay editable
# without rebuilding the image.
COPY --chown=root:root runtime/opencode/ /etc/opencode/
COPY --chown=root:root docker/entrypoint.sh /usr/local/bin/opencode-runtime-entrypoint
COPY --chown=root:root scripts/smoke.sh /usr/local/bin/opencode-runtime-smoke
RUN chmod 0555 /usr/local/bin/opencode-runtime-entrypoint /usr/local/bin/opencode-runtime-smoke \
 && chmod -R a=rX /etc/opencode

ENV HOME=/home/opencode \
    XDG_DATA_HOME=/home/opencode/.local/share \
    XDG_CACHE_HOME=/home/opencode/.cache \
    XDG_STATE_HOME=/home/opencode/.local/state \
    OPENCODE_PORT=4096 \
    OPENCODE_DISABLE_MODELS_FETCH=1

USER opencode
WORKDIR /workspace
EXPOSE 4096

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=5 \
  CMD curl -fsS -u "opencode:${OPENCODE_SERVER_PASSWORD}" "http://127.0.0.1:${OPENCODE_PORT}/api/info" >/dev/null || exit 1

ENTRYPOINT ["/sbin/tini", "--", "/usr/local/bin/opencode-runtime-entrypoint"]
CMD ["serve"]
