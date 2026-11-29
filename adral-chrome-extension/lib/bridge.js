// The extension side of the local tools bridge: Claude Code (or any MCP client) drives this
// browser through bridge/mcp.mjs -> a local socket -> bridge/host.mjs, which Chrome runs as a
// native messaging host. Chrome only starts a host whose manifest names this extension, and the
// user turns the bridge on in Settings; it's off by default.
//
// Each connected client gets its own engine session and tab group ("Adral · claude-code") with
// every engine tool, and starts with no tab: tabs_context_mcp({ createIfEmpty }) opens its window,
// as with upstream Open Claude in Chrome. Results go back as MCP content blocks, unchanged.

import { Session } from "../engine/engine.js";

export const HOST_NAME = "ai.adral.browser_bridge";

const clip = (text, max) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class Bridge {
  constructor({ broadcast }) {
    this.broadcast = broadcast;
    this.port = null;
    this.enabled = false;
    this.retry = null;
    this.clients = new Map();  // client id -> name
    this.sessions = new Map(); // client id -> BrowserSession
    this.status = { state: "off" };
  }

  setStatus(status) {
    this.status = { ...status, clients: [...this.clients.values()] };
    this.broadcast({ type: "bridge", status: this.status });
  }

  setEnabled(on) {
    this.enabled = !!on;
    clearTimeout(this.retry);
    if (this.enabled) this.connect();
    else this.disconnect();
  }

  connect() {
    if (this.port) return;
    try {
      this.port = chrome.runtime.connectNative(HOST_NAME);
    } catch (error) {
      this.setStatus({ state: "error", error: error.message });
      return;
    }
    this.setStatus({ state: "connecting" });
    this.port.onMessage.addListener((message) => this.onMessage(message));
    this.port.onDisconnect.addListener(() => {
      const error = chrome.runtime.lastError?.message ?? "The bridge host exited.";
      this.port = null;
      this.endAll();
      if (!this.enabled) return this.setStatus({ state: "off" });
      this.setStatus({ state: "error", error });
      this.retry = setTimeout(() => this.connect(), 30000);
    });
  }

  disconnect() {
    const port = this.port;
    this.port = null;
    port?.disconnect();
    this.endAll();
    this.setStatus({ state: "off" });
  }

  endAll() {
    for (const session of this.sessions.values()) session.end().catch(() => {});
    this.sessions.clear();
    this.clients.clear();
  }

  post(message) {
    try {
      this.port?.postMessage(message);
    } catch {
      // The host went away mid-reply; its disconnect handler cleans up.
    }
  }

  onMessage(message) {
    switch (message.type) {
      case "ready":
        this.setStatus({ state: "connected" });
        break;
      case "hello":
        this.clients.set(message.client, clip(String(message.name || "Local tool"), 24));
        this.setStatus({ state: "connected" });
        break;
      case "bye":
        this.sessions.get(message.client)?.end().catch(() => {});
        this.sessions.delete(message.client);
        this.clients.delete(message.client);
        this.setStatus({ state: "connected" });
        break;
      case "call":
        this.call(message);
        break;
    }
  }

  async call({ client, id, tool, args }) {
    let session = this.sessions.get(client);
    if (!session) {
      session = new Session({ title: `VoiceMate · ${this.clients.get(client) ?? "Local tool"}` });
      this.sessions.set(client, session);
    }
    try {
      this.post({ client, id, ok: true, result: await session.call(tool, args ?? {}) });
    } catch (error) {
      // Only thrown once the user cancelled Chrome's debugging bar: drop this client's hold.
      session.end().catch(() => {});
      this.sessions.delete(client);
      this.post({ client, id, ok: false, error: error.message });
    }
  }
}
