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
import { useVoice } from "./useVoice";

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
  const current = active(state);
  const chrome = useChrome();
  const browser = useBrowser(current, chrome.ready ? chrome.choice : null);
  const [theme, setTheme] = useState<"light" | "dark">(() =>
    document.documentElement.dataset.theme === "dark" ? "dark" : "light");
  const [showing, setShowing] = useState<"chat" | "browser">("chat");
  const { health, recheck } = useHealth();
  const voice = useVoice({ conversation: current, dispatch, browser: chrome.choice, health, preview: PREVIEW });
  const talking = voice.phase === "on";
  const status = previewStatus ?? (talking ? voice.status : chat.status);
  // One reply at a time, typed or spoken.
  const live = chat.live ?? voice.view.live;

  // The plan list shows the turn that changed last, typed or spoken. Worked out while rendering, as
  // React suggests for state that follows other values.
  const [planSource, setPlanSource] = useState({ source: "chat" as "chat" | "voice", chat: chat.planSet, voice: voice.view.plans });
  if (planSource.chat !== chat.planSet || planSource.voice !== voice.view.plans) {
    const source = planSource.chat !== chat.planSet ? "chat" : voice.view.plans.length ? "voice" : planSource.source;
    setPlanSource({ source, chat: chat.planSet, voice: voice.view.plans });
  }
  const plans = planSource.source === "voice" ? voice.view.plans
    : chat.planSet?.conversationId === current.id ? chat.planSet.plans : [];

  useEffect(() => write("conversations", JSON.stringify(state)), [state]);

  const clear = () => {
    const old = current;
    voice.close();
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
          live={live} onSend={(text) => void chat.send(current, text, chrome.choice)} onCancel={chat.stop} onClear={clear} noKey={needsKey(health)}
          onStopSpeaking={() => (talking && !PREVIEW ? voice.interrupt() : PREVIEW && setPreviewStatus("Interrupted"))}
          theme={theme} onToggleTheme={toggleTheme}
          voice={voice} approval={browser.approvals[0] ?? null} onDecide={browser.decide} />}
        right={<BrowserPanel browser={PREVIEW && previewStatus === "Browser working" ? { ...browser, state: SAMPLE } : browser}
          plans={plans} health={health} recheck={recheck} chrome={chrome} />}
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
