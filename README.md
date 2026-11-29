# Adral VoiceMate

A voice and browser assistant workspace. Typed messages are answered by Adral AI and stream into the
left panel. Browser tool calls are validated and shown as plans on the right, but **not run**: there
is no browser, speech or LiveKit connection yet.

```
apps/server              Node.js + TypeScript + Fastify
  src/llm                Adral client, conversation history, the turn loop
  src/tools              Browser tool registry and URL guard
apps/web                 React + TypeScript + Vite: the two-panel workspace
adral-chrome-extension   The original extension, unchanged by this work
docker-compose.yml       For deployment: runs both apps with health checks
```

## Configuration

Copy `.env.example` to `.env` and fill it in. **This repository is public: never commit `.env`.**

| Variable | Purpose |
| --- | --- |
| `ADRAL_API_KEY` | Adral AI credential |
| `ADRAL_API_BASE_URL` | Adral Developer API, `https://adral.ai/api/v1` |
| `ADRAL_MODEL` | Optional model id, default `adral/fast` |
| `ALLOWED_HOSTS` | Optional extra host names the server answers to |
| `LIVEKIT_URL` | LiveKit server, ws(s) or http(s) |
| `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET` | LiveKit credentials |

Everything starts without them. Missing or malformed values are listed by `/health` and in the
setup banner. Restart the server after changing `.env`.

## Run locally

Needs Node.js 22.12 or newer and pnpm. Docker is not required.

```
pnpm install
pnpm dev
```

Web: http://127.0.0.1:5173. Server: http://127.0.0.1:3001/health. To run them in separate
terminals, use `pnpm dev:server` and `pnpm dev:web`. Keep the server on port 3001 in development;
the web app's proxy expects it there.

Add `?preview` to the web URL to switch between the voice states.

## Checks

```
pnpm typecheck
pnpm test
pnpm build
```

## Deploy with Docker (optional)

```
docker compose up --build
```

Web: http://localhost:8080. Server: http://localhost:3001/health. Change the ports with `WEB_PORT`
and `SERVER_PORT` in `.env`.

## Security

- **There is no sign-in.** Anyone who can reach the server can spend your Adral tokens, so ports are
  published on this machine only. Put authentication in front before exposing it.
- The API key stays in the server. Requests from other sites and unknown hosts are refused.
- Messages are sent to Adral. Conversations are kept in your browser, and in the server's memory
  until it restarts.
- Tool calls must match a strict schema. URLs must be http(s) and public: local, private and metadata
  addresses are blocked, including names that resolve to them. DNS can change after that check, so
  the browser phase must check every connection again.

## Chat API

`POST /chat` with `{ conversationId, text, history }` answers with server-sent events: `start`,
`text`, `tool` (`planned` or `refused`), then one `done` or `error`. `POST /chat/:id/cancel` stops a
reply; `DELETE /conversations/:id` forgets a conversation.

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
