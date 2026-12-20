const status = document.getElementById("status");
const label = status.querySelector("span");
const button = document.getElementById("refresh");
const bell = document.getElementById("notify");
const TEAM_KEY = "pr-view:team-open";
const DEFERRED_KEY = "pr-view:deferred-open";
const MUTE_KEY = "pr-view:muted";
const SEEN_KEY = "pr-view:seen";
let fetchedAt = status.dataset.at;
let live = { refreshing: false, error: null, connected: false };

function ago(iso) {
  const s = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (s < 10) return "just now";
  if (s < 60) return s + "s ago";
  const m = Math.round(s / 60);
  if (m < 60) return m + "m ago";
  return Math.round(m / 60) + "h ago";
}

function paint() {
  status.className = "status" + (live.refreshing ? " busy" : live.error ? " err" : live.connected ? " live" : " off");
  if (live.refreshing) label.textContent = "updating…";
  else if (live.error) label.textContent = "GitHub error, showing data from " + ago(fetchedAt);
  else if (!live.connected) label.textContent = "server offline, data from " + ago(fetchedAt);
  else label.textContent = "updated " + ago(fetchedAt);
  status.title = live.error ?? "Last fetched " + new Date(fetchedAt).toLocaleString();
  button.disabled = live.refreshing;
}

function restoreOpen(selector, key) {
  const group = document.querySelector(selector);
  if (!group) return;
  group.open = localStorage.getItem(key) === "1";
  group.addEventListener("toggle", () => localStorage.setItem(key, group.open ? "1" : "0"));
}

function restoreGroups() {
  restoreOpen("details.team", TEAM_KEY);
  restoreOpen("details.deferred", DEFERRED_KEY);
}

async function swap() {
  const res = await fetch("/", { cache: "no-store" });
  if (!res.ok) return;
  const next = new DOMParser().parseFromString(await res.text(), "text/html");
  const apply = () => {
    document.querySelector("main").replaceWith(next.querySelector("main"));
    document.querySelector(".stats").replaceWith(next.querySelector(".stats"));
    document.title = next.title;
    document.querySelector("link[rel=icon]").href = next.querySelector("link[rel=icon]").href;
    document.body.dataset.version = next.body.dataset.version;
    restoreGroups();
    scheduleWake();
    paintAgent();
  };
  if (document.startViewTransition) document.startViewTransition(apply);
  else apply();
}

function readSeen() {
  try {
    return JSON.parse(localStorage.getItem(SEEN_KEY));
  } catch {
    return null;
  }
}

function writeSeen(seen) {
  localStorage.setItem(SEEN_KEY, JSON.stringify(seen));
}

const muted = () => localStorage.getItem(MUTE_KEY) === "1";

function paintBell() {
  if (!bell || !("Notification" in window)) return;
  const p = Notification.permission;
  const on = p === "granted" && !muted();
  bell.hidden = false;
  bell.textContent = on ? "🔔" : "🔕";
  bell.classList.toggle("on", on);
  bell.title =
    p === "denied"
      ? "Notifications are blocked: allow them for this site in the browser settings"
      : p === "default"
        ? "Turn on notifications"
        : on
          ? "Notifications on (click to mute)"
          : "Notifications muted (click to unmute)";
}

async function toggleBell() {
  if (Notification.permission === "default") await Notification.requestPermission();
  else if (Notification.permission === "granted") localStorage.setItem(MUTE_KEY, muted() ? "0" : "1");
  paintBell();
}

function onHello(hello) {
  const seen = readSeen();
  if (!seen) writeSeen({ boot: hello.boot, id: hello.cursor });
  else if (seen.boot !== hello.boot) writeSeen({ boot: hello.boot, id: 0 });
}

function onNotify(n) {
  const seen = readSeen();
  if (seen && seen.boot === n.boot && n.id <= seen.id) return;
  writeSeen({ boot: n.boot, id: n.id });
  if (!("Notification" in window) || Notification.permission !== "granted" || muted()) return;
  const note = new Notification(n.title, { body: n.body, tag: "pr-view:" + n.boot + ":" + n.id });
  note.onclick = () => {
    window.open(n.pr.url, "pr:" + n.pr.key);
    note.close();
  };
}

function connect() {
  const seen = readSeen();
  const es = new EventSource("/events" + (seen ? "?boot=" + seen.boot + "&since=" + seen.id : ""));
  es.addEventListener("hello", (e) => onHello(JSON.parse(e.data)));
  es.addEventListener("notify", (e) => onNotify(JSON.parse(e.data)));
  es.addEventListener("settings", () => location.reload());
  es.addEventListener("state", (e) => {
    const s = JSON.parse(e.data);
    live = { refreshing: s.refreshing, error: s.error, connected: true };
    if (s.fetchedAt) fetchedAt = s.fetchedAt;
    if (s.version && s.version !== document.body.dataset.version) swap();
    paint();
  });
  es.onerror = () => {
    live.connected = false;
    paint();
  };
}

async function refreshNow() {
  live.refreshing = true;
  paint();
  await fetch("/refresh", { method: "POST" }).catch(() => {});
}

const toast = Object.assign(document.createElement("div"), { className: "toast" });
document.body.append(toast);
let toastTimer;

function showToast(text, { prefix = "Copied ", error = false, ms = 1400 } = {}) {
  toast.replaceChildren(prefix, Object.assign(document.createElement("b"), { textContent: text }));
  toast.classList.toggle("error", error);
  toast.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.remove("show"), ms);
}

const addForm = document.getElementById("add-pr");

async function addPr(e) {
  e.preventDefault();
  const input = addForm.elements.pr;
  const pr = input.value.trim();
  if (!pr) return;
  addForm.classList.add("busy");
  input.disabled = true;
  try {
    const res = await fetch("/api/review-request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ pr }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(body.error ?? "HTTP " + res.status);
    input.value = "";
    showToast(body.key, { prefix: "Requested your review on ", ms: 3000 });
  } catch (err) {
    showToast(err.message, { prefix: "Could not add: ", error: true, ms: 5000 });
  } finally {
    addForm.classList.remove("busy");
    input.disabled = false;
    input.focus();
  }
}

async function copy(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const area = Object.assign(document.createElement("textarea"), { value: text });
    document.body.append(area);
    area.select();
    document.execCommand("copy");
    area.remove();
  }
}

const AGENT_KEY = "pr-view:agent";
const AGENT_LABELS = { claude: "Claude", codex: "Codex" };
const agentDialog = document.getElementById("agent-dialog");
const agentText = document.getElementById("agent-prompt");
const agentSend = document.getElementById("agent-send");
const agentCopy = document.getElementById("agent-copy");
const agentNote = document.getElementById("agent-note");
const AGENT_HINT = agentNote?.textContent;
let agentPr = null;

const chosenAgent = () => (localStorage.getItem(AGENT_KEY) === "codex" ? "codex" : "claude");
const agentModelLabel = (agent) => document.querySelector('[data-agent-choice="' + agent + '"]').dataset.model;

function paintAgent() {
  if (!agentDialog) return;
  const agent = chosenAgent();
  for (const choice of document.querySelectorAll("[data-agent-choice]")) {
    const on = choice.dataset.agentChoice === agent;
    choice.classList.toggle("on", on);
    choice.setAttribute("aria-pressed", String(on));
  }
  for (const go of document.querySelectorAll("[data-agent-pr]")) go.title = "Send to " + AGENT_LABELS[agent];
  document.getElementById("agent-title").textContent = "Send to " + AGENT_LABELS[agent];
  document.getElementById("agent-model").textContent = agentModelLabel(agent);
}

function chooseAgent(agent) {
  localStorage.setItem(AGENT_KEY, agent);
  paintAgent();
}

function showAgentPrompt(text, ready) {
  agentText.value = text;
  agentText.readOnly = !ready;
  agentSend.disabled = !ready;
  agentCopy.disabled = !ready;
}

function showAgentNote(text, error = false) {
  agentNote.textContent = text;
  agentNote.classList.toggle("error", error);
}

async function loadAgentPrompt(key) {
  const res = await fetch("/api/pr/" + key.replace("#", "/") + "/agent-prompt", { cache: "no-store" });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "HTTP " + res.status);
  return body.prompt;
}

async function openAgent(key) {
  agentPr = key;
  document.getElementById("agent-pr").textContent = key;
  showAgentNote(AGENT_HINT);
  showAgentPrompt("Collecting threads, change requests and failing checks…", false);
  agentDialog.showModal();
  try {
    const prompt = await loadAgentPrompt(key);
    if (agentPr !== key) return;
    showAgentPrompt(prompt, true);
    agentText.focus();
    agentText.setSelectionRange(0, 0);
    agentText.scrollTop = 0;
  } catch (err) {
    if (agentPr === key) showAgentPrompt("Could not build the prompt: " + err.message, false);
  }
}

async function startAgentSession(agent) {
  const res = await fetch("/api/agent-session", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pr: agentPr, agent, prompt: agentText.value }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "HTTP " + res.status);
}

async function sendAgent() {
  if (agentSend.disabled) return;
  const agent = chosenAgent();
  agentSend.disabled = true;
  showAgentNote("Opening " + AGENT_LABELS[agent] + "…");
  try {
    await startAgentSession(agent);
    agentDialog.close();
    showToast(agentPr, { prefix: "Opened " + AGENT_LABELS[agent] + " on ", ms: 3000 });
  } catch (err) {
    agentSend.disabled = false;
    showAgentNote("Could not start: " + err.message, true);
  }
}

async function copyAgentPrompt() {
  if (agentCopy.disabled) return;
  await copy(agentText.value);
  showAgentNote("Copied. Paste it into any agent.");
}

function setUpAgent() {
  if (!agentDialog) return;
  document.addEventListener("click", (e) => {
    const go = e.target.closest("[data-agent-pr]");
    const choice = e.target.closest("[data-agent-choice]");
    if (choice) chooseAgent(choice.dataset.agentChoice);
    if (!go) return;
    e.preventDefault();
    e.stopPropagation();
    openAgent(go.dataset.agentPr);
  });
  document.getElementById("agent-cancel").addEventListener("click", () => agentDialog.close());
  agentSend.addEventListener("click", sendAgent);
  agentCopy.addEventListener("click", copyAgentPrompt);
  agentText.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendAgent();
  });
}

const MAX_TIMER_MS = 2 ** 31 - 1;
const deferMenu = document.getElementById("defer-menu");
let deferPr = null;
let wakeTimer = null;

function scheduleWake() {
  clearTimeout(wakeTimer);
  const wake = document.querySelector("details.deferred")?.dataset.wake;
  if (!wake) return;
  const ms = Math.max(0, new Date(wake).getTime() - Date.now()) + 1000;
  wakeTimer = setTimeout(swap, Math.min(ms, MAX_TIMER_MS));
}

async function postJson(path, payload) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body.error ?? "HTTP " + res.status);
  return body;
}

function openDeferMenu(trigger) {
  deferPr = trigger.dataset.deferPr;
  deferMenu.hidden = false;
  const box = trigger.getBoundingClientRect();
  deferMenu.style.top = window.scrollY + box.bottom + 6 + "px";
  deferMenu.style.left = Math.max(8, window.scrollX + box.right - deferMenu.offsetWidth) + "px";
  deferMenu.querySelector(".default").focus();
}

function closeDeferMenu() {
  deferMenu.hidden = true;
  deferPr = null;
}

async function changeDeferral(path, payload, done) {
  try {
    const body = await postJson(path, payload);
    await swap();
    showToast(body.key, { prefix: done, ms: 2500 });
  } catch (err) {
    showToast(err.message, { prefix: "Could not update: ", error: true, ms: 5000 });
  }
}

function deferFor(choice) {
  const pr = deferPr;
  closeDeferMenu();
  changeDeferral("/api/defer", { pr, days: Number(choice.dataset.deferDays) }, "Deferred for " + choice.textContent + ": ");
}

function setUpDefer() {
  if (!deferMenu) return;
  document.addEventListener("click", (e) => {
    const open = e.target.closest("[data-defer-pr]");
    const choice = e.target.closest("[data-defer-days]");
    const back = e.target.closest("[data-undefer-pr]");
    if (!open && !choice && !back) {
      if (!deferMenu.contains(e.target)) closeDeferMenu();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (open) openDeferMenu(open);
    else if (choice) deferFor(choice);
    else changeDeferral("/api/undefer", { pr: back.dataset.undeferPr }, "Back on the board: ");
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !deferMenu.hidden) closeDeferMenu();
  });
}

document.addEventListener("click", async (e) => {
  const el = e.target.closest("[data-copy]");
  if (!el) return;
  e.preventDefault();
  e.stopPropagation();
  await copy(el.dataset.copy);
  el.classList.add("copied");
  setTimeout(() => el.classList.remove("copied"), 1200);
  showToast(el.dataset.copy);
});

button.addEventListener("click", refreshNow);
bell?.addEventListener("click", toggleBell);
addForm?.addEventListener("submit", addPr);
document.addEventListener("keydown", (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  if (e.key === "r" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && !agentDialog?.open) refreshNow();
});
setInterval(paint, 5000);
restoreGroups();
scheduleWake();
paintBell();
paintAgent();
setUpAgent();
setUpDefer();
connect();
paint();
