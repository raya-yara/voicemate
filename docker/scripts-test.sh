#!/bin/bash
# Runs the container scripts with stand-ins for Chromium, Xvfb and unshare.
R=$(cd "$(dirname "$0")/.." && pwd); T=$(mktemp -d); mkdir -p $T/bin $T/run $T/x11
pass=0; fail=0
ok() { if [ "$2" = "$3" ]; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: got [$2] wanted [$3]"; fi; }
has() { if grep -qF -- "$2" "$3"; then pass=$((pass+1)); else fail=$((fail+1)); echo "FAIL $1: no [$2]"; fi; }
hasnt() { if grep -qF -- "$2" "$3"; then fail=$((fail+1)); echo "FAIL $1: found [$2]"; else pass=$((pass+1)); fi; }
# secret.sh
SECRET_DIR=$T/run sh $R/docker/secret.sh > $T/secret.log 2>&1; ok "secret exits 0" $? 0
ok "secret format" "$(grep -cE '^[0-9a-f]{64} [0-9]{9,12}$' $T/run/secret)" 1
A=$(cat $T/run/secret); hasnt "secret not printed" "${A%% *}" $T/secret.log
SECRET_DIR=$T/run sh $R/docker/secret.sh > /dev/null; B=$(cat $T/run/secret); [ "$A" != "$B" ]; ok "secret is new each run" $? 0
tr -d '\r' < <(sed 's/$/\r/' $R/docker/secret.sh) | SECRET_DIR=$T/run sh > /dev/null; ok "secret.sh survives CRLF through compose's entrypoint" $? 0
B=$(cat $T/run/secret); KEY=${B%% *}
# stand-ins
cat > $T/bin/Xvfb <<E
#!/bin/sh
touch $T/x11/X99; echo xvfb "\$@" >> $T/xvfb.log; trap 'rm -f $T/x11/X99; exit 0' TERM; while :; do sleep 0.2; done
E
cat > $T/bin/unshare <<E
#!/bin/sh
[ -f $T/allow-userns ]
E
cat > $T/bin/chromium <<E
#!/bin/sh
echo run >> $T/runs; for a in "\$@"; do echo "\$a"; done > $T/args; cp $T/work/extension/voicemate/docker.json $T/seen.json; ls $T/work/extension > $T/seen.ls
[ -f $T/crash ] && { rm -f $T/crash; exit 139; }
trap 'echo term >> $T/terms; exit 0' TERM; while :; do sleep 0.2; done
E
chmod +x $T/bin/*; export PATH=$T/bin:$PATH
run() { DOCKER_SECRET_FILE=$T/run/secret EXTENSION_SOURCE=$R/adral-chrome-extension WORK_DIR=$T/work X11_DIR=$T/x11 sh $R/docker/browser/start.sh > $T/log 2>&1 & P=$!; }
waitfor() { for i in $(seq 1 60); do eval "$1" && return 0; sleep 0.25; done; return 1; }
runs() { [ -f $T/runs ] && wc -l < $T/runs | tr -d ' ' || echo 0; }
# normal start
run; waitfor '[ -f $T/seen.json ]'; ok "starts" $? 0; sleep 0.3
ok "deployment file" "$(cat $T/seen.json)" "{\"server\":\"server:3002\",\"key\":\"$KEY\"}"
has "extension copied" manifest.json $T/seen.ls
[ ! -e $R/adral-chrome-extension/voicemate/docker.json ]; ok "source untouched" $? 0
for a in "--load-extension=$T/work/extension" "--disable-extensions-except=$T/work/extension" "--proxy-server=http://server:3128" "--proxy-bypass-list=<-loopback>;server:3002" "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE server" "--disable-quic" "--force-webrtc-ip-handling-policy=disable_non_proxied_udp" "--user-data-dir=$T/work/profile" "--no-sandbox" "about:blank"; do has "flag $a" "$a" $T/args; done
hasnt "no debugging" "remote-debugging" $T/args; hasnt "secret not on the command line" "$KEY" $T/args; hasnt "secret not in the log" "$KEY" $T/log
has "display is local" "-nolisten tcp" $T/xvfb.log; has "says why no sandbox" "user namespaces are not available" $T/log
# replaced secret
SECRET_DIR=$T/run sh $R/docker/secret.sh > /dev/null; C=$(cat $T/run/secret); waitfor '[ "$(runs)" -ge 2 ]'; ok "restarts when the secret changes" $? 0; sleep 0.4
has "with the new one" "${C%% *}" $T/seen.json; hasnt "new secret not in log" "${C%% *}" $T/log
# clean stop
kill -TERM $P; waitfor '! kill -0 $P 2>/dev/null'; ok "stops on TERM" $? 0; wait $P; ok "clean exit" $? 0
[ ! -e $T/work ]; ok "wipes its working copy" $? 0; ok "chromium was told to stop" "$(wc -l < $T/terms | tr -d ' ')" 2
[ ! -e $T/x11/X99 ]; ok "display stopped" $? 0; has "says so" "voicemate-browser: stopped" $T/log
# crash, with a sandbox this time
rm -f $T/runs; touch $T/crash $T/allow-userns; run; waitfor '[ "$(runs)" -ge 2 ]'; ok "starts again after a crash" $? 0; has "reports the crash" "exited with code 139" $T/log; hasnt "sandbox kept when possible" "--no-sandbox" $T/args
# display dies
pkill -f "$T/bin/Xvfb" 2>/dev/null || kill $(ps -ef | grep "$T/bin/Xvfb" | grep -v grep | awk '{print $2}') 2>/dev/null; waitfor '! kill -0 $P 2>/dev/null'; ok "exits if the display stops" $? 0; wait $P; ok "with an error code" $? 1; has "and says why" "virtual display stopped" $T/log
# no display at all
printf '#!/bin/sh\nexit 1\n' > $T/bin/Xvfb; rm -f $T/x11/X99; run; wait $P; ok "no display: error" $? 1; has "says so" "virtual display did not start" $T/log
# no secret
rm -f $T/run/secret; printf '#!/bin/sh\nexit 0\n' > $T/bin/sleep; chmod +x $T/bin/sleep; run; wait $P; ok "no secret: error" $? 1; has "says so" "no connection secret" $T/log; rm $T/bin/sleep
# health.sh
printf '#!/bin/sh\necho "$@" > %s/curl.args; cat %s/status\n' $T $T > $T/bin/curl; chmod +x $T/bin/curl
echo '{"connected":true}' > $T/status; sh $R/docker/browser/health.sh; ok "healthy when connected" $? 0
echo '{"connected":false}' > $T/status; sh $R/docker/browser/health.sh; ok "unhealthy when not" $? 1
: > $T/status; sh $R/docker/browser/health.sh; ok "unhealthy when the server is gone" $? 1; has "asks the private listener" "http://server:3002/status" $T/curl.args
echo "passed $pass failed $fail"; rm -rf "${T:?}"; [ "$fail" -eq 0 ]
