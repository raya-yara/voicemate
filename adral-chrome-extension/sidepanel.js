// The side panel: a view onto tasks that run in the background service worker. It signs the user
// in, sends messages, and renders each task's transcript as the worker streams items over a port.

import {
  fetchModels, loadSettings, normalizeBaseUrl, readSessionFromTabs, saveSettings,
} from "./lib/auth.js";
import { renderMarkdown } from "./lib/markdown.js";
import { describeSchedule } from "./lib/schedule.js";
import { isControllable } from "./lib/urls.js";

// ---- icons (16px, stroke = currentColor) ----
const svg = (body, filled = false) =>
  `<svg width="16" height="16" viewBox="0 0 16 16" fill="${filled ? "currentColor" : "none"}" ` +
  `stroke="${filled ? "none" : "currentColor"}" stroke-width="1.6" stroke-linecap="round" ` +
  `stroke-linejoin="round" aria-hidden="true">${body}</svg>`;
const ICONS = {
  plus: svg('<path d="M8 3v10M3 8h10"/>'),
  more: svg('<circle cx="3.5" cy="8" r="1.3"/><circle cx="8" cy="8" r="1.3"/><circle cx="12.5" cy="8" r="1.3"/>', true),
  list: svg('<path d="M5.5 4h8M5.5 8h8M5.5 12h8"/><circle cx="2.6" cy="4" r=".6"/><circle cx="2.6" cy="8" r=".6"/><circle cx="2.6" cy="12" r=".6"/>'),
  send: svg('<path d="M8 13V3.5M3.8 7.5 8 3.3l4.2 4.2"/>'),
  stop: svg('<rect x="4" y="4" width="8" height="8" rx="1.5"/>', true),
  check: svg('<path d="m3.5 8.5 3 3 6-7"/>'),
  x: svg('<path d="m4.5 4.5 7 7M11.5 4.5l-7 7"/>'),
  alert: svg('<path d="M8 4.5v4.2M8 11.3h.01"/><circle cx="8" cy="8" r="5.8"/>'),
  pause: svg('<path d="M6 4.5v7M10 4.5v7"/>'),
  clock: svg('<circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/>'),
  read_page: svg('<path d="M3.5 2.5h6l3 3v8h-9z"/><path d="M6 8.5h4.5M6 11h4.5"/>'),
  left_click: svg('<path d="m4 3 8.5 4.2-3.7 1.3L7.4 12.3z"/>'),
  type: svg('<path d="M3.5 4h9M8 4v9M6.5 13h3"/>'),
  key: svg('<rect x="1.8" y="4" width="12.4" height="8" rx="1.6"/><path d="M4.5 7h.01M7 7h.01M9.5 7h.01M12 7h.01M5 9.6h6"/>'),
  scroll: svg('<path d="M8 2.5v11M5.2 5.3 8 2.5l2.8 2.8M5.2 10.7 8 13.5l2.8-2.8"/>'),
  form_input: svg('<rect x="2.5" y="2.5" width="11" height="11" rx="2.2"/><path d="m5.3 8.2 1.9 1.9 3.6-4"/>'),
  navigate: svg('<circle cx="8" cy="8" r="5.8"/><path d="M2.2 8h11.6M8 2.2c1.7 1.7 2.4 3.6 2.4 5.8S9.7 12.1 8 13.8C6.3 12.1 5.6 10.2 5.6 8S6.3 3.9 8 2.2z"/>'),
  screenshot: svg('<path d="M2.5 5.5h2.2L6 3.8h4l1.3 1.7h2.2v7h-11z"/><circle cx="8" cy="8.8" r="2.1"/>'),
  tabs: svg('<rect x="2.5" y="4.5" width="9" height="8" rx="1.5"/><path d="M5 2.5h7a1.5 1.5 0 0 1 1.5 1.5v6"/>'),
  wait: svg('<circle cx="8" cy="8" r="5.8"/><path d="M8 4.8V8l2.2 1.4"/>'),
  find: svg('<circle cx="7" cy="7" r="4.3"/><path d="m10.2 10.2 3.3 3.3"/>'),
  read_console_messages: svg('<rect x="2" y="3" width="12" height="10" rx="1.8"/><path d="m4.8 6.5 1.8 1.5-1.8 1.5M8.3 10h3"/>'),
  read_network_requests: svg('<path d="M4.5 13V3M2.5 5l2-2 2 2M11.5 3v10M9.5 11l2 2 2-2"/>'),
};
// Engine tool (or computer action) -> icon, where the names differ.
const TOOL_ICONS = {
  get_page_text: "read_page", tabs_context_mcp: "tabs", tabs_create_mcp: "tabs", tabs_close_mcp: "tabs",
  zoom: "screenshot", scroll_to: "scroll", right_click: "left_click", double_click: "left_click",
  triple_click: "left_click", hover: "left_click", left_click_drag: "left_click",
};
const STATUS_TEXT = {
  running: "Running", queued: "Queued", done: "Done", needs_input: "Needs you",
  error: "Didn't finish", stopped: "Stopped", idle: "Ready",
};
const LIVE = new Set(["running", "queued"]);

const $ = (id) => document.getElementById(id);
const els = {
  home: $("home"), model: $("model"), tasksButton: $("tasks-button"), runningCount: $("running-count"),
  newChat: $("new-chat"), menuButton: $("menu-button"), menu: $("menu"), menuAccount: $("menu-account"),
  menuSettings: $("menu-settings"), menuPlan: $("menu-plan"), menuOpen: $("menu-open"),
  menuSignOut: $("menu-sign-out"), signIn: $("sign-in"), signInMessage: $("sign-in-message"),
  signInWaiting: $("sign-in-waiting"), taskBar: $("task-bar"), taskStatus: $("task-status"),
  taskTitle: $("task-title"), scroller: $("scroller"), empty: $("empty"), messages: $("messages"),
  form: $("form"), input: $("input"), send: $("send"), tabChip: $("tab-chip"), tabIcon: $("tab-icon"),
  tabLabel: $("tab-label"), tabTasks: $("tab-tasks"), tabSchedules: $("tab-schedules"),
  taskList: $("task-list"), schedulePane: $("schedule-pane"), newSchedule: $("new-schedule"),
  scheduleForm: $("schedule-form"), scheduleError: $("schedule-error"), scheduleCancel: $("schedule-cancel"),
  scheduleList: $("schedule-list"), devTools: $("dev-tools"), bridgeEnabled: $("bridge-enabled"),
  bridgeStatus: $("bridge-status"), installCommand: $("install-command"), mcpCommand: $("mcp-command"),
  serverForm: $("server-form"), serverUrl: $("server-url"), settingsDone: $("settings-done"),
};
els.tasksButton.insertAdjacentHTML("afterbegin", ICONS.list);
els.newChat.innerHTML = ICONS.plus;
els.menuButton.innerHTML = ICONS.more;

const state = {
  settings: null,
  windowId: null,
  taskId: null,       // the task on screen; null = a new chat
  status: null,
  title: "",
  tabTitle: null,
  nodes: [],          // transcript DOM nodes by item index
  items: [],
  tasks: [],
  schedules: [],
  bridge: { state: "off" },
  signInPoll: null,
};

const el = (tag, className, text) => {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
};
function ago(ms) {
  const minutes = Math.round((Date.now() - ms) / 60000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  if (minutes < 60 * 24) return `${Math.round(minutes / 60)} h ago`;
  return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const when = (ms) => new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" });

// ---- talking to the service worker ----

let port = null;
let nextRid = 0;
const waiting = new Map();

function connect() {
  port = chrome.runtime.connect({ name: "panel" });
  port.onMessage.addListener(onMessage);
  port.onDisconnect.addListener(() => {
    for (const { reject } of waiting.values()) reject(new Error("VoiceMate restarted. Try again."));
    waiting.clear();
    port = null;
    // The worker restarts on demand; reconnect and pick up where the panel was.
    setTimeout(async () => {
      if (!state.settings?.token) return;
      applyInit(await call("init", { windowId: state.windowId }));
      if (state.taskId) openTask(state.taskId);
    }, 300);
  });
}

function call(type, payload = {}) {
  if (!port) connect();
  return new Promise((resolve, reject) => {
    const rid = ++nextRid;
    waiting.set(rid, { resolve, reject });
    port.postMessage({ rid, type, ...payload });
  });
}

function onMessage(message) {
  if (message.rid) {
    const pending = waiting.get(message.rid);
    if (!pending) return;
    waiting.delete(message.rid);
    if (message.error) pending.reject(new Error(message.error));
    else pending.resolve(message.result);
    return;
  }
  switch (message.type) {
    case "item":
      if (message.taskId === state.taskId) upsertItem(message.index, message.item);
      break;
    case "status":
      if (message.taskId === state.taskId) {
        state.status = message.status;
        state.tabTitle = message.tabTitle;
        renderTaskBar();
        renderComposer();
      }
      break;
    case "tasks":
      state.tasks = message.tasks;
      renderTasks();
      break;
    case "schedules":
      state.schedules = message.schedules;
      renderSchedules();
      break;
    case "bridge":
      state.bridge = message.status;
      renderBridge();
      break;
    case "show":
      if (state.settings?.token) openTask(message.taskId);
      break;
  }
}

function applyInit(init) {
  state.tasks = init.tasks ?? [];
  state.schedules = init.schedules ?? [];
  state.bridge = init.bridge ?? { state: "off" };
  renderTasks();
  renderSchedules();
  renderBridge();
}

// ---- views ----

function setView(view) {
  document.body.dataset.view = view;
  toggleMenu(false);
  const host = new URL(state.settings?.baseUrl ?? "https://adral.ai").host;
  els.menuAccount.textContent = state.settings?.token ? `Signed in to ${host}` : `Not signed in (${host})`;
  if (view === "chat") refreshTab();
}

function showSignedOut(message) {
  stopSignInPoll();
  els.signInMessage.textContent = message ?? "";
  els.signInMessage.hidden = !message;
  els.signInWaiting.hidden = true;
  els.signIn.disabled = false;
  setView("signed-out");
}

// ---- sign-in ----

async function adoptToken(token) {
  state.settings.token = token;
  await saveSettings({ token });
}

/** Follow the site: if an Adral tab is open, its session (or lack of one) wins. */
async function syncWithSite() {
  const site = await readSessionFromTabs(state.settings.baseUrl);
  if (site.found && site.token !== state.settings.token) await adoptToken(site.token);
}

function stopSignInPoll() {
  clearInterval(state.signInPoll);
  state.signInPoll = null;
}

async function signIn() {
  els.signIn.disabled = true;
  await syncWithSite();
  if (state.settings.token) return enterApp();
  await chrome.tabs.create({ url: `${state.settings.baseUrl}/login`, active: true });
  els.signInWaiting.hidden = false;
  els.signInMessage.hidden = true;
  const started = Date.now();
  stopSignInPoll();
  state.signInPoll = setInterval(async () => {
    const site = await readSessionFromTabs(state.settings.baseUrl);
    if (site.token) {
      await adoptToken(site.token);
      enterApp();
    } else if (Date.now() - started > 10 * 60 * 1000) {
      showSignedOut("Still not signed in. Try again when you're ready.");
    }
  }, 1500);
}

async function signOut() {
  await adoptToken(null);
  newChat();
  showSignedOut();
}

async function loadModels() {
  try {
    const models = await fetchModels(state.settings);
    els.model.replaceChildren(...models.map((model) => new Option(model.name, model.id)));
    if (!models.some((model) => model.id === state.settings.model)) {
      state.settings.model = models[0]?.id ?? null;
      await saveSettings({ model: state.settings.model });
    }
    els.model.value = state.settings.model ?? "";
    els.model.hidden = models.length < 2;
    return true;
  } catch (error) {
    if (error.status === 401) {
      await adoptToken(null);
      showSignedOut("Your Adral session ended. Sign in again to keep going.");
      return false;
    }
    return true; // other failures surface on the first message
  }
}

async function enterApp(open) {
  stopSignInPoll();
  if (!(await loadModels())) return;
  if (open) await openTask(open);
  else newChat();
  els.input.focus();
}

// ---- tab chip ----

/** Where a new task would start: the same choice the worker makes (lib/session.js pickTab). */
async function activeTab() {
  const usable = (tab) => tab && !(tab.url ?? "").startsWith(chrome.runtime.getURL(""));
  const [here] = await chrome.tabs.query({ active: true, windowId: state.windowId }).catch(() => []);
  if (usable(here)) return here;
  const active = (await chrome.tabs.query({ active: true })).filter(usable);
  return active.toSorted((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0] ?? null;
}

async function refreshTab() {
  const chip = els.tabChip;
  const live = LIVE.has(state.status);
  chip.classList.toggle("active", live);
  if (live) {
    chip.classList.remove("blocked");
    els.tabIcon.hidden = true;
    els.tabLabel.textContent = state.tabTitle ? `Working in: ${state.tabTitle}` : "Working…";
    return;
  }
  const tab = await activeTab();
  if (!tab) {
    els.tabIcon.hidden = true;
    els.tabLabel.textContent = "No tab open";
    chip.classList.remove("blocked");
    return;
  }
  const blocked = !isControllable(tab.url ?? tab.pendingUrl);
  chip.classList.toggle("blocked", blocked);
  const icon = tab.favIconUrl ?? "";
  els.tabIcon.hidden = !/^(https?:|data:image\/)/.test(icon);
  if (!els.tabIcon.hidden) els.tabIcon.src = icon;
  els.tabLabel.textContent = blocked
    ? "Browser page: VoiceMate can open a website from here."
    : tab.title || tab.url || "Untitled";
  chip.title = tab.url ?? "";
}

chrome.tabs.onActivated.addListener(() => refreshTab());
chrome.tabs.onUpdated.addListener((_, change) => {
  if (change.title || change.url || change.favIconUrl || change.status === "complete") refreshTab();
});

// ---- transcript ----

const nearBottom = () => els.scroller.scrollHeight - els.scroller.scrollTop - els.scroller.clientHeight < 80;
const keepScrolled = (wasNear) => {
  if (wasNear) els.scroller.scrollTop = els.scroller.scrollHeight;
};

function openAdral(path = "/") {
  chrome.tabs.create({ url: `${state.settings.baseUrl}${path}`, active: true });
}

function buildItem(item) {
  switch (item.kind) {
    case "user":
      return el("div", "user", item.text);
    case "text": {
      const node = el("div", "md");
      node.innerHTML = renderMarkdown(item.text);
      return node;
    }
    case "tool": {
      const row = el("details", `tool ${item.status}`);
      const summary = el("summary");
      const status = el("span", "status");
      status.innerHTML = item.status === "running" ? '<span class="spinner small"></span>'
        : item.status === "error" ? ICONS.x : ICONS.check;
      summary.append(status);
      summary.insertAdjacentHTML("beforeend", ICONS[TOOL_ICONS[item.icon] ?? item.icon] ?? ICONS.left_click);
      summary.append(el("span", "label", item.label));
      row.append(summary);
      if (item.detail) row.append(el("pre", null, item.detail));
      if (item.image) {
        const img = el("img");
        img.src = item.image;
        img.alt = "Screenshot VoiceMate took";
        row.append(img);
      }
      return row;
    }
    case "alert": {
      const box = el("div", `alert${item.tone === "error" ? " error" : ""}`, item.text);
      const action = item.tone === "quota" ? { label: "Plan & credits", run: () => openAdral("/profile") }
        : item.tone === "auth" ? { label: "Sign in", run: () => signOut().then(signIn) } : null;
      if (action) {
        const button = el("button", null, action.label);
        button.type = "button";
        button.addEventListener("click", action.run);
        box.append(el("br"), button);
      }
      return box;
    }
    case "meta":
      return el("div", "meta", item.text);
    default:
      return el("div");
  }
}

let thinking = null;
function updateThinking() {
  const last = state.items.at(-1);
  const show = LIVE.has(state.status) && !(last?.kind === "tool" && last.status === "running");
  if (show && !thinking) {
    thinking = el("div", "thinking");
    thinking.innerHTML = "<i></i><i></i><i></i>";
  }
  if (show) els.messages.append(thinking); // keep it last
  else thinking?.remove();
}

function upsertItem(index, item, scroll = true) {
  if (index > state.nodes.length) {
    // Missed an update (the port reconnected): reload the whole task.
    if (state.taskId) openTask(state.taskId);
    return;
  }
  const wasNear = nearBottom();
  state.items[index] = item;
  const fresh = buildItem(item);
  const old = state.nodes[index];
  if (old) {
    if (old.open) fresh.open = true;
    old.replaceWith(fresh);
  } else {
    els.messages.append(fresh);
  }
  state.nodes[index] = fresh;
  els.empty.hidden = true;
  updateThinking();
  if (scroll) keepScrolled(wasNear);
}

function renderTranscript(items) {
  els.messages.replaceChildren();
  state.nodes = [];
  state.items = [];
  items.forEach((item, index) => upsertItem(index, item, false));
  els.empty.hidden = items.length > 0;
  updateThinking();
  keepScrolled(true);
}

function renderTaskBar() {
  els.taskBar.hidden = !state.taskId;
  els.taskStatus.textContent = STATUS_TEXT[state.status] ?? "";
  els.taskStatus.className = `pill ${state.status ?? ""}`;
  els.taskTitle.textContent = state.title;
}

function renderComposer() {
  const live = LIVE.has(state.status);
  els.send.innerHTML = live ? ICONS.stop : ICONS.send;
  els.send.setAttribute("aria-label", live ? "Stop" : "Send");
  els.send.title = live ? "Stop (Esc)" : "Send (Enter)";
  els.send.disabled = !live && !els.input.value.trim();
  els.input.placeholder = state.taskId ? "Reply to VoiceMate…" : "Ask VoiceMate to do something…";
  updateThinking();
  refreshTab();
}

async function openTask(taskId) {
  const task = await call("open", { taskId });
  if (!task) return newChat();
  state.taskId = task.id;
  state.status = task.status;
  state.title = task.title;
  state.tabTitle = task.tabTitle;
  setView("chat");
  renderTranscript(task.items);
  renderTaskBar();
  renderComposer();
}

function newChat() {
  state.taskId = null;
  state.status = null;
  state.title = "";
  state.tabTitle = null;
  if (port) call("open", { taskId: null }).catch(() => {});
  renderTranscript([]);
  renderTaskBar();
  renderComposer();
  if (state.settings?.token) setView("chat");
}

// ---- composer ----

function autosize() {
  els.input.style.height = "auto";
  els.input.style.height = `${Math.min(els.input.scrollHeight, 200)}px`;
  if (!LIVE.has(state.status)) els.send.disabled = !els.input.value.trim();
}

async function send(text) {
  const message = text.trim();
  if (!message || LIVE.has(state.status)) return;
  els.input.value = "";
  autosize();
  try {
    const { taskId } = await call("send", { taskId: state.taskId, text: message, windowId: state.windowId });
    await openTask(taskId);
  } catch (error) {
    els.input.value = message;
    autosize();
    els.messages.append(el("div", "alert error", error.message));
    els.empty.hidden = true;
  }
}

els.form.addEventListener("submit", (event) => {
  event.preventDefault();
  if (LIVE.has(state.status)) call("stop", { taskId: state.taskId });
  else send(els.input.value);
});
els.input.addEventListener("input", autosize);
els.input.addEventListener("keydown", (event) => {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    els.form.requestSubmit();
  }
});
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape") return;
  if (!els.menu.hidden) toggleMenu(false);
  else if (LIVE.has(state.status)) call("stop", { taskId: state.taskId });
});
for (const button of document.querySelectorAll(".suggestion")) {
  button.addEventListener("click", () => send(button.textContent));
}
els.newChat.addEventListener("click", () => {
  newChat();
  els.input.focus();
});
els.home.addEventListener("click", () => {
  if (state.settings?.token) newChat();
});
els.model.addEventListener("change", () => {
  state.settings.model = els.model.value;
  saveSettings({ model: state.settings.model });
});

// ---- tasks & schedules ----

function showList(which) {
  const tasks = which === "tasks";
  els.tabTasks.setAttribute("aria-selected", String(tasks));
  els.tabSchedules.setAttribute("aria-selected", String(!tasks));
  els.taskList.hidden = !tasks;
  els.schedulePane.hidden = tasks;
  setView("tasks");
}

function statusDot(status) {
  const dot = el("span", `dot ${status}`);
  dot.innerHTML = LIVE.has(status) ? '<span class="spinner small"></span>'
    : status === "needs_input" ? ICONS.alert : status === "error" ? ICONS.x
      : status === "stopped" ? ICONS.pause : ICONS.check;
  return dot;
}

function rowButton(label, run) {
  const button = el("button", null, label);
  button.type = "button";
  button.addEventListener("click", (event) => {
    event.stopPropagation();
    run();
  });
  return button;
}

function renderTasks() {
  const running = state.tasks.filter((task) => LIVE.has(task.status)).length;
  els.runningCount.hidden = !running;
  els.runningCount.textContent = String(running);

  const list = els.taskList;
  list.replaceChildren();
  if (state.tasks.length === 0) {
    list.append(el("p", "empty-list", "No tasks yet. Ask VoiceMate something, or schedule a task."));
    return;
  }
  for (const task of state.tasks) {
    const row = el("div", "row-item");
    row.tabIndex = 0;
    row.setAttribute("role", "button");
    const body = el("div", "body");
    body.append(el("div", "title", task.title));
    const parts = [
      STATUS_TEXT[task.status],
      task.source === "schedule" ? "Scheduled" : null,
      ago(task.updatedAt),
      task.steps ? `${task.steps} step${task.steps === 1 ? "" : "s"}` : null,
    ].filter(Boolean);
    body.append(el("div", "sub", parts.join(" · ")));
    if (task.preview) body.append(el("div", "sub", task.preview));
    const actions = el("div", "actions");
    actions.append(LIVE.has(task.status)
      ? rowButton("Stop", () => call("stop", { taskId: task.id }))
      : rowButton("Delete", () => {
        call("delete", { taskId: task.id });
        if (state.taskId === task.id) newChat();
      }));
    row.append(statusDot(task.status), body, actions);
    const open = () => openTask(task.id);
    row.addEventListener("click", open);
    row.addEventListener("keydown", (event) => {
      if (event.key === "Enter") open();
    });
    list.append(row);
  }
}

function renderSchedules() {
  const list = els.scheduleList;
  list.replaceChildren();
  if (state.schedules.length === 0) {
    list.append(el("p", "empty-list", "Nothing scheduled yet."));
    return;
  }
  const sorted = state.schedules.toSorted((a, b) => (a.nextRunAt ?? Infinity) - (b.nextRunAt ?? Infinity));
  for (const schedule of sorted) {
    const row = el("div", "row-item");
    const dot = el("span", "dot");
    dot.innerHTML = schedule.enabled ? ICONS.clock : ICONS.pause;
    const body = el("div", "body");
    body.append(el("div", "title", schedule.name));
    const next = schedule.enabled
      ? schedule.nextRunAt ? ` · next ${when(schedule.nextRunAt)}` : ""
      : " · paused";
    body.append(el("div", "sub", `${describeSchedule(schedule)}${next}`));
    if (schedule.lastRunAt) body.append(el("div", "sub", `Last run ${ago(schedule.lastRunAt)}`));
    const actions = el("div", "actions");
    actions.append(
      rowButton("Run now", async () => {
        const { taskId } = await call("schedule:run", { id: schedule.id });
        openTask(taskId);
      }),
      rowButton("Edit", () => editSchedule(schedule)),
      rowButton(schedule.enabled ? "Pause" : "Resume",
        () => call("schedule:save", { schedule: { ...schedule, enabled: !schedule.enabled } })),
      rowButton("Delete", () => call("schedule:delete", { id: schedule.id })),
    );
    body.append(actions); // under the text, so the name and timing stay readable
    row.append(dot, body);
    if (schedule.lastTaskId) row.addEventListener("click", () => openTask(schedule.lastTaskId));
    list.append(row);
  }
}

function syncScheduleFields() {
  const frequency = els.scheduleForm.elements.frequency.value;
  for (const label of els.scheduleForm.querySelectorAll("[data-for]")) label.hidden = label.dataset.for !== frequency;
}

function editSchedule(schedule) {
  const form = els.scheduleForm;
  form.reset();
  form.dataset.id = schedule?.id ?? "";
  form.dataset.enabled = String(schedule?.enabled ?? true);
  if (schedule) {
    for (const name of ["name", "prompt", "startUrl", "frequency", "time"]) form.elements[name].value = schedule[name] ?? "";
    if (schedule.weekday != null) form.elements.weekday.value = String(schedule.weekday);
    if (schedule.day != null) form.elements.day.value = String(schedule.day);
  }
  els.scheduleError.hidden = true;
  syncScheduleFields();
  form.hidden = false;
  els.newSchedule.hidden = true;
  form.elements[schedule ? "prompt" : "name"].focus();
}

function closeScheduleForm() {
  els.scheduleForm.hidden = true;
  els.newSchedule.hidden = false;
}

els.tasksButton.addEventListener("click", () => showList("tasks"));
els.tabTasks.addEventListener("click", () => showList("tasks"));
els.tabSchedules.addEventListener("click", () => showList("schedules"));
els.newSchedule.addEventListener("click", () => editSchedule(null));
els.scheduleCancel.addEventListener("click", closeScheduleForm);
els.scheduleForm.elements.frequency.addEventListener("change", syncScheduleFields);
els.scheduleForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const form = els.scheduleForm;
  const schedule = Object.fromEntries(new FormData(form));
  schedule.id = form.dataset.id || undefined;
  schedule.enabled = form.dataset.enabled !== "false";
  try {
    await call("schedule:save", { schedule });
    closeScheduleForm();
  } catch (error) {
    els.scheduleError.textContent = error.message;
    els.scheduleError.hidden = false;
  }
});

// ---- menu & settings ----

function toggleMenu(open = els.menu.hidden) {
  els.menu.hidden = !open;
  els.menuButton.setAttribute("aria-expanded", String(open));
}

function renderBridge() {
  const { state: bridgeState, error, clients = [] } = state.bridge ?? {};
  const line = els.bridgeStatus;
  if (!line) return;   // the store build ships without the local-tools bridge
  line.className = "status-line";
  if (bridgeState === "connected") {
    line.classList.add("ok");
    line.textContent = clients.length ? `Connected · in use by ${clients.join(", ")}` : "Connected · waiting for a local tool";
  } else if (bridgeState === "connecting") {
    line.textContent = "Connecting…";
  } else if (bridgeState === "error") {
    line.classList.add("bad");
    line.textContent = /not found|forbidden/i.test(error ?? "")
      ? "Not set up yet: run the install command below, then turn this off and on."
      : `Not connected: ${error}`;
  } else {
    line.textContent = "Off";
  }
}

function openSettings() {
  els.devTools.checked = state.settings.devTools;
  if (els.bridgeEnabled) els.bridgeEnabled.checked = state.settings.bridgeEnabled;
  els.serverUrl.value = state.settings.baseUrl;
  if (els.installCommand) els.installCommand.textContent = `node bridge/install.mjs ${chrome.runtime.id}`;
  if (els.mcpCommand) els.mcpCommand.textContent = 'claude mcp add adral-browser -- node "$(pwd)/bridge/mcp.mjs"';
  renderBridge();
  setView("settings");
}

els.menuButton.addEventListener("click", (event) => {
  event.stopPropagation();
  toggleMenu();
});
document.addEventListener("click", (event) => {
  if (!els.menu.hidden && !els.menu.contains(event.target)) toggleMenu(false);
});
els.menuSettings.addEventListener("click", openSettings);
els.menuPlan.addEventListener("click", () => {
  toggleMenu(false);
  openAdral("/profile");
});
els.menuOpen.addEventListener("click", () => {
  toggleMenu(false);
  openAdral("/");
});
els.menuSignOut.addEventListener("click", () => {
  toggleMenu(false);
  signOut();
});
els.settingsDone.addEventListener("click", () => {
  if (!state.settings.token) return showSignedOut();
  if (state.taskId) openTask(state.taskId);
  else newChat();
});
els.devTools.addEventListener("change", () => {
  state.settings.devTools = els.devTools.checked;
  saveSettings({ devTools: state.settings.devTools });
});
els.bridgeEnabled?.addEventListener("change", () => {
  state.settings.bridgeEnabled = els.bridgeEnabled.checked;
  saveSettings({ bridgeEnabled: state.settings.bridgeEnabled });
});
for (const button of document.querySelectorAll("[data-copy]")) {
  button.addEventListener("click", async () => {
    await navigator.clipboard.writeText($(button.dataset.copy).textContent);
    button.textContent = "Copied";
    setTimeout(() => { button.textContent = "Copy"; }, 1500);
  });
}
els.serverForm.addEventListener("submit", async (event) => {
  event.preventDefault();
  const baseUrl = normalizeBaseUrl(els.serverUrl.value);
  if (!baseUrl) {
    els.serverUrl.setCustomValidity("Enter an http(s) address, like https://adral.ai");
    els.serverUrl.reportValidity();
    return;
  }
  els.serverUrl.setCustomValidity("");
  if (baseUrl === state.settings.baseUrl) return;
  Object.assign(state.settings, { baseUrl, model: null, token: null });
  await saveSettings({ baseUrl, model: null, token: null });
  await boot();
});
els.signIn.addEventListener("click", signIn);

// ---- boot ----

async function boot() {
  state.windowId = (await chrome.windows.getCurrent()).id;
  state.settings = await loadSettings();
  await syncWithSite();
  const init = await call("init", { windowId: state.windowId });
  applyInit(init);
  if (state.settings.token) await enterApp(init.open);
  else showSignedOut();
}

// A sign-in or sign-out from another window's panel takes effect here too.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local" || !state.settings) return;
  if (changes.token && (changes.token.newValue ?? null) !== state.settings.token) boot();
});

renderComposer();
boot();
