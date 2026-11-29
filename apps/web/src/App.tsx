import { useEffect, useReducer, useState } from "react";
import { BrowserPanel } from "./components/BrowserPanel";
import { ChatPanel } from "./components/ChatPanel";
import { SplitPane } from "./components/SplitPane";
import { forgetChat } from "./chat";
import { active, parseState, reducer } from "./conversations";
import { needsKey, useHealth, wrongSettings } from "./health";
import { VOICE_STATUSES, type VoiceStatus } from "./status";
import { read, write } from "./storage";
import type { BrowserState } from "./live";
import { useBrowser } from "./useBrowser";
import { useChat } from "./useChat";
import { useChrome } from "./useChrome";

// Development only (pnpm dev, ?preview): pick any voice or browser state to review its look.
const PREVIEW = import.meta.env.DEV && new URLSearchParams(location.search).has("preview");

const SAMPLE: BrowserState = {
  status: "loading", url: "https://example.com/", title: "Example Domain", tabs: 1, error: null,
  action: { step: 1, name: "read_page", summary: "Read the page", state: "running" },
};

export function App() {
  const [state, dispatch] = useReducer(reducer, null, () => parseState(read("conversations")));
  const chat = useChat(dispatch);
  const [previewStatus, setPreviewStatus] = useState<VoiceStatus | null>(null);
  const status = previewStatus ?? chat.status;
  const current = active(state);
  const chrome = useChrome();
  const browser = useBrowser(current, chrome.ready ? chrome.choice : null);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const [showing, setShowing] = useState<"chat" | "browser">("chat");
  const { health, recheck } = useHealth();

  useEffect(() => write("conversations", JSON.stringify(state)), [state]);

  const clear = () => {
    const old = current;
    if (chat.live?.conversationId === old.id) chat.stop();
    void chat.stopping.current.then(() => forgetChat(old));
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
            {panel === "browser" && browser.approvals.length > 0 ? <span className="attention">Approval needed</span>
              : panel === "browser" && (needsKey(health) || wrongSettings(health).length > 0 || health.state === "unreachable") && (
              <span className="attention">Setup needed</span>
            )}
          </button>
        ))}
      </div>
      <SplitPane showing={showing}
        left={<ChatPanel state={state} dispatch={dispatch} status={status}
          live={chat.live} onSend={(text) => void chat.send(current, text, chrome.choice)} onCancel={chat.stop} onClear={clear} noKey={needsKey(health)}
          onStopSpeaking={() => PREVIEW && setPreviewStatus("Interrupted")} theme={theme} onToggleTheme={toggleTheme} />}
        right={<BrowserPanel browser={PREVIEW && previewStatus === "Browser working" ? { ...browser, state: SAMPLE } : browser}
          plans={chat.planSet?.conversationId === current.id ? chat.planSet.plans : []} health={health} recheck={recheck} chrome={chrome} />}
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
