import Fastify, { type FastifyInstance } from "fastify";
import { chatRoutes } from "./chat.js";
import type { Config, KeyState, RequiredKey } from "./config.js";
import { AdralClient } from "./llm/client.js";
import { ConversationStore } from "./llm/conversation.js";
import type { CompletionClient } from "./llm/types.js";
import type { Lookup } from "./tools/url-guard.js";

export interface HealthResponse {
  /** "degraded": the process is healthy but cannot do its job until configuration is fixed. */
  status: "ok" | "degraded";
  service: "voicemate-server";
  version: string;
  uptimeSeconds: number;
  timestamp: string;
  config: {
    ready: boolean;
    missing: RequiredKey[];
    invalid: RequiredKey[];
    flags: Record<RequiredKey, KeyState>;
  };
}

export const VERSION = "0.2.0";

export interface AppOptions {
  client?: CompletionClient;
  lookup?: Lookup;
}

export function buildApp(config: Config, options: AppOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: config.logLevel === "silent" ? false : { level: config.logLevel },
  });

  // Always 200 while the process serves requests: container health must not depend on API keys.
  // Reports names and states only, never values. Polled constantly, so request logs are muted.
  app.get("/health", { logLevel: "warn" }, async (_request, reply): Promise<HealthResponse> => {
    reply.header("cache-control", "no-store");
    return {
      status: config.ready ? "ok" : "degraded",
      service: "voicemate-server",
      version: VERSION,
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
      config: {
        ready: config.ready,
        missing: config.missing,
        invalid: config.invalid,
        flags: config.states,
      },
    };
  });

  // Chat needs only the Adral settings; LiveKit ones may still be missing.
  const { ADRAL_API_KEY: apiKey, ADRAL_API_BASE_URL: baseUrl } = config.values;
  const client = options.client ?? (apiKey && baseUrl ? new AdralClient({ apiKey, baseUrl, model: config.model }) : null);
  chatRoutes(app, { client, store: new ConversationStore(), allowedHosts: config.allowedHosts, lookup: options.lookup });

  return app;
}
