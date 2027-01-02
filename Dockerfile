# OpenClaw on iMessage through Photon.
#
# Base: the official OpenClaw image, pinned to release 2026.12.24 (matching
# package.json's openclaw.build.openclawVersion) by tag and multi-arch digest.
# To upgrade, change the tag and the digest together.
FROM ghcr.io/openclaw/openclaw:2026.12.24@sha256:64a7b4e0aea60590a18c7c9d4361985adada95776f295b78c30b3cb457f55017

# The image starts as root so the entrypoint can fix ownership of a fresh
# Railway volume mounted at /home/node/.openclaw, then drops to the non-root
# "node" user (uid 1000) before configuring or starting OpenClaw.
# hadolint ignore=DL3002
USER root

# Install this repository's prebuilt Photon channel plugin and its runtime
# dependencies into an immutable path outside the volume, so every boot loads
# the plugin without a runtime npm step.
ENV PHOTON_PLUGIN_DIR=/opt/openclaw-photon
WORKDIR /opt/openclaw-photon
COPY package.json package-lock.json openclaw.plugin.json ./
COPY dist ./dist
RUN set -eu; \
    npm ci --omit=dev --ignore-scripts --no-audit --no-fund; \
    chmod -R a+rX /opt/openclaw-photon

COPY docker/entrypoint.sh /opt/template/entrypoint.sh
COPY docker/configure.mjs /opt/template/configure.mjs
RUN chmod 0755 /opt/template/entrypoint.sh /opt/template/configure.mjs \
 && install -d -m 0755 -o node -g node /var/tmp/openclaw-compile-cache

WORKDIR /app

ENV OPENCLAW_STATE_DIR=/home/node/.openclaw
ENV OPENCLAW_NO_RESPAWN=1
ENV NODE_COMPILE_CACHE=/var/tmp/openclaw-compile-cache

# Run the upstream healthcheck as the non-root node user so Docker never
# touches /home/node/.openclaw or gateway lock files as root.
HEALTHCHECK --interval=3m --timeout=10s --start-period=30s --retries=3 \
  CMD ["setpriv", "--reuid=1000", "--regid=1000", "--init-groups", "env", "HOME=/home/node", "node", "/app/dist/docker-healthcheck.js"]

ENTRYPOINT ["tini", "-s", "--", "/opt/template/entrypoint.sh"]
CMD []
