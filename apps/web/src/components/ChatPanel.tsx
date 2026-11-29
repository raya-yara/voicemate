import { useEffect, useRef, useState, type Dispatch, type KeyboardEvent } from "react";
import { active, titleOf, type ConversationAction, type ConversationState } from "../conversations";
import type { VoiceStatus } from "../status";
import { Icon } from "./Icon";
import { StatusBadge, Waveform } from "./Voice";

interface Props {
  state: ConversationState;
  dispatch: Dispatch<ConversationAction>;
  status: VoiceStatus;
  onStop: () => void;
  theme: "light" | "dark";
  onToggleTheme: () => void;
}

const NOT_CONNECTED = "Saved here, but not sent: replies from Adral AI arrive in a later phase.";

export function ChatPanel({ state, dispatch, status, onStop, theme, onToggleTheme }: Props) {
  const conversation = active(state);
  const [drawer, setDrawer] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [draft, setDraft] = useState("");
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [conversation.id, conversation.messages.length]);

  // A pending "Clear?" must never apply to a different conversation.
  useEffect(() => setConfirming(false), [conversation.id]);

  useEffect(() => {
    const box = input.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
  }, [draft]);

  const closeDrawer = () => {
    setDrawer(false);
    menuButton.current?.focus();
  };
  const startNew = () => {
    dispatch({ type: "new" });
    setDrawer(false);
    input.current?.focus();
  };
  const send = () => {
    const text = draft.trim();
    if (!text) return;
    dispatch({ type: "add", messages: [{ role: "user", text }, { role: "notice", text: NOT_CONNECTED }] });
    setDraft("");
  };
  const onInputKey = (event: KeyboardEvent) => {
    // isComposing: Enter that confirms an IME candidate is not a send.
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    send();
  };

  return (
    <section className="panel chat" aria-label="Conversation">
      <header className="bar">
        <button ref={menuButton} className="icon" onClick={() => setDrawer(true)} aria-label="Conversation history"
          title="Conversation history" aria-expanded={drawer}>
          <Icon name="menu" />
        </button>
        <h1>Adral VoiceMate</h1>
        <span className="spacer" />
        {confirming ? (
          <span className="confirm" role="group" aria-label="Clear this conversation?">
            <span>Clear?</span>
            <button className="text danger" autoFocus onClick={() => { dispatch({ type: "clear" }); setConfirming(false); }}>Clear</button>
            <button className="text" onClick={() => setConfirming(false)}>Cancel</button>
          </span>
        ) : (
          <>
            <button className="icon" onClick={startNew} aria-label="New conversation" title="New conversation"><Icon name="plus" /></button>
            <button className="icon" onClick={() => setConfirming(true)} disabled={conversation.messages.length === 0}
              aria-label="Clear conversation" title="Clear conversation"><Icon name="trash" /></button>
          </>
        )}
        <button className="icon" onClick={onToggleTheme} title={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}
          aria-label={`Switch to ${theme === "dark" ? "light" : "dark"} theme`}>
          <Icon name={theme === "dark" ? "sun" : "moon"} />
        </button>
      </header>

      <div className="messages" role="log" aria-label="Messages" tabIndex={0}>
        {conversation.messages.length === 0 ? (
          <div className="empty">
            <h2>What should we do?</h2>
            <p>Type a request below. Voice and browsing are added in later phases.</p>
          </div>
        ) : (
          <ol>
            {conversation.messages.map((message) => (
              <li key={message.id} data-role={message.role}>
                <span className="sr-only">{{ user: "You: ", assistant: "VoiceMate: ", notice: "Notice: " }[message.role]}</span>
                {message.text}
              </li>
            ))}
          </ol>
        )}
        <div ref={end} />
      </div>

      <footer className="composer">
        <div className="voice">
          <StatusBadge status={status} />
          <Waveform status={status} />
          <button className="text stop" onClick={onStop} disabled={status !== "Speaking"}>
            <Icon name="stop" size={15} /> Stop speaking
          </button>
        </div>
        <div className="entry">
          <textarea ref={input} rows={1} value={draft} placeholder="Message VoiceMate" aria-label="Message VoiceMate"
            onChange={(event) => setDraft(event.target.value)} onKeyDown={onInputKey} />
          <button className="icon mic" disabled aria-label="Microphone (not available yet)" title="Voice input arrives in a later phase">
            <Icon name="mic" />
          </button>
          <button className="icon send" onClick={send} disabled={!draft.trim()} aria-label="Send" title="Send"><Icon name="send" /></button>
        </div>
      </footer>

      {drawer && (
        <>
          <div className="scrim" onClick={closeDrawer} />
          <nav className="drawer" aria-label="Conversation history" onKeyDown={(event) => event.key === "Escape" && closeDrawer()}>
            <div className="bar">
              <h2>History</h2>
              <span className="spacer" />
              <button className="icon" autoFocus onClick={closeDrawer} aria-label="Close history" title="Close"><Icon name="close" /></button>
            </div>
            <button className="text new" onClick={startNew}><Icon name="plus" size={16} /> New conversation</button>
            <ul>
              {[...state.conversations].sort((a, b) => b.updatedAt - a.updatedAt).map((item) => (
                <li key={item.id}>
                  <button aria-current={item.id === conversation.id}
                    onClick={() => { dispatch({ type: "open", id: item.id }); closeDrawer(); }}>
                    <span>{titleOf(item)}</span>
                    <time dateTime={new Date(item.updatedAt).toISOString()}>
                      {new Date(item.updatedAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}
                    </time>
                  </button>
                </li>
              ))}
            </ul>
          </nav>
        </>
      )}
    </section>
  );
}
