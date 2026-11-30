import { useEffect, useLayoutEffect, useRef, useState, type Dispatch, type KeyboardEvent } from "react";
import { active, titleOf, type ConversationAction, type ConversationState } from "../conversations";
import { NO_KEY } from "../health";
import type { Approval } from "../live";
import type { VoiceStatus } from "../status";
import type { Live } from "../useChat";
import type { Voice } from "../useVoice";
import { Icon } from "./Icon";
import { StatusBadge, Waveform } from "./Voice";
import { VoiceMode } from "./VoiceMode";

interface Props {
  state: ConversationState;
  dispatch: Dispatch<ConversationAction>;
  status: VoiceStatus;
  live: Live | null;
  onSend: (text: string) => void;
  onCancel: () => void;
  onClear: () => void;
  onStopSpeaking: () => void;
  /** AI can't be used until a key is added. */
  noKey: boolean;
  theme: "light" | "dark";
  onToggleTheme: () => void;
  voice: Voice;
  /** The oldest approval waiting in this conversation, for voice mode. */
  approval: Approval | null;
  onDecide: (approvalId: string, approve: boolean) => Promise<string | null>;
}

const MAX_TEXT = 8000;

export function ChatPanel({
  state, dispatch, status, live, onSend, onCancel, onClear, onStopSpeaking, noKey, theme, onToggleTheme, voice, approval, onDecide,
}: Props) {
  const conversation = active(state);
  const [drawer, setDrawer] = useState(false);
  // Held by id, so a pending "Clear?" can never apply to a different conversation.
  const [confirmingId, setConfirmingId] = useState<string | null>(null);
  const confirming = confirmingId === conversation.id;
  const setConfirming = (on: boolean) => setConfirmingId(on ? conversation.id : null);
  const [draft, setDraft] = useState("");
  const list = useRef<HTMLDivElement>(null);
  const following = useRef(true);
  const input = useRef<HTMLTextAreaElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);

  const here = live?.conversationId === conversation.id ? live : null;

  // Opening a conversation or sending a message goes to the end. While a reply streams, follow it
  // unless the reader has scrolled up.
  useLayoutEffect(() => {
    following.current = true;
  }, [conversation.id]);
  useLayoutEffect(() => {
    const box = list.current;
    if (box && following.current) box.scrollTop = box.scrollHeight;
  }, [conversation.id, conversation.messages.length, here?.text]);

  useEffect(() => {
    const box = input.current;
    if (!box) return;
    box.style.height = "auto";
    box.style.height = `${Math.min(box.scrollHeight, 140)}px`;
  }, [draft]);

  const tooLong = draft.trim().length > MAX_TEXT;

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
    if (!text || live || text.length > MAX_TEXT) return;
    following.current = true;
    onSend(text);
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
            <button className="text danger" autoFocus onClick={() => { onClear(); setConfirming(false); }}>Clear</button>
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

      <div ref={list} className="messages" role="log" aria-label="Messages" aria-busy={!!here} tabIndex={0}
        onScroll={({ currentTarget: box }) => {
          following.current = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
        }}>
        {conversation.messages.length === 0 ? (
          <div className="empty">
            <h2>What should we do?</h2>
            <p>{noKey ? NO_KEY : "Type a question, or ask VoiceMate to do something in the browser."}</p>
          </div>
        ) : (
          <ol>
            {conversation.messages.map((message) => (
              <li key={message.id} data-role={message.role}>
                <span className="sr-only">{{ user: "You: ", assistant: "VoiceMate: ", notice: "Notice: " }[message.role]}</span>
                {message.text}
              </li>
            ))}
            {here && (
              <li data-role="assistant" data-live="true" aria-live="off">
                <span className="sr-only">VoiceMate: </span>
                {here.text || <span className="waiting" role="img" aria-label="Waiting for a reply"><i /><i /><i /></span>}
              </li>
            )}
          </ol>
        )}
      </div>

      <footer className="composer">
        <div className="voice">
          <StatusBadge status={status} />
          <Waveform status={status} />
          <button className="text stop" onClick={onStopSpeaking} disabled={status !== "Speaking"}>
            <Icon name="stop" size={15} /> Stop speaking
          </button>
        </div>
        {tooLong && (
          <p className="toolong" role="alert">Too long to send. The limit is {MAX_TEXT.toLocaleString()} characters.</p>
        )}
        {voice.failure && (
          <p className="toolong voice-failure" role="alert">
            {voice.failure}
            <button className="text" onClick={voice.dismiss}>Dismiss</button>
          </p>
        )}
        <div className="entry">
          <textarea ref={input} rows={1} value={draft} placeholder="Message VoiceMate" aria-label="Message VoiceMate"
            onChange={(event) => setDraft(event.target.value)} onKeyDown={onInputKey} />
          <button className="icon mic" onClick={voice.open} disabled={!voice.ready || !!live}
            aria-label={voice.ready ? "Talk to VoiceMate" : "Voice isn't set up on this server"}
            title={!voice.ready ? "Voice isn't set up on this server" : live ? "Wait for the reply to finish" : "Talk to VoiceMate"}>
            <Icon name="mic" />
          </button>
          {live ? (
            <button className="icon send" onClick={onCancel} aria-label="Stop reply" title="Stop reply"><Icon name="stop" /></button>
          ) : (
            <button className="icon send" onClick={send} disabled={!draft.trim() || tooLong} aria-label="Send" title="Send"><Icon name="send" /></button>
          )}
        </div>
      </footer>

      {voice.phase !== "off" && <VoiceMode voice={voice} status={status} approval={approval} onDecide={onDecide} />}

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
