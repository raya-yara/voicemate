#!/bin/sh
# Makes a new secret for this run, readable only by the server and the browser. Prints nothing of it.
set -eu
umask 077
DIR="${SECRET_DIR:-/run/voicemate}"
key="$(head -c 32 /dev/urandom | od -An -v -tx1 | tr -d ' \n')"
if [ "${#key}" -ne 64 ]; then echo "voicemate-secret: error: no randomness"; exit 1; fi
printf '%s %s\n' "$key" "$(date +%s)" > "$DIR/secret.new"
chmod 0400 "$DIR/secret.new"
chown 1000:1000 "$DIR/secret.new" "$DIR" 2>/dev/null || true
mv -f "$DIR/secret.new" "$DIR/secret"
echo "voicemate-secret: ready"
