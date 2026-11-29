#!/bin/sh
# Runs Chromium with the extension, and runs it again if it stops. Never prints the secret.
set -eu
umask 077

SECRET_FILE="${DOCKER_SECRET_FILE:-/run/voicemate/secret}"
SERVER="${DOCKER_BRIDGE_HOST:-server}"
BRIDGE_PORT="${DOCKER_BRIDGE_PORT:-3002}"
PROXY_PORT="${DOCKER_PROXY_PORT:-3128}"
SOURCE="${EXTENSION_SOURCE:-/opt/voicemate/extension}"
WORK="${WORK_DIR:-/tmp/voicemate}"
CHROMIUM="${CHROMIUM:-chromium}"

say() { echo "voicemate-browser: $*"; }

chromium_pid=""
xvfb_pid=""
stopping=0
finish() {
  stopping=1
  if [ -n "$chromium_pid" ]; then kill -TERM "$chromium_pid" 2>/dev/null || true; fi
  if [ -n "$xvfb_pid" ]; then kill -TERM "$xvfb_pid" 2>/dev/null || true; fi
}
trap finish TERM INT

waited=0
while [ ! -s "$SECRET_FILE" ]; do
  if [ "$waited" -ge 30 ]; then say "error: no connection secret was provided"; exit 1; fi
  waited=$((waited + 1))
  sleep 1
done

rm -rf "$WORK"
mkdir -p "$WORK"

# The sandbox needs user namespaces, which most container runtimes withhold. The container is the
# isolation then: no capabilities, no new privileges, and no network but VoiceMate's proxy.
sandbox=""
if ! unshare --user true 2>/dev/null; then
  sandbox="--no-sandbox"
  say "user namespaces are not available; relying on the container for isolation"
fi

# Xvfb will not make its socket directory itself unless it is root.
X11_DIR="${X11_DIR:-/tmp/.X11-unix}"
rm -f /tmp/.X99-lock "$X11_DIR/X99"
mkdir -p "$X11_DIR"
chmod 1777 "$X11_DIR"
Xvfb :99 -screen 0 1280x900x24 -nolisten tcp -noreset >/dev/null 2>&1 &
xvfb_pid=$!
export DISPLAY=:99
waited=0
while [ ! -e "$X11_DIR/X99" ]; do
  if [ "$waited" -ge 20 ] || ! kill -0 "$xvfb_pid" 2>/dev/null; then say "error: the virtual display did not start"; exit 1; fi
  waited=$((waited + 1))
  sleep 0.5
done

# A fresh copy of the extension for each run, with where to connect and the secret. Only the copy has
# them, and it is in memory.
prepare() {
  current="$(cat "$SECRET_FILE")"
  key="${current%% *}"
  rm -rf "$WORK/extension" "$WORK/profile"
  cp -R "$SOURCE" "$WORK/extension"
  chmod -R u+w "$WORK/extension"
  printf '{"server":"%s:%s","key":"%s"}' "$SERVER" "$BRIDGE_PORT" "$key" > "$WORK/extension/voicemate/docker.json"
  mkdir -p "$WORK/profile"
}

launch() {
  # No debugging port of any kind is opened. Everything pages load goes through the proxy; only the
  # extension's own connection to the server goes direct, and the browser does no DNS for pages.
  "$CHROMIUM" \
    --user-data-dir="$WORK/profile" \
    --disable-extensions-except="$WORK/extension" \
    --load-extension="$WORK/extension" \
    --proxy-server="http://$SERVER:$PROXY_PORT" \
    --proxy-bypass-list="<-loopback>;$SERVER:$BRIDGE_PORT" \
    --host-resolver-rules="MAP * ~NOTFOUND , EXCLUDE $SERVER" \
    --disable-quic \
    --force-webrtc-ip-handling-policy=disable_non_proxied_udp \
    --silent-debugger-extension-api \
    --disable-features=DisableLoadExtensionCommandLineSwitch,Translate,OptimizationHints,MediaRouter \
    --disable-background-networking --disable-component-update --disable-sync --disable-default-apps \
    --no-first-run --no-default-browser-check --password-store=basic --disable-breakpad --metrics-recording-only \
    --disable-session-crashed-bubble --hide-crash-restore-bubble --noerrdialogs \
    --renderer-process-limit=4 --js-flags=--max-old-space-size=512 \
    --window-size=1280,900 --window-position=0,0 \
    $sandbox about:blank >/dev/null 2>&1 &
  chromium_pid=$!
}

pause=1
while [ "$stopping" -eq 0 ]; do
  prepare
  launch
  started="$(date +%s)"
  say "Chromium started"
  # Watch for it to exit, or for the secret to be replaced.
  while [ "$stopping" -eq 0 ] && kill -0 "$chromium_pid" 2>/dev/null; do
    sleep 2
    if [ "$stopping" -eq 0 ] && [ -s "$SECRET_FILE" ] && [ "$(cat "$SECRET_FILE")" != "$current" ]; then
      say "the connection secret changed; restarting Chromium"
      kill -TERM "$chromium_pid" 2>/dev/null || true
      break
    fi
    if [ "$stopping" -eq 0 ] && ! kill -0 "$xvfb_pid" 2>/dev/null; then
      say "error: the virtual display stopped"
      finish
      wait "$chromium_pid" 2>/dev/null || true
      exit 1
    fi
  done
  code=0
  wait "$chromium_pid" 2>/dev/null || code=$?
  chromium_pid=""
  if [ "$stopping" -eq 1 ]; then break; fi
  if [ $(($(date +%s) - started)) -ge 60 ]; then pause=1; fi
  say "Chromium exited with code $code; starting it again in ${pause}s"
  sleep "$pause" || true
  pause=$((pause * 2))
  if [ "$pause" -gt 15 ]; then pause=15; fi
done
rm -rf "$WORK"
say "stopped"
