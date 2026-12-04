#!/bin/sh
# shellcheck shell=sh
#
# Entrypoint for the OpenClaw on iMessage template.
#
#   (no arguments)  Prepare the state volume, validate the variables, merge
#                   template settings into openclaw.json, and hand off to
#                   OpenClaw's upstream container entrypoint to run the gateway.
#   anything else   Drop to the node user and execute the command, for example
#                   `docker run --rm IMAGE openclaw --version`.
#                   (`docker exec` bypasses ENTRYPOINT; pass `-u node` there.)
#
# Secret values are never printed. Only variable names are.

set -eu

STATE_DIR=${OPENCLAW_STATE_DIR:-/home/node/.openclaw}
CACHE_DIR=${NODE_COMPILE_CACHE:-/var/tmp/openclaw-compile-cache}

if [ "$(id -u)" = 0 ]; then
    if [ -L "$STATE_DIR" ] || [ -L "$CACHE_DIR" ]; then
        printf '[template] Refusing to chown symlinked state or cache directory.\n' >&2
        exit 1
    fi
    if [ ! -d "$STATE_DIR" ]; then
        install -d -m 0700 -o node -g node "$STATE_DIR"
    fi
    if [ ! -d "$CACHE_DIR" ]; then
        install -d -m 0755 -o node -g node "$CACHE_DIR"
    fi
    chown -P -h -R node:node "$STATE_DIR" "$CACHE_DIR"
    export HOME=/home/node
    exec setpriv --reuid=1000 --regid=1000 --init-groups /opt/template/entrypoint.sh "$@"
fi

export HOME=/home/node
export OPENCLAW_STATE_DIR="$STATE_DIR"
install -d -m 0700 "$STATE_DIR" "$STATE_DIR/workspace"

if [ "$#" -gt 0 ]; then
    exec "$@"
fi

node /opt/template/configure.mjs
exec node /app/docker-entrypoint.mjs node /app/openclaw.mjs gateway
