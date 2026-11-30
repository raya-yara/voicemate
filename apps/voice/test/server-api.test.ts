import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";
import { HttpServerApi, type Job, type LiveEvent } from "../src/server-api.js";

const JOB: Job = { conversationId: "c1", key: "k".repeat(43), browser: "docker", client: "c".repeat(32), maxMinutes: 10 };

let server: Server;
let wss: WebSocketServer;
let base: string;
let requests: { method: string; url: string; headers: IncomingMessage["headers"]; body: any }[];
let respond: (url: string, res: import("node:http").ServerResponse) => void;
let sockets: { ws: WebSocket; headers: IncomingMessage["headers"]; auth: Promise<any> }[];

beforeEach(async () => {
  requests = [];
  sockets = [];
  respond = (_url, res) => res.end("{}");
  server = createServer(async (req, res) => {
    let text = "";
    for await (const part of req) text += part;
    requests.push({ method: req.method ?? "", url: req.url ?? "", headers: req.headers, body: text ? JSON.parse(text) : null });
    respond(req.url ?? "", res);
  });
  wss = new WebSocketServer({ server, path: "/live" });
  wss.on("connection", (ws, req) => {
    sockets.push({ ws, headers: req.headers, auth: new Promise((resolve) => ws.once("message", (data) => resolve(JSON.parse(String(data))))) });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  for (const client of wss.clients) client.terminate();
  wss.close();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const until = async (check: () => boolean) => {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
};

describe("HttpServerApi", () => {
  it("asks for a spoken chat turn as the web app would, and reads its events", async () => {
    respond = (_url, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(": waiting\n\n");
      res.write('data: {"type":"start","model":"m"}\n\ndata: {"type":"text","delta":"Hi"}\n\n');
      res.end('data: {"type":"done","reason":"stop"}\n\n');
    };
    const api = new HttpServerApi(base + "/", JOB);
    const events = [];
    for await (const event of api.chat("hello", new AbortController().signal)) events.push(event);
    expect(events).toEqual([{ type: "start", model: "m" }, { type: "text", delta: "Hi" }, { type: "done", reason: "stop" }]);
    const [request] = requests;
    expect(request!.method).toBe("POST");
    expect(request!.url).toBe("/chat");
    expect(request!.body).toEqual({ conversationId: "c1", text: "hello", browser: "docker", voice: true });
    expect(request!.headers["x-voicemate-session"]).toBe(JOB.key);
    expect(request!.headers["x-voicemate-client"]).toBe(JOB.client);
    expect(request!.headers["content-type"]).toBe("application/json");
  });

  it("turns a refusal or a missing server into an error event", async () => {
    respond = (_url, res) => {
      res.writeHead(409, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "busy", message: "VoiceMate is still answering in this conversation." } }));
    };
    const api = new HttpServerApi(base, JOB);
    const refused = [];
    for await (const event of api.chat("hi", new AbortController().signal)) refused.push(event);
    expect(refused).toEqual([{ type: "error", code: "busy", message: "VoiceMate is still answering in this conversation." }]);

    const gone = new HttpServerApi("http://127.0.0.1:1", JOB);
    const unreachable = [];
    for await (const event of gone.chat("hi", new AbortController().signal)) unreachable.push(event);
    expect(unreachable).toEqual([{ type: "error", code: "unreachable", message: "VoiceMate's server can't be reached right now." }]);
  });

  it("says nothing more once stopped", async () => {
    respond = (_url, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write('data: {"type":"text","delta":"Hi"}\n\n');
    };
    const api = new HttpServerApi(base, JOB);
    const abort = new AbortController();
    const events = [];
    for await (const event of api.chat("hi", abort.signal)) {
      events.push(event);
      abort.abort();
    }
    expect(events).toEqual([{ type: "text", delta: "Hi" }]);
  });

  it("cancels and decides for this conversation only", async () => {
    respond = (url, res) => {
      res.writeHead(url.startsWith("/approvals/") && url.endsWith("f".repeat(32)) ? 410 : 200);
      res.end("{}");
    };
    const api = new HttpServerApi(base, JOB);
    await api.cancel();
    expect(await api.decide("a".repeat(32), "approve")).toBe(true);
    expect(await api.decide("f".repeat(32), "reject")).toBe(false);
    expect(await api.decide("../chat", "approve")).toBe(false);
    expect(requests.map((r) => [r.url, r.body])).toEqual([
      ["/chat/c1/cancel", {}],
      [`/approvals/${"a".repeat(32)}`, { conversationId: "c1", decision: "approve" }],
      [`/approvals/${"f".repeat(32)}`, { conversationId: "c1", decision: "reject" }],
    ]);
    expect(requests.every((r) => r.headers["x-voicemate-session"] === JOB.key)).toBe(true);
  });

  it("watches approvals like the panel, ignores frames, and reconnects", async () => {
    const api = new HttpServerApi(base, JOB, { retryMs: 10 });
    const seen: LiveEvent[] = [];
    const stop = api.watch((event) => seen.push(event));
    await until(() => sockets.length === 1);
    const first = sockets[0]!;
    expect(await first.auth).toEqual({ type: "auth", conversationId: "c1", key: JOB.key, browser: "docker", client: JOB.client });
    // The server's guard needs an Origin that matches the Host.
    expect(new URL(first.headers.origin!).host).toBe(first.headers.host);

    first.ws.send(JSON.stringify({ type: "ready" }));
    first.ws.send(Buffer.from([0xff, 0xd8, 0xff]));
    first.ws.send(JSON.stringify({ type: "state", state: { status: "ready" } }));
    first.ws.send(JSON.stringify({ type: "approval", approval: { id: "a".repeat(32), title: "Submit", reason: "", site: "x.com", details: [], msLeft: 1000 } }));
    first.ws.send(JSON.stringify({ type: "approval_closed", id: "a".repeat(32), outcome: "approved" }));
    await until(() => seen.length === 2);
    expect(seen.map((e) => e.type)).toEqual(["approval", "approval_closed"]);

    first.ws.close();
    await until(() => sockets.length === 2);
    stop();
    await until(() => sockets.every(({ ws }) => ws.readyState === ws.CLOSED));
    await new Promise((r) => setTimeout(r, 50));
    expect(sockets).toHaveLength(2);
  });
});
