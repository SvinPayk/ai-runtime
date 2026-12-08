FROM python:3.12-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PIP_NO_CACHE_DIR=1 \
    SETUPTOOLS_SCM_PRETEND_VERSION=0.0.0

RUN apt-get update \
 && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*

# Upstream opencode-a2a (OpenCode V1 server API), pinned by commit.
ARG OPENCODE_A2A_COMMIT=5d4700204445ce658361010cbda2fd344bc60dec
RUN pip install "git+https://github.com/Intelligent-Internet/opencode-a2a.git@${OPENCODE_A2A_COMMIT}"

RUN mkdir -p /data /workspace
WORKDIR /data
EXPOSE 8000

ENTRYPOINT ["opencode-a2a"]
CMD ["serve"]
