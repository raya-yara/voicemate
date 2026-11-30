import Fastify, { type FastifyInstance } from "fastify";
import { BrowserActions } from "./browser/actions.js";
import { Approvals } from "./browser/approvals.js";
import { ChromeBridge } from "./bridge/bridge.js";
import { DockerBrowser } from "./bridge/docker.js";
import { Pairing } from "./bridge/pairing.js";
import { Live, reject, type HostName, type Viewable } from "./browser/live.js";
import { BrowserManager } from "./browser/manager.js";
import type { Dial } from "./browser/guard-proxy.js";
import { chatRoutes, NO_KEY, type Choice } from "./chat.js";
import type { Config, KeyState, RequiredKey } from "./config.js";
import { SessionKeys } from "./guard.js";
import { AdralClient } from "./llm/client.js";
import { ConversationStore } from "./llm/conversation.js";
import type { CompletionClient } from "./llm/types.js";
import { protectHosts, type Lookup } from "./tools/url-guard.js";
import { voiceRoutes } from "./voice.js";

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

export const VERSION = "0.5.0";

export interface AppOptions {
  client?: CompletionClient;
  lookup?: Lookup;
  /** Tests only: how the guard proxy reaches an address it has approved. */
  dial?: Dial;
  authMs?: number;
  pingMs?: number;
  beatMs?: number;
  /** Tests only: where the private listeners ended up. */
  onDocker?: (ports: { bridgePort: number; proxyPort: number }) => void;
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
  protectHosts(config.allowedHosts);
  const approvals = new Approvals();
  const network = { lookup: options.lookup, dial: options.dial };
  const pairing = new Pairing(config.bridgeFile);
  const choices: Choice[] = [];
  const docker = config.browser && config.docker ? new DockerBrowser(config.docker, config.browser, { ...network, beatMs: options.beatMs }) : null;
  const manager = config.browser && !docker ? new BrowserManager(config.browser, network) : null;
  const bridge = config.browser && config.bridge && !docker ? new ChromeBridge({
    name: "Chrome", options: config.browser, credentials: pairing, allowedHosts: config.allowedHosts, lookup: options.lookup, beatMs: options.beatMs,
  }) : null;

  // The first is the one used unless the user chooses another. Docker, when present, is the only one:
  // there is no falling back from it to a browser of some other kind.
  if (docker) choices.push({
    name: "docker", host: docker.bridge, executor: new BrowserActions(docker.bridge, approvals), close: (id) => docker.bridge.close(id),
    unavailable: () => (docker.bridge.connected ? null : docker.status().message),
  });
  if (manager) choices.push({
    name: "isolated", host: manager, executor: new BrowserActions(manager, approvals), close: (id) => manager.close(id), unavailable: () => null,
  });
  if (bridge) choices.push({
    name: "chrome", host: bridge, executor: new BrowserActions(bridge, approvals), close: (id) => bridge.close(id),
    unavailable: (client) => (bridge.connected && pairing.owns(client) ? null
      : "Your Chrome isn't connected. Connect it in the right panel, or switch to the isolated browser."),
  });

  const keys = new SessionKeys((id) => choices.some(({ host }) => host.state(id).status !== "closed"));
  if (choices.length) {
    const live = new Live({
      hosts: Object.fromEntries(choices.map((c) => [c.name, c.host])) as Partial<Record<HostName, Viewable>>, approvals, keys,
      allowedHosts: config.allowedHosts, ownsChrome: (client) => bridge !== null && pairing.owns(client), authMs: options.authMs, pingMs: options.pingMs,
    });
    app.server.on("upgrade", (req, socket, head) => {
      const path = (req.url ?? "").split("?")[0];
      if (path === "/live") live.upgrade(req, socket, head);
      else if (path === "/bridge" && bridge) bridge.upgrade(req, socket, head);
      else reject(socket, 404);
    });
    if (docker) app.addHook("onReady", async () => {
      const ports = await docker.start(config.host);
      options.onDocker?.(ports);
    });
    app.addHook("preClose", async () => {
      live.stop();
      bridge?.stop();
      await docker?.stop();
      await manager?.stop();
    });
  }
  chatRoutes(app, {
    client, keyProblem: config.states.ADRAL_API_KEY === "ok" ? "The Adral API address is not valid. Check ADRAL_API_BASE_URL." : NO_KEY,
    keys, approvals, choices, store: new ConversationStore(), allowedHosts: config.allowedHosts, lookup: options.lookup,
    maxSteps: config.browser?.maxSteps, docker, chrome: bridge ? { bridge, pairing } : null,
  });
  voiceRoutes(app, { config, keys });

  return app;
}
