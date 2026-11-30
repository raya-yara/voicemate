// The voice worker: registers with LiveKit as "voicemate" and is sent to the rooms the server's
// voice tokens name (apps/server/src/voice.ts). `dev` for development, `start` in production.

import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { cli, ServerOptions } from "@livekit/agents";
import { SPEECH_HINT, speechChoice } from "./speech.js";

// The repository-root .env, for running without Docker. Real environment variables win.
const envFile = fileURLToPath(new URL("../../../.env", import.meta.url));
if (existsSync(envFile)) {
  try {
    process.loadEnvFile(envFile);
  } catch {}
}

const REQUIRED = ["LIVEKIT_URL", "LIVEKIT_API_KEY", "LIVEKIT_API_SECRET"];
const missing = REQUIRED.filter((name) => !process.env[name]?.trim());
if (!speechChoice(process.env)) missing.push(SPEECH_HINT);

if (missing.length) {
  // Names only, never values. Voice is optional: the rest of VoiceMate works without it.
  console.log(`voicemate-voice: voice is off until these are set: ${missing.join(", ")}`);
  if (process.argv.includes("start")) setInterval(() => {}, 1 << 30); // stay up, visibly unhealthy
} else {
  // The worker connects over WebSocket; an http(s) address names the same server.
  process.env.LIVEKIT_URL = process.env.LIVEKIT_URL!.trim().replace(/^http(s?):/, "ws$1:");
  const worker = new URL(import.meta.url.endsWith(".ts") ? "./worker.ts" : "./worker.js", import.meta.url);
  cli.runApp(new ServerOptions({ agent: fileURLToPath(worker), agentName: "voicemate" }));
}
