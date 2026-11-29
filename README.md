# Adral VoiceMate

Talk to an AI on the left, and watch it work in a real browser on the right. VoiceMate opens pages,
searches, reads, clicks and types in a Chromium you can see live, and asks you before it submits, sends,
buys or deletes anything. A working prototype: typed requests work, voice does not yet.

## Start

You need Docker. Nothing else: no API key, no `.env` file, no browser extension to install.

```
git clone https://github.com/raya-yara/voicemate.git
cd voicemate
docker compose up --build
```

Open **http://localhost:5173**. The first build takes a few minutes. The right panel goes from
**Starting** to **Connected** by itself. Press Ctrl+C to stop; `docker compose down -v` removes everything.

**Without a key** the whole app runs, and asking the AI something says: *Adral API key not configured. Add
your key to enable AI features.* VoiceMate never invents an answer or uses another AI instead.

**To turn the AI on**, copy `.env.example` to `.env`, put an Adral key after `ADRAL_API_KEY=`, and run
`docker compose up --build` again. Keys come from adral.ai, under Profile, API keys.

Then try: *Open https://en.wikipedia.org/wiki/Chennai and tell me one fact.*

## What is where

```
apps/server              Node.js + TypeScript + Fastify
  src/llm                Adral client, conversation history, the turn loop
  src/tools              Browser tool registry and URL guard
  src/browser            Chromium sessions, guard proxy, actions, approvals, live view
  src/bridge             Connection to your own Chrome, through the extension
apps/web                 React + TypeScript + Vite: the two-panel workspace
adral-chrome-extension   The extension; voicemate/ in it connects your Chrome to this app
docker/                  The browser container and the secret it shares with the server
docker-compose.yml       Runs everything, with health checks
```

## Configuration

Everything is optional.

| Variable | Purpose |
| --- | --- |
| `ADRAL_API_KEY` | Turns the AI on |
| `ADRAL_API_BASE_URL` | Adral Developer API. Default `https://adral.ai/api/v1` |
| `ADRAL_MODEL` | Default `adral/fast` |
| `ALLOWED_HOSTS` | Extra host names the server answers to |
| `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | For voice, in a later version |

`.env.example` lists the rest. **This repository is public: never commit `.env`.**

## Run locally

Needs Node.js 22.12 or newer and pnpm. Docker is not required.

```
pnpm install
pnpm --filter @voicemate/server exec playwright-core install chromium
pnpm dev
```

The second line downloads Chromium once, and does nothing if the right version is already there.

Web: http://127.0.0.1:5173. Server: http://127.0.0.1:3001/health. To run them in separate
terminals, use `pnpm dev:server` and `pnpm dev:web`. Keep the server on port 3001 in development;
the web app's proxy expects it there.

Add `?preview` to the web URL to switch between the voice states.

## Checks

```
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Run with Docker

Put `ADRAL_API_KEY` in `.env`, then:

```
docker compose up --build
```

Open http://localhost:5173. Stop `pnpm dev` first, or set `WEB_PORT`: both use 5173. How it works, and what
has not been verified, is in [docker/README.md](docker/README.md).

## Browsers

Under Docker there is one, the **Docker Browser**, and it needs no setup: see [docker/README.md](docker/README.md).
Running locally there are two. Choose in the right panel; VoiceMate never switches by itself.

| | Isolated browser | My Chrome |
| --- | --- | --- |
| What it is | A fresh Chromium run by the server | Your own Chrome, through the extension |
| Your accounts | None | **The sites you are signed in to** |
| Network | Every connection through the guard proxy | Per-tab rules, and each site is resolved before it is opened |
| Needs | Playwright's Chromium | Chrome 121 or newer with the extension |

To connect your Chrome: load `adral-chrome-extension` in `chrome://extensions`, choose **My Chrome** in
the right panel, get a code, and enter it in the extension's options. Pause or disconnect there, or
press Cancel on Chrome's debugging bar to stop at once. Only for a server on your own computer; the
Docker setup switches it off.

After changing `src/browser/page-script.ts`, run `pnpm --filter @voicemate/server extension-page`.

## Security

- **My Chrome** is paired by a one-time code that never crosses the connection. Both sides then prove
  they hold the shared key, every time, so no other program can command your Chrome or pose as it. Only
  the copy of the web app that paired can use it. The key is in `.voicemate/`, which is not committed.
- In your Chrome, VoiceMate works only in tabs it opened (or that you drag into its group). What it
  reads there is sent to Adral. DNS is checked before a site is opened but cannot be pinned, and
  Chrome's own protections (certificate and plain-http warnings) are never clicked through.

- **There is no sign-in.** Anyone who can reach the server can spend your Adral tokens, so ports are
  published on this machine only. Put authentication in front before exposing it.
- The API key stays in the server. Requests from other sites and unknown hosts are refused.
- Messages are sent to Adral. Conversations are kept in your browser, and in the server's memory
  until it restarts.
- Each conversation has a random key, held by your browser. Only that key can chat in it, watch its
  browser or answer its approvals.
- Tool calls must match a strict schema, and there is no tool that runs code.
- All browser traffic goes through a proxy inside the server. It resolves each name, refuses local,
  private and metadata addresses, and connects to the exact address it checked, so redirects,
  scripts and DNS rebinding cannot get around it. Chromium does no DNS and no direct UDP of its own.
- Chromium's sandbox is on. In a container that can't have one, the container isolates it instead.
- Submitting forms, signing in, buying, sending, deleting, and any button whose effect is not known
  to be harmless, wait for approval. The server enforces this from the real page element, and an
  approval covers one exact action: if the page changes, it no longer counts.
- Password, payment and code fields are never filled in or read. There is deliberately no way to sign
  in through VoiceMate yet.
- VoiceMate does not disguise its browser or solve CAPTCHAs. General search engines refuse automated
  browsers, so `search` uses Wikipedia unless `SEARCH_URL` says otherwise.
- **Limit:** a site's own scripts can act on a click that looks harmless, or while typing. Forms sent
  that way are stopped, but background requests cannot be told apart from normal page activity.

## Chat API

`POST /chat` with `{ conversationId, text, history }` answers with server-sent events: `start`,
`text`, `tool` (an action and its state), then one `done` or `error`. `POST /chat/:id/cancel` stops a
reply; `DELETE /conversations/:id` forgets a conversation and closes its browser; `POST
/approvals/:id` answers an approval. All need the conversation's key in `x-voicemate-session`.
`/live` is the WebSocket behind the right panel.

## GET /health

Returns 200 whenever the process is serving. `status` is `ok`, or `degraded` while configuration is
incomplete. It reports names and states only, never values.

```json
{
  "status": "degraded",
  "service": "voicemate-server",
  "version": "0.1.0",
  "uptimeSeconds": 12,
  "timestamp": "2026-01-01T00:00:00.000Z",
  "config": {
    "ready": false,
    "missing": ["ADRAL_API_KEY"],
    "invalid": ["LIVEKIT_URL"],
    "flags": {
      "ADRAL_API_KEY": "missing",
      "ADRAL_API_BASE_URL": "ok",
      "LIVEKIT_URL": "invalid",
      "LIVEKIT_API_KEY": "ok",
      "LIVEKIT_API_SECRET": "ok"
    }
  }
}
```
