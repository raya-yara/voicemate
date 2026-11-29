import { useEffect, useState } from "react";
import { disconnectChrome, newCode, type PairingCode } from "../chrome";
import type { ChromeLink } from "../useChrome";

/** Shown while "My Chrome" is chosen but isn't connected. */
export function ChromeCard({ chrome }: { chrome: ChromeLink }) {
  const [code, setCode] = useState<PairingCode | null>(null);
  const [problem, setProblem] = useState(false);
  const [copied, setCopied] = useState(false);
  const [now, setNow] = useState(Date.now);
  const { status, choose, refresh } = chrome;

  useEffect(() => {
    if (!code) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [code]);

  const get = async () => {
    setCopied(false);
    const next = await newCode();
    setNow(Date.now());
    setCode(next);
    setProblem(!next);
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(code!.code);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };
  const left = code ? Math.max(0, Math.ceil((code.expiresAt - now) / 1000)) : 0;

  return (
    <section className="chrome-card" aria-label="Connect your Chrome">
      <h2>{status?.yours ? "Waiting for your Chrome" : "Connect your Chrome"}</h2>
      {status && !status.available && <p>This server doesn't allow connecting Chrome.</p>}
      {status?.yours && <p>Open Chrome with the VoiceMate extension and it will connect by itself.</p>}
      {status?.available && !status.yours && (
        <>
          <p>VoiceMate will be able to open tabs in your own Chrome and work on sites <strong>you're signed in to</strong>.
            What it reads there is sent to Adral. It asks you here before it submits, sends, buys or deletes anything.</p>
          <ol>
            <li>In Chrome, open <code>chrome://extensions</code> and find VoiceMate (load it from <code>adral-chrome-extension</code> if it isn't there).</li>
            <li>Open its <strong>Details</strong>, then <strong>Extension options</strong>.</li>
            <li>Get a code here, enter it there, and agree.</li>
          </ol>
          {code && left > 0 ? (
            <p className="code"><code>{code.code}</code>
              <button className="text" onClick={() => void copy()}>{copied ? "Copied" : "Copy"}</button>
              <span className="indicator">Valid for {left}s</span></p>
          ) : (
            <p><button className="text approve" onClick={() => void get()}>{code ? "Get a new code" : "Get a code"}</button></p>
          )}
          {problem && <p className="toolong" role="alert">A code could not be made. Check that the server is running.</p>}
        </>
      )}
      <p>
        <button className="text" onClick={() => choose("isolated")}>Use the isolated browser instead</button>
        {status?.yours && <button className="text" onClick={() => void disconnectChrome().then(refresh)}>Disconnect</button>}
      </p>
    </section>
  );
}
