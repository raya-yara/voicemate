import { useEffect, useReducer, useState } from "react";
import { BrowserPanel, type BrowserView } from "./components/BrowserPanel";
import { ChatPanel } from "./components/ChatPanel";
import { SplitPane } from "./components/SplitPane";
import { forgetChat } from "./chat";
import { active, parseState, reducer } from "./conversations";
import { useHealth } from "./health";
import { VOICE_STATUSES, type VoiceStatus } from "./status";
import { read, write } from "./storage";
import { useChat } from "./useChat";

// Development only (pnpm dev, ?preview): pick any voice or browser state to review its look.
const PREVIEW = import.meta.env.DEV && new URLSearchParams(location.search).has("preview");

const SAMPLE: BrowserView = {
  url: "https://example.com/", title: "Example Domain", loading: true,
  action: "Reading the page", canGoBack: true, canGoForward: false,
};

export function App() {
  const [state, dispatch] = useReducer(reducer, null, () => parseState(read("conversations")));
  const chat = useChat(dispatch);
  const [previewStatus, setPreviewStatus] = useState<VoiceStatus | null>(null);
  const status = previewStatus ?? chat.status;
  const current = active(state);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const [showing, setShowing] = useState<"chat" | "browser">("chat");
  const { health, recheck } = useHealth();

  useEffect(() => write("conversations", JSON.stringify(state)), [state]);

  const clear = () => {
    const { id } = current;
    if (chat.live?.conversationId === id) chat.stop();
    void chat.stopping.current.then(() => forgetChat(id));
    dispatch({ type: "clear" });
  };

  const toggleTheme = () => {
    const next = theme === "dark" ? "light" : "dark";
    document.documentElement.dataset.theme = next;
    write("theme", next);
    setTheme(next);
  };

  return (
    <main className="app">
      <div className="switcher" role="group" aria-label="Panel">
        {(["chat", "browser"] as const).map((panel) => (
          <button key={panel} aria-pressed={showing === panel} onClick={() => setShowing(panel)}>
            {panel === "chat" ? "Chat" : "Browser"}
            {panel === "browser" && (health.state === "incomplete" || health.state === "unreachable") && (
              <span className="attention">Setup needed</span>
            )}
          </button>
        ))}
      </div>
      <SplitPane showing={showing}
        left={<ChatPanel state={state} dispatch={dispatch} status={status}
          live={chat.live} onSend={(text) => void chat.send(current, text)} onCancel={chat.stop} onClear={clear}
          onStopSpeaking={() => PREVIEW && setPreviewStatus("Interrupted")} theme={theme} onToggleTheme={toggleTheme} />}
        right={<BrowserPanel view={PREVIEW && status === "Browser working" ? SAMPLE : null}
          plans={chat.planSet?.conversationId === current.id ? chat.planSet.plans : []} health={health} recheck={recheck} />}
      />
      {PREVIEW && (
        <label className="preview">
          Preview state{" "}
          <select value={status} onChange={(event) => setPreviewStatus(event.target.value as VoiceStatus)}>
            {VOICE_STATUSES.map((name) => <option key={name}>{name}</option>)}
          </select>
        </label>
      )}
    </main>
  );
}
