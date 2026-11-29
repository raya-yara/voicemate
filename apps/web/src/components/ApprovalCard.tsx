import { useEffect, useState } from "react";
import type { Approval } from "../live";
import { Icon } from "./Icon";

/** Long enough that a click or key press meant for something else can't land on Approve. */
const ARM_MS = 700;

export function ApprovalCard({ approval, decide }: { approval: Approval; decide: (id: string, approve: boolean) => Promise<string | null> }) {
  const [now, setNow] = useState(Date.now);
  const [armed, setArmed] = useState(false);
  const [sending, setSending] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  useEffect(() => {
    const arm = setTimeout(() => setArmed(true), ARM_MS);
    const tick = setInterval(() => setNow(Date.now()), 500);
    return () => {
      clearTimeout(arm);
      clearInterval(tick);
    };
  }, []);

  const left = Math.max(0, Math.ceil((approval.expiresAt - now) / 1000));
  const answer = async (approve: boolean) => {
    setSending(true);
    const failure = await decide(approval.id, approve);
    if (failure) {
      setProblem(failure);
      setSending(false);
    }
  };

  return (
    <section className="approval" role="alert" aria-label="Approval needed">
      <div className="approval-head"><Icon name="alert" /> <strong>VoiceMate needs your approval</strong></div>
      <p className="approval-title">{approval.title}</p>
      <dl>
        <dt>Website</dt><dd>{approval.site}</dd>
        {approval.details.map((d) => <div key={d.label} className="pair"><dt>{d.label}</dt><dd>{d.value}</dd></div>)}
        <dt>Why</dt><dd>{approval.reason}</dd>
      </dl>
      {problem && <p className="toolong">{problem}</p>}
      <div className="approval-buttons">
        <button className="text approve" disabled={!armed || sending || left === 0} onClick={() => void answer(true)}>Approve</button>
        <button className="text reject" disabled={sending || left === 0} onClick={() => void answer(false)}>Reject</button>
        <span className="spacer" />
        <span className="indicator">{left > 0 ? `Rejected in ${left}s` : "Expired"}</span>
      </div>
    </section>
  );
}
