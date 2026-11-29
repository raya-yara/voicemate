// A small internet for browser tests. Names resolve through a table and every connection the guard
// proxy approves is delivered to one local server, so the real URL rules apply unchanged.

import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, type AddressInfo } from "node:net";
import type { BrowserOptions } from "../src/browser/types.js";

export const PUBLIC = "93.184.216.34";

export const OPTIONS: BrowserOptions = {
  noSandbox: false, maxSessions: 3, maxTabs: 3, idleMs: 60_000, disconnectMs: 60_000, actionMs: 2500,
  navigationMs: 5000, frameMs: 30, approvalMs: 5000, maxSteps: 12, searchUrl: "http://search.example.com/?q=",
};

type Handler = (req: IncomingMessage, res: ServerResponse, body: string) => void;

export async function fakeInternet() {
  const pages = new Map<string, string | Handler>();
  const dns = new Map<string, () => string[]>();
  const dialled: string[] = [];
  const requests: { method: string; url: string; body: string }[] = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    const url = `${req.headers.host}${req.url}`;
    requests.push({ method: req.method ?? "", url, body });
    const page = pages.get(url) ?? pages.get(url.split("?")[0]!);
    if (typeof page === "function") return page(req, res, body);
    res.writeHead(page === undefined ? 404 : 200, { "content-type": "text/html; charset=utf-8" });
    res.end(page ?? "<title>Not found</title>Not found");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    pages, dns, dialled, requests,
    html: (title: string, body: string, head = "") => `<!doctype html><html><head><title>${title}</title>${head}</head><body>${body}</body></html>`,
    network: {
      lookup: async (host: string) => dns.get(host)?.() ?? [PUBLIC],
      dial: (address: string) => {
        dialled.push(address);
        return connect({ host: "127.0.0.1", port });
      },
    },
    reset() {
      pages.clear();
      dns.clear();
      dialled.length = 0;
      requests.length = 0;
    },
    async stop() {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    },
  };
}

export type FakeInternet = Awaited<ReturnType<typeof fakeInternet>>;
