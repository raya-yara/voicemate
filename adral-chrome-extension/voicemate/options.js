const $ = (id) => document.getElementById(id);
const TEXT = {
  off: "Not connected.",
  connecting: "Connecting…",
  connected: "Connected to VoiceMate.",
  unreachable: "VoiceMate isn't running on this computer. This will connect when it is.",
  refused: "VoiceMate no longer recognises this Chrome. Connect again with a new code.",
};

async function call(type, extra = {}) {
  const reply = await chrome.runtime.sendMessage({ type, ...extra });
  if (reply?.error) throw new Error(reply.error);
  return reply;
}

async function show() {
  const { state, paired, paused, port } = await call("voicemate:details");
  $("status").textContent = paired && paused ? "Paused." : TEXT[state] ?? TEXT.off;
  $("pair").hidden = paired && state !== "refused";
  $("manage").hidden = !paired;
  $("pause").textContent = paused ? "Resume" : "Pause";
  if (document.activeElement !== $("port")) $("port").value = port;
}

const problem = (error) => { $("problem").textContent = error?.message ?? ""; };
const run = (work) => async (event) => {
  event.preventDefault();
  problem(null);
  try {
    await work();
  } catch (error) {
    problem(error);
  }
  await show().catch(problem);
};

$("agree").addEventListener("change", () => { $("connect").disabled = !$("agree").checked; });
$("pair").addEventListener("submit", run(async () => {
  if (!$("agree").checked) return;
  $("connect").disabled = true;
  try {
    await call("voicemate:pair", { code: $("code").value, port: Number($("port").value) });
    $("code").value = "";
    $("agree").checked = false;
  } finally {
    $("connect").disabled = !$("agree").checked;
  }
}));
$("pause").addEventListener("click", run(() => call("voicemate:pause", { paused: $("pause").textContent === "Pause" })));
$("unpair").addEventListener("click", run(() => call("voicemate:unpair")));
chrome.runtime.onMessage.addListener((message) => {
  if (message?.type === "voicemate:state") show().catch(problem);
});
show().catch(problem);
