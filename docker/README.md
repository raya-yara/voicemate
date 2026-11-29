# Docker Browser

`docker compose up --build`, then http://localhost:5173. Put `ADRAL_API_KEY` in `.env` first. Nothing is
installed, paired or configured by hand.

```
you ── 127.0.0.1:5173 ── web ──(edge)── server ──(edge)── Adral, and public sites
                                          │  3002 extension bridge, 3128 guard proxy
                                       (browser: internal, no internet)
                                          │
                                       browser: Xvfb + Chromium + adral-chrome-extension
```

## Compatibility blockers found before building it

1. The extension only connected to `ws://127.0.0.1`. It now also reads `voicemate/docker.json`, if its
   copy of the extension has one. The source never does.
2. Pairing needed a code and a checkbox. Docker uses a separate path with a shared secret; pairing is
   unchanged.
3. A refused connection was never retried. With a `docker.json` it keeps trying.
4. The server needed the Playwright browser for any browser at all. Browsers are now independent, and
   Docker mode starts no Playwright browser.
5. Google's Chrome no longer accepts `--load-extension`. Debian's Chromium does.
6. A non-root Xvfb won't create its socket directory. `start.sh` does.
7. Windows checkouts can give scripts CRLF endings. `.gitattributes` prevents it, and the images strip it.

Every extension API in use is a standard Chromium one; none needs Google Chrome.

## How it connects

`secret` makes a new random secret on every `up`, in a volume only `server` and `browser` mount, read-only.
`start.sh` copies the extension into memory and adds `docker.json` with the server's name and the secret.
Both sides then prove they hold it by HMAC over fresh random numbers; it never crosses the network. It is
refused if missing, wrong or older than 30 days, and a replaced secret restarts Chromium. Web pages and
content scripts can't read `docker.json`, because it isn't a web-accessible resource.

## How it is contained

- The browser's network is internal. Its only way out is the guard proxy, which resolves every name,
  refuses private addresses and connects to the address it checked.
- No debugging port is opened, and only the web port is published, on this machine only.
- No capabilities, no new privileges, read-only root, profile in memory, memory and process limits.
- Chromium's own sandbox is used if the host allows user namespaces; otherwise the container is the
  isolation, and the log says so.
- The profile is shared by all conversations in one run, and discarded when it stops.

## Not verified

These files were written on a machine without Docker. `apps/server/test/docker.test.ts` runs the real
extension in real Chrome with the same flags, secret and proxy, and `docker/scripts-test.sh` runs the
scripts with stand-ins. Neither covers: building the images, Debian's Chromium, Xvfb, the internal
network, the health checks, memory limits, or the sandbox inside a container. Check those first:

```
docker compose up --build
docker compose ps                      # server, browser and web healthy; secret exited 0
docker compose logs browser            # "Chromium started"
docker compose exec browser curl -m 5 https://example.com   # must fail: no way out but the proxy
docker compose kill browser && docker compose up -d browser  # the panel shows it go and come back
docker compose down -v                 # removes everything, including the secret
```
