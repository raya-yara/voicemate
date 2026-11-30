# Adral VoiceMate

Talk to an AI on the left, and watch it work in a real browser on the right. VoiceMate opens pages,
searches, reads, clicks and types in a Chromium you can see live, and asks you before it submits, sends,
buys or deletes anything. Type, or talk: in English, Tamil, Hindi, Telugu, or English mixed with one
of them (see [Voice](#voice)).

## Start

You need Docker. Nothing else: no API key, no `.env` file, no browser extension to install.

```
git clone https://github.com/raya-yara/voicemate.git
cd voicemate
docker compose up
```

Open **http://localhost:5173**. The first start builds everything and takes a few minutes. After a
`git pull`, use `docker compose up --build` so that the changes are built too. The right panel goes from
**Starting** to **Connected** by itself. Press Ctrl+C to stop; `docker compose down -v` removes everything.

**Without a key** the whole app runs, and asking the AI something says: *Adral API key not configured. Add
your key to enable AI features.* VoiceMate never invents an answer or uses another AI instead.

**To turn the AI on**, copy `.env.example` to `.env`, put an Adral key after `ADRAL_API_KEY=`, and run
`docker compose up` again. Keys come from adral.ai, under Profile, API keys.

Then try: *Open https://en.wikipedia.org/wiki/Chennai and tell me one fact.*

## What is where

```
apps/server              Node.js + TypeScript + Fastify
  src/llm                Adral client, conversation history, the turn loop
  src/tools              Browser tool registry and URL guard
  src/browser            Chromium sessions, guard proxy, actions, approvals, live view
  src/bridge             Connection to your own Chrome, through the extension
  src/voice.ts           Voice tokens: who may talk, and sending the voice worker along
apps/voice               The voice worker: LiveKit Agents, speech through OpenRouter or Sarvam, spoken approvals
apps/web                 React + TypeScript + Vite: the two-panel workspace and voice mode
adral-chrome-extension   The extension; voicemate/ in it connects your Chrome to this app
docker/                  The browser container and the secret it shares with the server
docker-compose.yml       Runs everything, with health checks
```

## Configuration

Everything is optional. Copy `.env.example` to `.env` and change what you need there. **This repository is
public: never commit `.env`.** These are all the variables in it.

| API keys | Purpose | Default | With Docker |
| --- | --- | --- | --- |
| `ADRAL_API_KEY` | Turns the AI on. From adral.ai, under Profile, API keys | none | Yes |
| `LIVEKIT_API_KEY` | Voice: your LiveKit Cloud project's key | none | Yes |
| `LIVEKIT_API_SECRET` | Voice: your LiveKit Cloud project's secret | none | Yes |
| `OPENROUTER_API_KEY` | Voice: hearing and speaking through OpenRouter. Not needed when `ADRAL_API_BASE_URL` is OpenRouter: `ADRAL_API_KEY` is used | none | Yes |
| `SARVAM_API_KEY` | Voice: hearing and speaking through Sarvam instead of OpenRouter | none | Yes |

| Services | Purpose | Default | With Docker |
| --- | --- | --- | --- |
| `ADRAL_API_BASE_URL` | Address of the Adral Developer API | `https://adral.ai/api/v1` | Yes |
| `ADRAL_MODEL` | Adral model that answers | `adral/fast` | Yes |
| `LIVEKIT_URL` | Voice: your LiveKit Cloud project's address, `wss://…` | none | Yes |
| `SEARCH_URL` | Where `search` goes; the query is added at the end | `https://en.wikipedia.org/w/index.php?fulltext=1&ns0=1&search=` | Yes |

| Server | Purpose | Default | With Docker |
| --- | --- | --- | --- |
| `ALLOWED_HOSTS` | Extra host names to answer to, separated by commas | none (always this computer's own) | Yes |
| `LOG_LEVEL` | `fatal`, `error`, `warn`, `info`, `debug`, `trace` or `silent` | `info` | Yes |
| `WEB_PORT` | Port the app opens on with Docker | `5173` | Yes, and only there |
| `PORT` | Server port | `3001` | No: always `3001`, inside its container |
| `HOST` | Address the server listens on | `127.0.0.1` | No: always `0.0.0.0`, inside its container |

| Browser | Purpose | Default | With Docker |
| --- | --- | --- | --- |
| `BROWSER_MODE` | `local`, or `docker` for the browser in a container | `local` | No: always `docker` |
| `BROWSER_ENABLED` | `false`: actions are planned but not carried out | `true` | No: always `true` |
| `BROWSER_EXECUTABLE` | A Chromium to use instead of Playwright's (isolated browser) | none | No: the container has its own |
| `BRIDGE_ENABLED` | `false`: your own Chrome can't be connected | `true` | No: your own Chrome is never connected |
| `BROWSER_MAX_SESSIONS` | Conversations that can use a browser at once (1 to 20) | `3` | Yes |
| `BROWSER_MAX_TABS` | Tabs a conversation can have open in the isolated browser (1 to 20) | `4` | No: not used there |
| `BROWSER_IDLE_SECONDS` | Release an unused browser after this long (10 to 86400) | `600` | Yes |
| `BROWSER_DISCONNECT_SECONDS` | Release a browser nobody is watching after this long (1 to 3600) | `60` | No: always `60` |
| `BROWSER_ACTION_SECONDS` | Longest a click, typing or reading may take (1 to 60) | `8` | No: always `8` |
| `BROWSER_NAVIGATION_SECONDS` | Longest a page may take to open (1 to 120) | `20` | No: always `20` |
| `BROWSER_FRAME_MS` | Shortest time between live pictures, in milliseconds (30 to 5000) | `150` | No: always `150` |
| `BROWSER_MAX_STEPS` | Actions allowed for each message (1 to 100) | `25` | No: always `25` |
| `APPROVAL_SECONDS` | How long an approval waits for your answer (5 to 600) | `60` | Yes |

| Voice | Purpose | Default | With Docker |
| --- | --- | --- | --- |
| `COMPOSE_PROFILES` | `voice` starts the voice worker | none | Yes, and only there |
| `VOICE_MAX_SESSIONS` | Voice conversations at once (1 to 50) | `3` | Yes |
| `VOICE_MAX_MINUTES` | Longest a voice conversation lasts, in minutes (1 to 120) | `10` | Yes |
| `VOICE_STT_MODEL` | OpenRouter model that hears you | `elevenlabs/scribe-v2` | Yes |
| `VOICE_TTS_MODEL` | OpenRouter model that speaks | `elevenlabs/eleven-v4-turbo` | Yes |
| `VOICE_SPEAKER` | The voice: an OpenRouter voice name, or a Bulbul v3 voice with Sarvam | `sarah` with OpenRouter | Yes |
| `VOICEMATE_SERVER_URL` | Where the voice worker finds the server | `http://127.0.0.1:3001` | No: always the server container |

A blank value means the default, and so does a number outside the range given. An invalid `ADRAL_API_KEY` or
`ADRAL_API_BASE_URL` turns the AI off until it is corrected. Where the last column says *No*, the variable works
only without Docker, and setting it in `.env` changes nothing in the containers.

## Voice

Press the microphone and VoiceMate's voice mode takes over the left panel: a blob that listens, thinks
and speaks, with the browser still working on the right. Speak in English, Tamil, Hindi or Telugu, or
mix English with one of them; VoiceMate answers in the language you used. Talk over it to stop it, or
tap the blob.

**Setting it up.** Make a LiveKit Cloud project (the free plan is enough to start) and put its URL,
key and secret in `.env`. Speech goes through OpenRouter: if the chat already uses OpenRouter
(`ADRAL_API_BASE_URL=https://openrouter.ai/api/v1`), its key is used and there is nothing else to add;
otherwise set `OPENROUTER_API_KEY`. Then:

- Locally: `pnpm dev` starts the voice worker too. It stays off, saying which settings are missing,
  until they are all there.
- Docker: also set `COMPOSE_PROFILES=voice`, then `docker compose up --build`. The `voice` service
  connects out to LiveKit and OpenRouter; it publishes nothing.

**Speech.** Through OpenRouter, ElevenLabs Scribe v2 hears you: it detects the language of every
utterance and writes Tamil, Hindi and Telugu in their own scripts, English words in English. ElevenLabs
v4 Turbo speaks, about a second per sentence, and reads romanised Tamil with Tamil pronunciation. Both
were checked with Tamil, Telugu, Hindi, English and Tanglish. Set `SARVAM_API_KEY` to use Sarvam
(`saaras:v3` and Bulbul v3, made for Indian languages, streaming) instead.

**How it works.** The page asks the server for a voice token (`POST /voice/token`), which also sends the
voice worker to the same LiveKit room. When you stop talking, the worker transcribes what you said and
sends it to `POST /chat` with the conversation's key, exactly as typing would, marked as spoken so the
reply is short and in your language. It speaks the reply a sentence at a time as it streams in, and
relays every turn event to the page, so a spoken turn lands in the transcript and the plan list like a
typed one. A new request while one is running stops the old one first.

**Approvals.** When an action waits for approval, VoiceMate asks aloud and the card stays on screen.
Only a clear yes or no counts, in any of the four languages or their Latin spellings (yes, ஆமா, aama,
हाँ, haan, అవును; no, வேண்டாம், vendaam, नहीं, nahi, వద్దు); anything else is asked again. The answer
goes straight to `POST /approvals/:id`: the model never hears it and can't decide it.

**Limits.** LiveKit's end-of-turn model doesn't know Tamil or Telugu, so a pause ends your turn. Spoken
lines of VoiceMate's own (approvals, "still working") exist in English, Tamil, Hindi and Telugu.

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

Add `?preview` to the web URL to switch between the voice states. The microphone then opens voice
mode with made-up audio, so its look can be checked without LiveKit.

## Checks

```
pnpm lint
pnpm typecheck
pnpm test
pnpm build
```

## Run with Docker

```
docker compose up
```

Add `--build` after a `git pull`. For AI, put `ADRAL_API_KEY` in `.env` first.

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
- **Voice.** Your voice goes to LiveKit, and to OpenRouter (which passes it to ElevenLabs) or Sarvam
  to be transcribed; VoiceMate's replies go to them as text to be spoken. The voice token sends the
  conversation's key to the voice worker through LiveKit, so the
  worker can use that one conversation, and nothing else, as you do. Every voice conversation is
  limited in number and length (`VOICE_MAX_SESSIONS`, `VOICE_MAX_MINUTES`), because there is no sign-in.

## Chat API

`POST /chat` with `{ conversationId, text, history }` answers with server-sent events: `start`,
`text`, `tool` (an action and its state), then one `done` or `error`. `POST /chat/:id/cancel` stops a
reply; `DELETE /conversations/:id` forgets a conversation and closes its browser; `POST
/approvals/:id` answers an approval. `POST /voice/token` with `{ conversationId, browser }` gives `{
serverUrl, token, maxMinutes }` for a LiveKit room the voice worker joins too, and `POST /voice/end`
frees the slot. All need the conversation's key in `x-voicemate-session`. `/live` is the WebSocket
behind the right panel. `POST /chat` also takes `voice: true`, which the voice worker sends.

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
