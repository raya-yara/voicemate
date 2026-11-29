// The connection to VoiceMate on this computer.
//
// Both sides prove they hold the shared key before anything else is said, so another program using
// VoiceMate's port can't command this browser. The one-time code and the key never cross the socket.

const ALARM = "voicemate-link";
const enc = new TextEncoder();
const hex = (buffer) => [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
const fromHex = (text) => Uint8Array.from(text.match(/../g) ?? [], (b) => parseInt(b, 16));
const nonce = () => hex(crypto.getRandomValues(new Uint8Array(32)));

async function hmac(keyBytes, text) {
  const key = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, enc.encode(text)));
}
const same = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let different = 0;
  for (let i = 0; i < a.length; i++) different |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return different === 0;
};

// Content scripts run inside web pages' processes: they have no business reading the key (or anything
// else the extension keeps).
chrome.storage.local.setAccessLevel?.({ accessLevel: "TRUSTED_CONTEXTS" }).catch(() => {});

const load = async () => (await chrome.storage.local.get("voicemateLink")).voicemateLink ?? null;
const save = (link) => (link ? chrome.storage.local.set({ voicemateLink: link }) : chrome.storage.local.remove("voicemateLink"));
const validPort = (port) => Number.isInteger(port) && port > 0 && port < 65536;

/** Always this computer: only the port can be chosen. */
const address = (port) => `ws://127.0.0.1:${port}/bridge`;

/**
 * VoiceMate's own browser container adds docker.json to its copy of the extension, with where to connect
 * and the secret it shares with the server. There is none in the source, so any other copy of the
 * extension can only be connected by its user, with a code. Web pages can't read it: it isn't a
 * web-accessible resource.
 */
let deployed;
function deployment() {
  deployed ??= fetch(chrome.runtime.getURL("voicemate/docker.json")).then((r) => r.json()).then(
    ({ server, key }) => (/^[a-z][a-z0-9-]{0,62}:\d{1,5}$/.test(server) && /^[0-9a-f]{64}$/.test(key)
      ? { url: `ws://${server}/bridge`, key: fromHex(key) } : null),
    () => null);
  return deployed;
}

export class Link {
  /** `work` carries out calls; it is told when the connection goes. */
  constructor(work) {
    this.work = work;
    this.socket = null;
    this.state = "off"; // off | connecting | connected | unreachable | refused
    this.retry = 1000;
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === ALARM) this.start();
    });
  }

  setState(state) {
    if (this.state === state) return;
    this.state = state;
    chrome.runtime.sendMessage({ type: "voicemate:state", ...this.status() }).catch(() => {});
  }

  status() {
    return { state: this.state };
  }

  /** Connect if paired and switched on. Safe to call at any time. */
  async start() {
    const own = await deployment();
    if (own) return this.startDeployed(own);
    const link = await load();
    if (!link?.key || link.paused) {
      chrome.alarms.clear(ALARM);
      return this.setState("off");
    }
    // Brings the worker back if Chrome put it to sleep while VoiceMate wasn't running.
    chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    if (this.socket || this.state === "refused") return;
    this.setState("connecting");
    this.open(address(link.port), async (hello) => {
      const mine = nonce();
      const bound = `${hello.nonce}|${mine}|${chrome.runtime.id}`;
      const key = fromHex(link.key);
      return {
        message: { t: "connect", nonce: mine, proof: await hmac(key, `connect-extension|${bound}`) },
        expect: await hmac(key, `connect-server|${bound}`),
      };
    }).catch(() => {});
  }

  /** In VoiceMate's container: connect, and keep trying for as long as it takes. */
  startDeployed({ url, key }) {
    chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
    if (this.socket) return;
    this.setState("connecting");
    this.open(url, async (hello) => {
      const mine = nonce();
      const bound = `${hello.nonce}|${mine}|${chrome.runtime.id}`;
      return {
        message: { t: "connect", nonce: mine, proof: await hmac(key, `docker-extension|${bound}`) },
        expect: await hmac(key, `docker-server|${bound}`),
      };
    }).catch(() => {});
  }

  /** Pair using the code shown in VoiceMate. Throws an Error fit to show. */
  async pair(code, port) {
    if (await deployment()) throw new Error("This browser belongs to VoiceMate and connects by itself.");
    const clean = String(code).toUpperCase().replace(/[^A-Z0-9]/g, "");
    if (clean.length !== 20) throw new Error("The code has 20 letters and digits. Copy all of it.");
    if (!validPort(port)) throw new Error("The port must be a number from 1 to 65535.");
    this.drop();
    let key = null;
    await this.open(address(port), async (hello) => {
      const mine = nonce();
      const bound = `${hello.nonce}|${mine}|${chrome.runtime.id}`;
      const secret = enc.encode(clean);
      key = await hmac(secret, `key|${bound}`);
      return {
        message: { t: "pair", nonce: mine, proof: await hmac(secret, `pair-extension|${bound}`) },
        expect: await hmac(secret, `pair-server|${bound}`),
      };
    });
    await save({ key, port, paused: false });
    chrome.alarms.create(ALARM, { periodInMinutes: 0.5 });
  }

  /** Open the socket, prove both sides, then obey. Resolves once proved. */
  open(url, prove) {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      this.socket = ws;
      let expect = null;
      let proved = false;
      const giveUp = setTimeout(() => ws.close(), 8000);
      ws.onmessage = async ({ data }) => {
        if (this.socket !== ws || typeof data !== "string") return;
        let m;
        try {
          m = JSON.parse(data);
        } catch {
          return;
        }
        if (proved) {
          if (m.t === "beat") ws.send('{"t":"beat"}');
          else if (m.t === "call") this.answer(ws, m);
          return;
        }
        if (m.t === "hello" && expect === null && /^[0-9a-f]{64}$/.test(m.nonce ?? "")) {
          const proof = await prove(m);
          expect = proof.expect;
          if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(proof.message));
        } else if (m.t === "ok" && expect !== null && same(m.proof, expect)) {
          proved = true;
          clearTimeout(giveUp);
          this.retry = 1000;
          this.setState("connected");
          resolve();
        } else {
          ws.close(); // not VoiceMate, or not the one that was paired
        }
      };
      ws.onclose = async ({ code }) => {
        clearTimeout(giveUp);
        if (this.socket !== ws) return;
        this.socket = null;
        if (proved) this.work.disconnected();
        const refused = code === 4001 || code === 4002 || code === 4004;
        this.setState(refused ? "refused" : "unreachable");
        if (!proved) {
          reject(new Error(code === 4002 ? "That code is wrong or has expired. Get a new one in VoiceMate."
            : code === 4001 ? "VoiceMate did not accept the connection."
            : "VoiceMate could not be reached on this computer. Check that it is running and that the port is right."));
        }
        const own = await deployment();
        if (own || (!refused && code !== 4003)) {
          setTimeout(() => this.start(), this.retry);
          this.retry = Math.min(this.retry * 2, own ? 5000 : 20000);
        }
      };
    });
  }

  async answer(ws, { id, s, op, args }) {
    let reply;
    try {
      reply = { t: "result", id, ok: true, ...(await this.work.run(String(s), String(op), args ?? {})) };
    } catch (error) {
      reply = { t: "result", id, ok: false, error: { code: error.code ?? "failed", message: String(error.message ?? "").slice(0, 280) } };
    }
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
  }

  send(message) {
    if (this.state === "connected" && this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  sendFrame(session, base64) {
    const ws = this.socket;
    if (this.state !== "connected" || ws?.readyState !== WebSocket.OPEN || ws.bufferedAmount > 1_000_000) return;
    const id = enc.encode(session);
    const jpeg = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const out = new Uint8Array(1 + id.length + jpeg.length);
    out[0] = id.length;
    out.set(id, 1);
    out.set(jpeg, 1 + id.length);
    ws.send(out);
  }

  drop() {
    const ws = this.socket;
    this.socket = null;
    ws?.close();
    if (ws) this.work.disconnected();
    this.state = "off";
  }

  async setPaused(paused) {
    if (await deployment()) return;
    const link = await load();
    if (!link) return;
    await save({ ...link, paused });
    this.drop();
    if (paused) this.setState("off");
    await this.start();
  }

  async unpair() {
    if (await deployment()) return;
    await save(null);
    chrome.alarms.clear(ALARM);
    this.drop();
  }

  async details() {
    const link = await load();
    return { ...this.status(), paired: !!link?.key, paused: !!link?.paused, port: link?.port ?? 3001 };
  }
}
