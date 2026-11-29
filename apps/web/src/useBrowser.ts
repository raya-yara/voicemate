import { useCallback, useEffect, useState } from "react";
import { decideApproval } from "./chat";
import { clientKey, type Browser } from "./chrome";
import type { Conversation } from "./conversations";
import { CLOSED, openLive, type Approval, type BrowserState, type Connection } from "./live";

/** Where frames go. They bypass React, so a busy page never re-renders the chat. */
export class FrameFeed {
  #latest: ArrayBuffer | null = null;
  #show: ((jpeg: ArrayBuffer | null) => void) | null = null;

  push(jpeg: ArrayBuffer | null): void {
    this.#latest = jpeg;
    this.#show?.(jpeg);
  }

  /** One viewer at a time, which is given the latest frame at once. */
  subscribe(show: (jpeg: ArrayBuffer | null) => void): () => void {
    this.#show = show;
    show(this.#latest);
    return () => {
      if (this.#show === show) this.#show = null;
    };
  }
}

export interface LiveBrowser {
  state: BrowserState;
  connection: Connection;
  approvals: Approval[];
  feed: FrameFeed;
  decide: (id: string, approve: boolean) => Promise<string | null>;
}

const socketUrl = () => `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/live`;

/** `which` null: the chosen browser isn't available, so there is nothing to show. */
export function useBrowser({ id, key }: Conversation, which: Browser | null): LiveBrowser {
  const [state, setState] = useState<BrowserState>(CLOSED);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [feed] = useState(() => new FrameFeed());

  useEffect(() => {
    if (!which) return;
    const close = openLive(socketUrl(), { conversationId: id, key, browser: which, client: clientKey() }, {
      message: (m) => {
        if (m.type === "ready") setApprovals([]); // the server sends what is still open
        else if (m.type === "state") {
          setState(m.state);
          if (m.state.status === "closed") feed.push(null);
        } else if (m.type === "approval") setApprovals((list) => [...list.filter((a) => a.id !== m.approval.id), m.approval]);
        else setApprovals((list) => list.filter((a) => a.id !== m.id));
      },
      frame: (jpeg) => feed.push(jpeg),
      connection: (c) => {
        setConnection(c);
        if (c !== "open") setApprovals([]); // the server has rejected them
      },
    });
    return () => {
      close();
      feed.push(null);
      setState(CLOSED);
      setApprovals([]);
    };
  }, [id, key, which, feed]);

  const decide = useCallback(
    (approvalId: string, approve: boolean) => decideApproval({ id, key }, approvalId, approve),
    [id, key],
  );
  return { state, connection, approvals, feed, decide };
}
