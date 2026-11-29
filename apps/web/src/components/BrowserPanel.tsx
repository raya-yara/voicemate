import { useEffect, useRef, useState } from "react";
import type { Plan } from "../chat";
import { needsKey, NO_KEY, wrongSettings, type Health } from "../health";
import type { FrameFeed, LiveBrowser } from "../useBrowser";
import type { Browser } from "../chrome";
import type { ChromeLink } from "../useChrome";
import { ApprovalCard } from "./ApprovalCard";
import { ChromeCard } from "./ChromeCard";
import { Icon } from "./Icon";

function SetupBanner({ health, recheck, compact }: { health: Health; recheck: () => Promise<void>; compact: boolean }) {
  const [busy, setBusy] = useState(false);
  const wrong = wrongSettings(health);
  // Settings for features that don't exist yet (voice) are optional, and not worth a warning.
  if (health.state !== "unreachable" && !needsKey(health) && wrong.length === 0) return null;
  // While a page is open the page comes first: the details are shown again once it closes.
  if (compact && health.state === "incomplete") {
    return <p className="strip">{needsKey(health) ? NO_KEY : `Not valid: ${wrong.join(", ")}`}</p>;
  }
  const check = async () => {
    setBusy(true);
    await recheck();
    setBusy(false);
  };
  return (
    <div className="banner" role="alert" data-kind={health.state}>
      <Icon name="alert" />
      <div>
        {health.state === "unreachable" ? (
          <>
            <strong>Can't reach the VoiceMate server</strong>
            <p>Start it with <code>pnpm dev:server</code>, or check that its container is running.</p>
          </>
        ) : (
          <>
            <strong>{needsKey(health) ? NO_KEY : "A setting needs attention"}</strong>
            {wrong.length > 0 && <ul>{wrong.map((key) => <li key={key}><code>{key}</code> is not valid</li>)}</ul>}
            <p>{needsKey(health) ? <>Put <code>ADRAL_API_KEY</code> in <code>.env</code>, then start VoiceMate again.</> : <>Correct it in <code>.env</code>, then start VoiceMate again.</>}</p>
          </>
        )}
      </div>
      <button className="text" onClick={check} disabled={busy}>{busy ? "Checking…" : "Check again"}</button>
    </div>
  );
}

const LABELS: Record<Plan["state"], string> = {
  planned: "Planned, not run", refused: "Blocked", running: "Working", done: "Done", failed: "Failed",
  awaiting_approval: "Waiting for you", rejected: "Not approved", cancelled: "Stopped",
};
const SHOWN = 3;

function Plans({ plans }: { plans: Plan[] }) {
  if (plans.length === 0) return null;
  return (
    <ul className="plans" aria-label="Browser actions">
      {plans.slice(-SHOWN).map((plan) => (
        <li key={plan.id} data-state={plan.state}>
          <strong>{LABELS[plan.state]}</strong>
          <code>{plan.name}</code>
          <span>{plan.summary}</span>
          {plan.detail && plan.state !== "awaiting_approval" && <span className="detail">{plan.detail}</span>}
        </li>
      ))}
    </ul>
  );
}

/** Draws frames straight onto one image element, newest first, without re-rendering anything. */
function Preview({ feed, title }: { feed: FrameFeed; title: string }) {
  const image = useRef<HTMLImageElement>(null);
  const [has, setHas] = useState(false);
  useEffect(() => {
    let shown: string | null = null;
    let waiting: ArrayBuffer | null = null;
    let decoding = false;
    const draw = (jpeg: ArrayBuffer) => {
      const img = image.current;
      if (!img) return;
      decoding = true;
      const url = URL.createObjectURL(new Blob([jpeg], { type: "image/jpeg" }));
      const finish = () => {
        if (shown) URL.revokeObjectURL(shown);
        shown = url;
        decoding = false;
        // Frames that arrived meanwhile are skipped, except the newest.
        if (waiting) {
          const next = waiting;
          waiting = null;
          draw(next);
        }
      };
      img.onload = img.onerror = finish;
      img.src = url;
    };
    const unsubscribe = feed.subscribe((jpeg) => {
      setHas(jpeg !== null);
      if (!jpeg) {
        waiting = null;
        image.current?.removeAttribute("src");
      } else if (decoding) waiting = jpeg;
      else draw(jpeg);
    });
    return () => {
      unsubscribe();
      if (shown) URL.revokeObjectURL(shown);
    };
  }, [feed]);
  return <img ref={image} className="frame" hidden={!has} alt={title ? `Live view of ${title}` : "Live view of the browser"} draggable={false} />;
}

const NAMES: Record<Browser, string> = { isolated: "Isolated browser", chrome: "My Chrome", docker: "Docker Browser" };
const DOCKER = { starting: "Starting", connected: "Connected", disconnected: "Disconnected", error: "Error" };
const STATUS = { closed: "Closed", starting: "Starting", idle: "Ready", loading: "Loading", error: "Error" };

interface Props {
  browser: LiveBrowser;
  plans: Plan[];
  health: Health;
  recheck: () => Promise<void>;
  chrome: ChromeLink;
}

export function BrowserPanel({ browser, plans, health, recheck, chrome }: Props) {
  const { state, connection, approvals, feed, decide } = browser;
  const { action } = state;
  const loading = state.status === "loading" || state.status === "starting";
  const open = state.status !== "closed";
  const working = action?.state === "running" || action?.state === "awaiting_approval";
  const planned = plans.filter((plan) => plan.state === "planned").length;
  const blocked = plans.filter((plan) => plan.state === "refused").length;
  const summary = action && open ? `Step ${action.step}: ${action.summary}`
    : [planned && `${planned} planned`, blocked && `${blocked} blocked`].filter(Boolean).join(", ");
  const { docker } = chrome;
  const connecting = chrome.choice === "chrome" && !chrome.ready && chrome.modes.length > 0;
  const why = "VoiceMate controls this browser";
  return (
    <section className="panel browser" aria-label="Browser">
      <header className="bar">
        <button className="icon" disabled aria-label="Back" title={why}><Icon name="back" /></button>
        <button className="icon" disabled aria-label="Forward" title={why}><Icon name="forward" /></button>
        <button className="icon" disabled aria-label="Refresh" title={why}><Icon name="refresh" /></button>
        <input className="url" type="text" inputMode="url" readOnly disabled={!state.url} value={state.url}
          placeholder="No page open" aria-label="Page address" />
      </header>
      <div className="progress" data-loading={loading} role="progressbar" aria-label="Page loading" aria-hidden={!loading} />
      <div className="pageinfo">
        <select className="which" aria-label="Browser to use" value={chrome.choice} disabled={chrome.modes.length < 2}
          onChange={(event) => chrome.choose(event.target.value as Browser)}>
          {(chrome.modes.length ? chrome.modes : [chrome.choice]).map((b) => <option key={b} value={b}>{NAMES[b]}</option>)}
        </select>
        {docker && <span className="link-state" data-state={docker.state} role="status">{DOCKER[docker.state]}</span>}
        <span className="title">{state.title || "No page"}</span>
        <span className="spacer" />
        {state.tabs > 1 && <span className="indicator">{state.tabs} tabs</span>}
        <span className="indicator" data-on={loading} data-error={state.status === "error"}>{STATUS[state.status]}</span>
        <span className="indicator action" data-on={working || (!!summary && !action)} role="status">{summary || "No action"}</span>
      </div>
      {approvals.map((approval) => <ApprovalCard key={approval.id} approval={approval} decide={decide} />)}
      {connection === "lost" && health.state !== "unreachable" && (
        <p className="strip" role="status">The live view was disconnected. Reconnecting…</p>
      )}
      {connection === "refused" && <p className="strip" role="alert">This conversation belongs to another session. Start a new one.</p>}
      {state.error && <p className="strip" role="alert" data-error={state.status === "error"}>{state.error}</p>}
      <Plans plans={plans} />
      {docker && docker.state !== "connected" && (
        <section className="docker-card" data-state={docker.state} role={docker.state === "starting" ? "status" : "alert"}>
          <strong>{docker.state === "starting" ? "Starting the Docker browser" : docker.state === "disconnected" ? "The Docker browser disconnected" : "The Docker browser isn't working"}</strong>
          <p>{docker.message}</p>
        </section>
      )}
      {connecting && <ChromeCard chrome={chrome} />}
      {chrome.choice === "chrome" && !connecting && !open && (
        <p className="strip">Your Chrome is connected. VoiceMate works there in its own tabs, signed in as you.</p>
      )}
      <SetupBanner health={health} recheck={recheck} compact={open || connecting} />
      <div className="viewport" data-live={open} hidden={connecting}>
        <Preview feed={feed} title={state.title} />
        <div className="empty">
          <Icon name="globe" size={36} />
          <h2>No page open</h2>
          <p>{docker?.state === "connected" ? "The Docker browser is connected. Ask VoiceMate to open a page." : "Pages VoiceMate works on will show here."}</p>
        </div>
      </div>
    </section>
  );
}
