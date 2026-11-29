#!/bin/sh
# Healthy means the whole path works: Chromium is up, the extension is in it, and the server accepted it.
curl -fsS --max-time 3 "http://${DOCKER_BRIDGE_HOST:-server}:${DOCKER_BRIDGE_PORT:-3002}/status" | grep -q '"connected":true'
