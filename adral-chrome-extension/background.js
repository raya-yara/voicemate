// The service worker is where the agent lives: tasks run here, so they keep going with the side
// panel closed, and schedules and the local tools bridge work with no panel at all. The panel is a
// view that talks to this over a port.
//
// Everything the user needs to see about background work is visible without the panel: each task
// works in its own "Adral" tab group with an outline on the tab, the toolbar badge counts running
// tasks, and a notification says when one finishes or needs an answer.

import { loadSettings } from "./lib/auth.js";
import { Bridge } from "./lib/bridge.js";
import { ScheduleManager } from "./lib/schedule.js";
import { TaskManager } from "./lib/tasks.js";
import { Link } from "./voicemate/link.js";
import { Work } from "./voicemate/work.js";

const panels = new Map(); // port -> { taskId, windowId }
let pendingOpen = null;   // a task a notification asked to show, for the next panel that opens

function broadcast(message) {
  for (const port of panels.keys()) {
    try {
      port.postMessage(message);
    } catch {
      panels.delete(port);
    }
  }
}

function updateBadge(summaries) {
  const running = summaries.filter((s) => s.status === "running" || s.status === "queued").length;
  const waiting = summaries.some((s) => s.status === "needs_input" && !s.seen);
  chrome.action.setBadgeBackgroundColor({ color: "#171717" }).catch(() => {});
  chrome.action.setBadgeText({ text: running ? String(running) : waiting ? "!" : "" }).catch(() => {});
}

function notify(task) {
  const watched = [...panels.values()].some((panel) => panel.taskId === task.id);
  if (watched) return;
  const last = task.items.findLast((item) => item.kind === "text" || item.kind === "alert");
  const titles = {
    done: "VoiceMate finished a task",
    needs_input: "VoiceMate needs your input",
    error: "VoiceMate couldn't finish a task",
  };
  chrome.notifications.create(`task:${task.id}`, {
    type: "basic",
    iconUrl: "icons/icon-128.png",
    title: titles[task.status] ?? "VoiceMate",
    message: `${task.title}${last?.text ? ` — ${last.text.replace(/\s+/g, " ").slice(0, 140)}` : ""}`,
    priority: task.status === "needs_input" ? 1 : 0,
  }).catch(() => {});
}

const tasks = new TaskManager({
  broadcast,
  notify,
  onChange: (summaries) => {
    updateBadge(summaries);
    broadcast({ type: "tasks", tasks: summaries });
  },
});
const schedules = new ScheduleManager({ tasks, broadcast });
const bridge = new Bridge({ broadcast });

// ---- the panel ----

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "panel") return;
  const panel = { taskId: null, windowId: null };
  panels.set(port, panel);
  port.onDisconnect.addListener(() => panels.delete(port));
  port.onMessage.addListener(async (message) => {
    const reply = (result, error) => {
      try {
        port.postMessage({ rid: message.rid, result, error });
      } catch {}
    };
    try {
      switch (message.type) {
        case "init": {
          panel.windowId = message.windowId ?? null;
          await tasks.ready;
          const open = pendingOpen;
          pendingOpen = null;
          reply({ tasks: tasks.list(), schedules: await schedules.list(), bridge: bridge.status, open });
          break;
        }
        case "open": {
          const task = message.taskId ? await tasks.get(message.taskId) : null;
          panel.taskId = task?.id ?? null;
          if (task) tasks.markSeen(task.id);
          reply(task ? tasks.view(task) : null);
          break;
        }
        case "send": {
          const taskId = await tasks.send({ taskId: message.taskId, text: message.text, windowId: message.windowId });
          panel.taskId = taskId;
          reply({ taskId });
          break;
        }
        case "stop":
          tasks.stop(message.taskId);
          reply(true);
          break;
        case "delete":
          await tasks.delete(message.taskId);
          reply(true);
          break;
        case "schedule:save":
          reply(await schedules.save(message.schedule));
          break;
        case "schedule:delete":
          await schedules.remove(message.id);
          reply(true);
          break;
        case "schedule:run":
          reply({ taskId: await schedules.run(message.id) });
          break;
        default:
          reply(null, `Unknown request "${message.type}".`);
      }
    } catch (error) {
      reply(null, error.message ?? String(error));
    }
  });
});

// ---- background events ----

chrome.alarms.onAlarm.addListener((alarm) => {
  schedules.onAlarm(alarm).catch((error) => console.error("schedule run failed", error));
});

chrome.notifications.onClicked.addListener(async (id) => {
  if (!id.startsWith("task:")) return;
  chrome.notifications.clear(id);
  pendingOpen = id.slice(5);
  broadcast({ type: "show", taskId: pendingOpen });
  const window = await chrome.windows.getLastFocused({ windowTypes: ["normal"] }).catch(() => null);
  if (window) {
    await chrome.windows.update(window.id, { focused: true }).catch(() => {});
    await chrome.sidePanel.open({ windowId: window.id }).catch(() => {});
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.bridgeEnabled) bridge.setEnabled(changes.bridgeEnabled.newValue === true);
});

function startUp() {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
  schedules.sync().catch((error) => console.error("schedule sync failed", error));
}
chrome.runtime.onInstalled.addListener(startUp);
chrome.runtime.onStartup.addListener(startUp);

// ---- VoiceMate on this computer (voicemate/) ----

const work = new Work();
const link = new Link(work);
work.link = link;

// Only this extension's own pages may ask. Content scripts run in web pages, and may not.
chrome.runtime.onMessage.addListener((message, sender, reply) => {
  if (!String(message?.type).startsWith("voicemate:") || message.type === "voicemate:state") return;
  if (sender.id !== chrome.runtime.id || sender.url !== chrome.runtime.getURL("voicemate/options.html")) return;
  const requests = {
    "voicemate:details": () => link.details(),
    "voicemate:pair": () => link.pair(message.code, message.port),
    "voicemate:pause": () => link.setPaused(message.paused === true),
    "voicemate:unpair": () => link.unpair(),
  };
  Promise.resolve(requests[message.type]?.()).then((result) => reply(result ?? {}), (error) => reply({ error: error.message }));
  return true;
});

link.start();

// Every service-worker start: reconnect the bridge if the user left it on.
loadSettings().then((settings) => bridge.setEnabled(settings.bridgeEnabled));
