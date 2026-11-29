import { useState } from "react";
import type { Plan } from "../chat";
import type { Health } from "../health";
import { Icon } from "./Icon";

/** What the browser is doing. Nothing produces this until the automation phase. */
export interface BrowserView {
  url: string;
  title: string;
  loading: boolean;
  action: string | null;
  canGoBack: boolean;
  canGoForward: boolean;
}

function SetupBanner({ health, recheck }: { health: Health; recheck: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  if (health.state === "ready" || health.state === "checking") return null;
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
            <strong>Finish setting up the server</strong>
            <ul>
              {health.missing.map((key) => <li key={key}><code>{key}</code> is missing</li>)}
              {health.invalid.map((key) => <li key={key}><code>{key}</code> is not valid</li>)}
            </ul>
            <p>Set these in <code>.env</code>, then restart the server.</p>
          </>
        )}
      </div>
      <button className="text" onClick={check} disabled={busy}>{busy ? "Checking…" : "Check again"}</button>
    </div>
  );
}

function Plans({ plans }: { plans: Plan[] }) {
  if (plans.length === 0) return null;
  return (
    <ul className="plans" aria-label="Planned actions">
      {plans.map((plan) => (
        <li key={plan.id} data-state={plan.state}>
          <strong>{plan.state === "planned" ? "Planned, not run" : "Blocked"}</strong>
          <code>{plan.name}</code>
          <span>{plan.state === "planned" ? plan.summary : plan.reason}</span>
        </li>
      ))}
    </ul>
  );
}

interface Props {
  view: BrowserView | null;
  plans: Plan[];
  health: Health;
  recheck: () => Promise<void>;
}

export function BrowserPanel({ view, plans, health, recheck }: Props) {
  const planned = plans.filter((plan) => plan.state === "planned").length;
  const blocked = plans.length - planned;
  const summary = [planned && `${planned} planned`, blocked && `${blocked} blocked`].filter(Boolean).join(", ");
  // No session can be controlled yet, so the controls show their state but stay disabled.
  const loading = view?.loading ?? false;
  return (
    <section className="panel browser" aria-label="Browser">
      <header className="bar">
        <button className="icon" disabled={!view?.canGoBack} aria-label="Back" title="Back"><Icon name="back" /></button>
        <button className="icon" disabled={!view?.canGoForward} aria-label="Forward" title="Forward"><Icon name="forward" /></button>
        <button className="icon" disabled={!view} aria-label="Refresh" title="Refresh"><Icon name="refresh" /></button>
        <input className="url" type="text" inputMode="url" readOnly disabled={!view} value={view?.url ?? ""}
          placeholder="No page open" aria-label="Page address" />
      </header>
      <div className="progress" data-loading={loading} role="progressbar" aria-label="Page loading" aria-hidden={!loading} />
      <div className="pageinfo">
        <span className="title">{view?.title || "No page"}</span>
        <span className="spacer" />
        <span className="indicator" data-on={loading}>{loading ? "Loading" : "Not loading"}</span>
        <span className="indicator" data-on={!!view?.action || plans.length > 0} role="status">{view?.action || summary || "No action"}</span>
      </div>
      <Plans plans={plans} />
      <SetupBanner health={health} recheck={recheck} />
      <div className="viewport">
        <div className="empty">
          <Icon name="globe" size={36} />
          <h2>No page open</h2>
          <p>Pages VoiceMate works on will show here.</p>
        </div>
      </div>
    </section>
  );
}
