import { setUpKeys } from "./keys.js";

const status = document.getElementById("status");
const label = status.querySelector("span");
const button = document.getElementById("refresh");
const bell = document.getElementById("notify");
const TEAM_KEY = "pr-view:team-open";
const DEFERRED_KEY = "pr-view:deferred-open";
const ROW_OPEN_KEY = "pr-view:row-open:";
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

function restoreOpen(group, key, isOpenByDefault = false) {
  if (!group) return;
  const stored = localStorage.getItem(key);
  group.open = stored === null ? isOpenByDefault : stored === "1";
  group.addEventListener("toggle", () => localStorage.setItem(key, group.open ? "1" : "0"));
}

function restoreGroups() {
  restoreOpen(document.querySelector("details.team"), TEAM_KEY);
  restoreOpen(document.querySelector("details.deferred"), DEFERRED_KEY);
  for (const group of document.querySelectorAll("details.custom")) restoreOpen(group, ROW_OPEN_KEY + group.dataset.row, true);
}

const SVG_NS = "http://www.w3.org/2000/svg";
const STACK_ANCHOR_Y = 20;
const STACK_ADJACENT_GAP = 40;
const STACK_DETOUR_RISE = 6;
const STACK_NUDGES = [0, 6, -6, 12, -12];
const stackLinksObserver = new ResizeObserver(drawStackLinks);

function point(x, y) {
  return Math.round(x) + " " + Math.round(y);
}

function boxWithin(element, origin) {
  const rect = element.getBoundingClientRect();
  return { left: rect.left - origin.left, right: rect.right - origin.left, top: rect.top - origin.top, bottom: rect.bottom - origin.top };
}

function gutters(cardElement, origin) {
  const col = boxWithin(cardElement.closest(".col"), origin);
  const lane = cardElement.closest(".lane");
  const laneInside = boxWithin(lane, origin).left + parseFloat(getComputedStyle(lane).borderLeftWidth);
  const half = parseFloat(getComputedStyle(cardElement.closest(".board")).columnGap) / 2;
  return { left: col.left - Math.min(half, (col.left - laneInside) / 2), right: col.right + half };
}

function isSameColumn(baseBox, stackedBox) {
  return baseBox.left < stackedBox.right && stackedBox.left < baseBox.right;
}

function withinRoute(baseElement, baseBox, stackedBox, origin) {
  const gap = stackedBox.top - baseBox.bottom;
  if (gap >= 0 && gap < STACK_ADJACENT_GAP) {
    const x = (Math.max(baseBox.left, stackedBox.left) + Math.min(baseBox.right, stackedBox.right)) / 2;
    return [[x, baseBox.bottom + 1], [x, stackedBox.top - 1]];
  }
  const gutter = gutters(baseElement, origin).left;
  const baseY = baseBox.top + STACK_ANCHOR_Y;
  const stackedY = stackedBox.top + STACK_ANCHOR_Y;
  return [[baseBox.left, baseY], [gutter, baseY], [gutter, stackedY], [stackedBox.left, stackedY]];
}

function acrossRoute(baseElement, stackedElement, baseBox, stackedBox, origin) {
  const [from, to] = stackedBox.left >= baseBox.right ? ["right", "left"] : ["left", "right"];
  const leave = gutters(baseElement, origin)[from];
  const enter = gutters(stackedElement, origin)[to];
  const baseY = baseBox.top + STACK_ANCHOR_Y;
  const stackedY = stackedBox.top + STACK_ANCHOR_Y;
  const start = [baseBox[from], baseY];
  const end = [stackedBox[to], stackedY];
  if (Math.abs(leave - enter) < 2) return [start, [leave, baseY], [leave, stackedY], end];
  const boardTops = [baseElement, stackedElement].map((element) => boxWithin(element.closest(".board"), origin).top);
  const above = Math.max(...boardTops) - STACK_DETOUR_RISE;
  return [start, [leave, baseY], [leave, above], [enter, above], [enter, stackedY], end];
}

function segmentBetween(start, end) {
  const isVertical = start[0] === end[0];
  const [from, to] = (isVertical ? [start[1], end[1]] : [start[0], end[0]]).sort((first, second) => first - second);
  return { isVertical, at: isVertical ? start[0] : start[1], from, to };
}

function isOverlapping(segment, other) {
  return segment.isVertical === other.isVertical && Math.abs(segment.at - other.at) < 4 && segment.from < other.to && other.from < segment.to;
}

function nudge(route, taken) {
  for (let index = 1; index < route.length - 2; index++) {
    const segment = segmentBetween(route[index], route[index + 1]);
    const shift = STACK_NUDGES.find((offset) => !taken.some((other) => isOverlapping({ ...segment, at: segment.at + offset }, other))) ?? 0;
    const axis = segment.isVertical ? 0 : 1;
    route[index][axis] += shift;
    route[index + 1][axis] += shift;
    taken.push({ ...segment, at: segment.at + shift });
  }
  return route;
}

function stackLinkPath(baseElement, stackedElement, origin, taken) {
  const baseBox = boxWithin(baseElement, origin);
  const stackedBox = boxWithin(stackedElement, origin);
  const route = isSameColumn(baseBox, stackedBox)
    ? withinRoute(baseElement, baseBox, stackedBox, origin)
    : acrossRoute(baseElement, stackedElement, baseBox, stackedBox, origin);
  return "M" + nudge(route, taken).map(([x, y]) => point(x, y)).join("L");
}

function stackLink(pathData) {
  const link = document.createElementNS(SVG_NS, "path");
  link.setAttribute("d", pathData);
  link.setAttribute("marker-end", "url(#stack-head)");
  return link;
}

function drawStackLinks() {
  const group = document.querySelector(".group.mine");
  const layer = group?.querySelector(".stack-links g");
  if (!layer) return;
  const origin = group.getBoundingClientRect();
  const cards = new Map([...group.querySelectorAll(".card[data-pr]")].map((element) => [element.dataset.pr, element]));
  const taken = [];
  const links = [...group.querySelectorAll(".card[data-stacked-on]")]
    .filter((element) => cards.has(element.dataset.stackedOn))
    .map((element) => stackLink(stackLinkPath(cards.get(element.dataset.stackedOn), element, origin, taken)));
  layer.replaceChildren(...links);
}

function watchStackLinks() {
  stackLinksObserver.disconnect();
  const group = document.querySelector(".group.mine");
  if (group) stackLinksObserver.observe(group);
}

function nameCards(root) {
  const used = new Set();
  for (const card of root.querySelectorAll(".card[data-pr]")) {
    const name = "pr-" + card.dataset.pr.replace(/[^\w-]/g, "-");
    if (used.has(name)) continue;
    used.add(name);
    card.style.viewTransitionName = name;
  }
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
    markJiraChips();
    watchStackLinks();
    keys.restore();
  };
  if (!document.startViewTransition) return apply();
  nameCards(document);
  const transition = document.startViewTransition(() => {
    nameCards(next);
    apply();
  });
  transition.finished.finally(() => {
    for (const card of document.querySelectorAll(".card[data-pr]")) card.style.viewTransitionName = "";
  });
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

let lastPulse = 0;

function pulseOnReturn() {
  if (document.visibilityState !== "visible" || Date.now() - lastPulse < 3000) return;
  lastPulse = Date.now();
  fetch("/pulse", { method: "POST" }).catch(() => {});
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

const DROP_MARKS = ["drop-before", "drop-after", "drop-into"];
let dragged = null;

function clearDropMarks() {
  for (const element of document.querySelectorAll("." + DROP_MARKS.join(", ."))) element.classList.remove(...DROP_MARKS);
}

function isCardDrop(row) {
  if (row === dragged.from) return false;
  return row.classList.contains("custom") || row.dataset.row === dragged.home;
}

function dropTarget(event) {
  const row = event.target.closest?.("[data-row]");
  if (!row) return null;
  if (dragged.kind === "card") return isCardDrop(row) ? { row, mark: "drop-into" } : null;
  if (row === dragged.row) return null;
  const box = row.getBoundingClientRect();
  return { row, mark: event.clientY < box.top + box.height / 2 ? "drop-before" : "drop-after" };
}

function startDrag(event) {
  const title = event.target.closest?.("[data-drag-row]");
  const cardElement = event.target.closest?.(".card[draggable=true]");
  if (title) dragged = { kind: "row", id: title.dataset.dragRow, row: title.closest("[data-row]") };
  else if (cardElement) dragged = { kind: "card", pr: cardElement.dataset.pr, home: cardElement.dataset.home, from: cardElement.closest("[data-row]") };
  else return;
  event.dataTransfer.effectAllowed = "move";
  event.dataTransfer.setData("text/plain", dragged.id ?? dragged.pr);
  document.body.classList.add("dragging-" + dragged.kind);
}

function endDrag() {
  dragged = null;
  clearDropMarks();
  document.body.classList.remove("dragging-row", "dragging-card");
}

function dragOver(event) {
  if (!dragged) return;
  const target = dropTarget(event);
  clearDropMarks();
  if (!target) return;
  event.preventDefault();
  event.dataTransfer.dropEffect = "move";
  target.row.classList.add(target.mark);
}

function nextRow(row) {
  let next = row.nextElementSibling;
  while (next && !next.matches("[data-row]")) next = next.nextElementSibling;
  return next;
}

async function moveRow(drag, target) {
  const before = target.mark === "drop-before" ? target.row : nextRow(target.row);
  if (before === drag.row) return;
  if (before) before.before(drag.row);
  else target.row.after(drag.row);
  try {
    await postJson("/api/rows/move", { row: drag.id, before: before?.dataset.row ?? null });
  } catch (err) {
    showToast(err.message, { prefix: "Could not move the row: ", error: true, ms: 5000 });
    await swap();
  }
}

async function moveCard(drag, target) {
  const isCustom = target.row.classList.contains("custom");
  try {
    const body = await postJson("/api/move", { pr: drag.pr, row: isCustom ? target.row.dataset.row : null });
    await swap();
    showToast(body.key, { prefix: isCustom ? "Moved to " + body.row + ": " : "Back on the board: ", ms: 2500 });
  } catch (err) {
    showToast(err.message, { prefix: "Could not move: ", error: true, ms: 5000 });
  }
}

function drop(event) {
  if (!dragged) return;
  const drag = dragged;
  const target = dropTarget(event);
  endDrag();
  if (!target) return;
  event.preventDefault();
  if (drag.kind === "row") moveRow(drag, target);
  else moveCard(drag, target);
}

function setUpDrag() {
  document.addEventListener("dragstart", startDrag);
  document.addEventListener("dragover", dragOver);
  document.addEventListener("drop", drop);
  document.addEventListener("dragend", endDrag);
}

const jiraPop = document.getElementById("jira-pop");
const jiraBody = document.getElementById("jira-body");
const jiraKey = document.getElementById("jira-key");
const jiraOpen = document.getElementById("jira-open");
const jiraComments = document.getElementById("jira-comments");
const JIRA_GAP = 8;
const JIRA_FADE_MS = 160;
let jiraShown = null;
let jiraAnchor = null;
let jiraHideTimer = null;

function el(tag, props = {}, children = []) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function jiraImg(src, alt) {
  return src ? el("img", { className: "jira-icon", src, alt, referrerPolicy: "no-referrer" }) : "";
}

function jiraSetup(steps) {
  const step = (command) => {
    const button = el("button", { type: "button", className: "copy cmd", title: "Copy", textContent: command });
    button.dataset.copy = command;
    return el("li", {}, [button]);
  };
  return el("ol", { className: "jira-setup" }, steps.map(step));
}

function jiraError(body, status) {
  const parts = [el("p", { className: "jira-error", textContent: body.error ?? "HTTP " + status })];
  if (body.setup) parts.push(el("p", { textContent: "Run these in a terminal, then click the key again:" }), jiraSetup(body.setup));
  if (body.setup || status === 403) {
    parts.push(el("p", { className: "jira-hint" }, ["Or turn off Jira preview in ", el("a", { href: "/settings", textContent: "Settings" })]));
  }
  return parts;
}

function jiraIssue(issue) {
  const meta = [
    issue.status ? el("span", { className: "jira-status cat-" + (issue.status.category ?? "none"), textContent: issue.status.name }) : null,
    issue.type ? el("span", { className: "jira-fact" }, [jiraImg(issue.typeIcon, ""), issue.type]) : null,
    issue.priority ? el("span", { className: "jira-fact" }, [jiraImg(issue.priorityIcon, ""), issue.priority]) : null,
    el("span", { className: "jira-fact", textContent: issue.assignee ?? "Unassigned" }),
  ].filter(Boolean);
  const description = el("div", { className: "jira-desc" });
  if (issue.descriptionHtml) description.innerHTML = issue.descriptionHtml;
  else description.append(el("p", { className: "jira-hint", textContent: "No description" }));
  return [
    el("h2", { id: "jira-summary", textContent: issue.summary }),
    el("div", { className: "jira-meta" }, meta),
    issue.labels.length ? el("div", { className: "jira-labels" }, issue.labels.map((l) => el("span", { className: "label", textContent: l }))) : "",
    description,
  ];
}

function placeJira() {
  if (!jiraAnchor?.isConnected) jiraAnchor = document.querySelector('[data-jira="' + CSS.escape(jiraShown) + '"]');
  if (!jiraAnchor) return;
  const box = jiraAnchor.getBoundingClientRect();
  const width = jiraPop.offsetWidth;
  const height = jiraPop.offsetHeight;
  const left = Math.max(JIRA_GAP, Math.min(box.left, innerWidth - width - JIRA_GAP));
  const roomBelow = innerHeight - box.bottom - JIRA_GAP * 2;
  const below = roomBelow >= height || roomBelow >= box.top - JIRA_GAP * 2;
  const top = below ? box.bottom + JIRA_GAP : box.top - JIRA_GAP - height;
  jiraPop.classList.toggle("above", !below);
  jiraPop.style.left = scrollX + left + "px";
  jiraPop.style.top = scrollY + top + "px";
  jiraPop.style.transformOrigin = Math.round(box.left - left + box.width / 2) + "px " + (below ? "0" : "100%");
}

function showJiraBody(children) {
  jiraBody.replaceChildren(...children);
  jiraBody.scrollTop = 0;
  placeJira();
}

async function openJira(chip) {
  const key = chip.dataset.jira;
  clearTimeout(jiraHideTimer);
  jiraShown = key;
  jiraAnchor = chip;
  jiraKey.textContent = key;
  jiraKey.dataset.copy = key;
  jiraOpen.hidden = true;
  jiraComments.hidden = true;
  jiraPop.classList.remove("open");
  jiraPop.hidden = false;
  showJiraBody([el("p", { className: "jira-hint", textContent: "Loading " + key + "…" })]);
  markJiraChips();
  requestAnimationFrame(() => requestAnimationFrame(() => jiraShown === key && jiraPop.classList.add("open")));
  const res = await fetch("/api/jira/" + encodeURIComponent(key), { cache: "no-store" }).catch((err) => err);
  if (jiraShown !== key) return;
  if (res instanceof Error) return showJiraBody(jiraError({ error: "pr-view server not reachable" }, 0));
  const body = await res.json().catch(() => ({}));
  if (jiraShown !== key) return;
  if (!res.ok) return showJiraBody(jiraError(body, res.status));
  if (body.url) {
    jiraOpen.href = body.url;
    jiraOpen.target = "jira:" + key;
    jiraOpen.hidden = false;
  }
  showComments(key, body.comments);
  showJiraBody(jiraIssue(body));
}

function showComments(key, comments) {
  if (!comments) return;
  const count = comments.count + " comment" + (comments.count === 1 ? "" : "s");
  const latest = comments.latestAt ? ", latest" + (comments.latestBy ? " by " + comments.latestBy : "") + " " + ago(comments.latestAt) : "";
  jiraComments.querySelector("span").textContent = count;
  jiraComments.title = count + latest + (comments.url ? ". Open in Jira" : "");
  if (comments.url) {
    jiraComments.href = comments.url;
    jiraComments.target = "jira:" + key;
  } else jiraComments.removeAttribute("href");
  jiraComments.hidden = false;
}

function closeJira() {
  if (!jiraPop || !jiraShown) return;
  jiraShown = null;
  jiraAnchor = null;
  jiraPop.classList.remove("open");
  markJiraChips();
  clearTimeout(jiraHideTimer);
  jiraHideTimer = setTimeout(() => (jiraPop.hidden = true), JIRA_FADE_MS);
}

function markJiraChips() {
  for (const chip of document.querySelectorAll("[data-jira]")) chip.classList.toggle("on", chip.dataset.jira === jiraShown);
}

function setUpJira() {
  if (!jiraPop) return;
  document.addEventListener("click", async (e) => {
    const chip = e.target.closest("[data-jira]");
    if (!chip) {
      if (!jiraPop.contains(e.target) && !e.target.closest("dialog, .defer-menu")) closeJira();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (!e.altKey) return chip.dataset.jira === jiraShown ? closeJira() : openJira(chip);
    await copy(chip.dataset.jira);
    showToast(chip.dataset.jira);
  });
  document.getElementById("jira-close").addEventListener("click", closeJira);
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeJira();
  });
  window.addEventListener("resize", closeJira);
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
document.addEventListener("visibilitychange", pulseOnReturn);
window.addEventListener("focus", pulseOnReturn);
bell?.addEventListener("click", toggleBell);
addForm?.addEventListener("submit", addPr);
setInterval(paint, 5000);
restoreGroups();
scheduleWake();
paintBell();
paintAgent();
setUpAgent();
setUpDefer();
setUpDrag();
setUpJira();
const keys = setUpKeys({ refresh: refreshNow, toast: showToast });
watchStackLinks();
connect();
paint();
