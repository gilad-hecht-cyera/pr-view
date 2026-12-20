import { createHash } from "node:crypto";
import { DEFAULT_AGENT_MODELS } from "./agent.mjs";
import { DEFAULT_DEFER_DAYS, deferPresets } from "./defer.mjs";
import { prKey } from "./events.mjs";
import { relativeTime, timeUntil } from "./model.mjs";

const esc = (s) =>
  String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

const MINE_COLUMNS = [
  { id: "draft", name: "Draft", hint: "Not ready yet" },
  { id: "review", name: "In review", hint: "Waiting on reviewers" },
  { id: "attention", name: "Needs you", hint: "Changes requested or threads awaiting your reply" },
  { id: "approved", name: "Approved", hint: "Ready to merge" },
];

const REVIEW_COLUMNS = [
  { id: "todo", name: "To review", hint: "You have not reviewed yet" },
  { id: "rereview", name: "Re-review", hint: "New commits or re-requested" },
  { id: "done", name: "Reviewed", hint: "Nothing new since your review" },
];

const STATE_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "commented",
  DISMISSED: "review dismissed",
};

const LANE_COLORS = ["#c792ea", "#f78c6c", "#82aaff", "#ffcb6b", "#c3e88d", "#89ddff"];

export function tabName(pr) {
  return `pr:${pr.repository.nameWithOwner}#${pr.number}`;
}

function avatar(person, { size = "md", role = "" } = {}) {
  const state = person.state ?? (person.requested ? "REQUESTED" : "NONE");
  const pending = person.requested && person.state ? " rerequested" : "";
  const what = person.state ? STATE_LABEL[person.state] : "review requested";
  const when = person.at ? ` ${relativeTime(person.at)}` : "";
  const tip = role ? `${person.login} (${role})` : `${person.login}: ${what}${when}${pending ? ", re-requested" : ""}`;
  return `<span class="av av-${size} st-${state.toLowerCase()}${pending}${person.bot ? " bot" : ""}" title="${esc(tip)}"><img src="${esc(person.avatarUrl)}" alt="${esc(person.login)}" loading="lazy" referrerpolicy="no-referrer"></span>`;
}

function othersSummary(people, emptyText = "no reviews yet") {
  const humans = people.filter((p) => !p.bot);
  const count = (s) => humans.filter((p) => p.state === s).length;
  const parts = [];
  if (count("APPROVED")) parts.push(`<span class="sum ok">${count("APPROVED")} approved</span>`);
  if (count("CHANGES_REQUESTED")) parts.push(`<span class="sum bad">${count("CHANGES_REQUESTED")} changes</span>`);
  if (count("COMMENTED")) parts.push(`<span class="sum meh">${count("COMMENTED")} commented</span>`);
  const waiting = humans.filter((p) => !p.state).length;
  if (waiting) parts.push(`<span class="sum wait">${waiting} pending</span>`);
  return parts.length ? parts.join("") : `<span class="sum none">${emptyText}</span>`;
}

function myBadge(me, viewer) {
  if (!me.reviewed) return `<div class="mine-st todo">${avatarMini(viewer)}<b>You haven't reviewed</b></div>`;
  const label = STATE_LABEL[me.state];
  const extra = me.rerequested ? "re-requested" : me.stale ? "new commits since" : "";
  const cls = extra ? "rereview" : `st-${me.state.toLowerCase()}`;
  return `<div class="mine-st ${cls}">${avatarMini(viewer)}<b>You ${label}</b><i>${esc(relativeTime(me.at))}</i>${extra ? `<em>${extra}</em>` : ""}</div>`;
}

function avatarMini(viewer) {
  return `<img class="me-mini" src="${esc(viewer.avatarUrl)}" alt="" referrerpolicy="no-referrer">`;
}

function jiraChip(key, config) {
  if (!key) return "";
  const link = config.jiraBaseUrl
    ? `<a class="jira-go" href="${esc(config.jiraBaseUrl.replace(/\/$/, ""))}/browse/${esc(key)}" target="jira:${esc(key)}" title="Open in Jira">↗</a>`
    : "";
  return `<span class="jira-wrap"><button type="button" class="copy jira" data-copy="${esc(key)}" title="Copy ${esc(key)}">${esc(key)}</button>${link}</span>`;
}

function needsAgent(c) {
  return c.column === "attention" || c.ci === "fail" || c.pr.mergeable === "CONFLICTING";
}

function agentButton(pr) {
  return `<button type="button" class="agent-go" data-agent-pr="${esc(prKey(pr))}" title="Send to agent" aria-label="Send to agent">✦</button>`;
}

function agentModel(config, agent) {
  return config.agents?.[agent]?.model ?? DEFAULT_AGENT_MODELS[agent] ?? "Codex default";
}

function agentSwitch(config) {
  const choice = (agent, label) =>
    `<button type="button" data-agent-choice="${agent}" data-model="${esc(agentModel(config, agent))}" title="${esc(agentModel(config, agent))}">${label}</button>`;
  return `<span class="agent-pick" title="Agent for the ✦ button on your cards">✦${choice("claude", "Claude")}${choice("codex", "Codex")}</span>`;
}

const AGENT_DIALOG = `<dialog id="agent-dialog" class="agent-dialog" aria-labelledby="agent-title">
  <header><b id="agent-title">Send to agent</b><span id="agent-pr" class="agent-pr"></span><span class="spacer"></span><span id="agent-model" class="agent-model"></span></header>
  <textarea id="agent-prompt" spellcheck="false" aria-label="Prompt"></textarea>
  <footer><span id="agent-note" class="agent-note">Edit the prompt if you like. ⌘↵ sends.</span><span class="spacer"></span><button type="button" id="agent-cancel">Cancel</button><button type="button" id="agent-send" class="primary">Send</button></footer>
</dialog>`;

const TIMER_ICON = `<svg class="timer" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="9.5" r="5.25"/><path d="M8 9.5V6.75M6.25 1.75h3.5M8 1.75v2.5M12.4 4.6l1.1-1.1"/></svg>`;

function deferButton(pr) {
  return `<button type="button" class="defer-go" data-defer-pr="${esc(prKey(pr))}" title="Defer" aria-label="Defer" aria-haspopup="menu">${TIMER_ICON}</button>`;
}

function undeferButton(pr) {
  return `<button type="button" class="defer-go" data-undefer-pr="${esc(prKey(pr))}" title="Bring back now" aria-label="Bring back now">↩</button>`;
}

function backIn(until, now) {
  const at = new Date(until).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });
  return `<span class="back-in" title="Back on the board ${esc(at)}">${TIMER_ICON} back in ${esc(timeUntil(until, now))}</span>`;
}

function dayLabel(days) {
  if (days % 7 === 0) return days === 7 ? "1 week" : `${days / 7} weeks`;
  return days === 1 ? "1 day" : `${days} days`;
}

function deferMenu(config) {
  const fallback = config.deferDays ?? DEFAULT_DEFER_DAYS;
  const choices = deferPresets(fallback).map(
    (days) =>
      `<button type="button" role="menuitem" data-defer-days="${days}"${days === fallback ? ' class="default"' : ""}>${esc(dayLabel(days))}</button>`,
  );
  return `<div id="defer-menu" class="defer-menu" role="menu" aria-label="Defer for" hidden><span>Defer for</span>${choices.join("")}</div>`;
}

function card(c, { config, viewer, kind, until, now }) {
  const { pr, title } = c;
  const hide = new Set(config.hideLabels ?? []);
  const labels = (pr.labels?.nodes ?? [])
    .filter((l) => !hide.has(l.name))
    .map((l) => `<span class="label" style="--lc:#${esc(l.color)}">${esc(l.name)}</span>`)
    .join("");
  const tags = title.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("");
  const humans = c.people.filter((p) => !p.bot);
  const bots = c.people.filter((p) => p.bot);
  const others = kind === "review" ? humans.filter((p) => p.login !== viewer.login) : humans;
  const teams = c.teams.map((t) => `<span class="team-chip" title="Team review requested">@${esc(t)}</span>`).join("");
  const ci = c.ci
    ? `<span class="ci ci-${c.ci}" title="CI ${c.ci === "pass" ? "passing" : c.ci === "fail" ? "failing" : "running"}"></span>`
    : "";
  const meta = [
    until ? backIn(until, now) : "",
    `<span class="diff"><b class="add">+${pr.additions}</b><b class="del">−${pr.deletions}</b></span>`,
    `<span>${esc(relativeTime(pr.updatedAt))}</span>`,
    c.unresolved ? `<span class="threads" title="Unresolved review threads">● ${c.unresolved} open</span>` : "",
    c.stackedOn ? `<span class="stack" title="Base branch ${esc(pr.baseRefName)}">⤷ on #${c.stackedOn}</span>` : "",
    pr.mergeable === "CONFLICTING" ? `<span class="conflict">conflicts</span>` : "",
    kind === "mine" && c.ready ? `<span class="ready" title="Approved, CI green, mergeable">ready to merge</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  return `<article class="card${c.ci === "fail" ? " is-failing" : ""}">
  <div class="top">
    <button type="button" class="copy num" data-copy="${pr.number}" title="Copy PR number">${pr.number}</button>
    ${jiraChip(title.jira, config)}
    <span class="spacer"></span>
    <span class="repo">${esc(pr.repository.name)}</span>
    ${ci}
    ${kind === "mine" && needsAgent(c) ? agentButton(pr) : ""}
    ${until ? undeferButton(pr) : deferButton(pr)}
  </div>
  <a class="title" href="${esc(pr.url)}" target="${esc(tabName(pr))}">${tags}${esc(title.text)}<span class="go" aria-hidden="true">↗</span></a>
  ${kind === "review" ? myBadge(c.me, viewer) : ""}
  <div class="people">
    ${kind === "review" ? `${avatar(pr.author, { role: "author", size: "lg" })}<span class="arrow">→</span>` : ""}
    <span class="stack-av">${others.map((p) => avatar(p)).join("")}${bots.map((p) => avatar(p, { size: "sm" })).join("")}</span>
    ${teams}
    <span class="spacer"></span>
    <span class="sums">${othersSummary(others, kind === "review" ? "no other reviews" : undefined)}</span>
  </div>
  <div class="meta">${meta}${labels}</div>
</article>`;
}

function column(col, cards, ctx, tone) {
  const body = cards.length ? cards.map((c) => card(c, ctx)).join("\n") : `<div class="empty">nothing here</div>`;
  return `<section class="col col-${col.id} tone-${tone}">
  <header><h3>${esc(col.name)}</h3><span class="count">${cards.length}</span><span class="hint">${esc(col.hint)}</span></header>
  ${body}
</section>`;
}

function board(columns, cards, ctx, tone) {
  return `<div class="board cols-${columns.length}">${columns
    .map((col) => column(col, cards.filter((c) => c.column === col.id), ctx, tone))
    .join("\n")}</div>`;
}

function teamRow(c, ctx) {
  const { pr, title } = c;
  return `<li class="row">
  <button type="button" class="copy num" data-copy="${pr.number}" title="Copy PR number">${pr.number}</button>
  ${jiraChip(title.jira, ctx.config)}
  <a class="title" href="${esc(pr.url)}" target="${esc(tabName(pr))}">${title.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join("")}${esc(title.text)}<span class="go" aria-hidden="true">↗</span></a>
  <span class="spacer"></span>
  ${avatar(pr.author, { role: "author" })}
  <span class="stack-av">${c.people.filter((p) => !p.bot && p.state).map((p) => avatar(p, { size: "sm" })).join("")}</span>
  <span class="when">${esc(relativeTime(pr.updatedAt))}</span>
</li>`;
}

function deferredGroup(deferred, ctx) {
  if (!deferred.length) return "";
  const cards = deferred.map(({ card: c, kind, until }) => card(c, { ...ctx, kind, until }));
  return `<details class="group deferred" data-wake="${esc(deferred[0].until)}">
    <summary><h2 class="group-title">Deferred <span>${deferred.length}</span></h2><span class="hint">Back on the board when their time is up</span></summary>
    <div class="deferred-cards">${cards.join("\n")}</div>
  </details>`;
}

export function favicon(pending = 0) {
  const badge =
    pending > 0
      ? `<circle cx="50" cy="14" r="12" fill="#ff7a90" stroke="#16141f" stroke-width="3"/><text x="50" y="20" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="${pending > 9 ? 12 : 17}" font-weight="800" fill="#16141f">${pending > 9 ? "9+" : pending}</text>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d8adff"/><stop offset="1" stop-color="#82aaff"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><g fill="none" stroke="#16141f" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="6"/><circle cx="18" cy="46" r="6"/><circle cx="46" cy="46" r="6"/><path d="M18 24v16"/><path d="M46 40V28a8 8 0 0 0-8-8h-6"/><path d="M37 14l-6 6 6 6"/></g>${badge}</svg>`;
}

export function render(model, config = {}, { generatedAt = new Date(), version = "", now = Date.now() } = {}) {
  const { viewer } = model;
  const deferred = model.deferred ?? [];
  const ctx = { config, viewer, now };
  const noMine = deferred.some((d) => d.kind === "mine") ? "All your open PRs are deferred." : "No open PRs. Go write some code.";
  const laneColor = (name, i) => config.lanes?.find((l) => l.name === name)?.color ?? LANE_COLORS[i % LANE_COLORS.length];

  const lanes = model.laneNames
    .map((name, i) => ({ name, color: laneColor(name, i), cards: model.mine.filter((c) => c.lane === name) }))
    .filter((l) => l.cards.length)
    .map(
      (l) => `<div class="lane" style="--lane:${l.color}">
  <h2 class="pill">${esc(l.name)} <span>${l.cards.length}</span></h2>
  ${board(MINE_COLUMNS, l.cards, { ...ctx, kind: "mine" }, "mine")}
</div>`,
    )
    .join("\n");

  const n = (arr, col) => arr.filter((c) => c.column === col).length;
  const stats = [
    ["todo", n(model.reviewing, "todo"), "to review"],
    ["rereview", n(model.reviewing, "rereview"), "re-review"],
    ["attention", n(model.mine, "attention"), "need you"],
    ["approved", n(model.mine, "approved"), "ready to merge"],
  ]
    .map(([k, v, label]) => `<span class="stat stat-${k}${v ? "" : " zero"}"><b>${v}</b>${label}</span>`)
    .join("");

  const stamp = generatedAt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(favicon(n(model.reviewing, "todo") + n(model.reviewing, "rereview")))}">
<title>PReView · ${n(model.reviewing, "todo") + n(model.reviewing, "rereview")} to review</title>
<style>${CSS}</style>
<script type="module">${CLIENT_JS}</script>
</head>
<body data-version="${esc(version)}">
<header class="masthead">
  <img class="me" src="${esc(viewer.avatarUrl)}" alt="" referrerpolicy="no-referrer">
  <div>
    <h1>PReView</h1>
    <p class="sub">@${esc(viewer.login)} · <span id="status" class="status" data-at="${esc(generatedAt.toISOString())}" title="Last fetched ${esc(stamp)}"><i></i><span>updated ${esc(stamp)}</span></span><button id="refresh" class="refresh" type="button" title="Refresh now (r)">↻</button><button id="notify" class="refresh bell" type="button" hidden>🔕</button>${agentSwitch(config)}</p>
  </div>
  <span class="spacer"></span>
  <form id="add-pr" class="add-pr" title="Requests your review on GitHub, so the PR lands in To review. The author will see it.">
    <input name="pr" type="text" placeholder="Add PR to review: URL or owner/repo#123" autocomplete="off" spellcheck="false" required>
    <button type="submit">Add</button>
  </form>
  <div class="stats">${stats}</div>
</header>

<main>
  <section class="group">
    <h2 class="group-title">Mine <span>${model.mine.length}</span></h2>
    ${lanes || `<div class="empty big">${noMine}</div>`}
  </section>

  <section class="group">
    <h2 class="group-title">Reviewing <span>${model.reviewing.length}</span></h2>
    <div class="lane" style="--lane:#82aaff">
      ${board(REVIEW_COLUMNS, model.reviewing, { ...ctx, kind: "review" }, "review")}
    </div>
  </section>

  ${deferredGroup(deferred, ctx)}

  ${
    model.team.length
      ? `<details class="group team">
    <summary><h2 class="group-title">Team queue <span>${model.team.length}</span></h2><span class="hint">Requested from one of your teams, not from you directly</span></summary>
    <ul class="rows">${model.team.map((c) => teamRow(c, ctx)).join("\n")}</ul>
  </details>`
      : ""
  }
</main>

${AGENT_DIALOG}
${deferMenu(config)}

<footer class="legend">
  <span><span class="av av-sm st-approved demo"></span>approved</span>
  <span><span class="av av-sm st-changes_requested demo"></span>changes requested</span>
  <span><span class="av av-sm st-commented demo"></span>commented</span>
  <span><span class="av av-sm st-requested demo"></span>requested</span>
  <span class="spacer"></span>
  <span>Click a PR number or Jira key to copy it · ✦ sends the PR's issues to an agent · ${TIMER_ICON} defers it · click anywhere else to open the PR · <kbd>r</kbd> refresh</span>
</footer>
</body>
</html>
`;
}

const CLIENT_JS = `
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
  if (!("Notification" in window)) return;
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
const agentNote = document.getElementById("agent-note");
const AGENT_HINT = agentNote.textContent;
let agentPr = null;

const chosenAgent = () => (localStorage.getItem(AGENT_KEY) === "codex" ? "codex" : "claude");
const agentModelLabel = (agent) => document.querySelector('[data-agent-choice="' + agent + '"]').dataset.model;

function paintAgent() {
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
agentText.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) sendAgent();
});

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
bell.addEventListener("click", toggleBell);
addForm.addEventListener("submit", addPr);
document.addEventListener("keydown", (e) => {
  const typing = e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement;
  if (e.key === "Escape" && !deferMenu.hidden) closeDeferMenu();
  if (e.key === "r" && !e.metaKey && !e.ctrlKey && !e.altKey && !typing && !agentDialog.open) refreshNow();
});
setInterval(paint, 5000);
restoreGroups();
scheduleWake();
paintBell();
paintAgent();
connect();
paint();
`;

export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  `script-src 'sha256-${createHash("sha256").update(CLIENT_JS).digest("base64")}'`,
  "style-src 'unsafe-inline'",
  "img-src https: data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");

const CSS = `
:root {
  color-scheme: dark light;
  --bg: #0f0e15;
  --bg2: #15131d;
  --panel: #17151f;
  --card: #211e2e;
  --card-hi: #2a263b;
  --line: #3b3652;
  --text: #f7f5ff;
  --muted: #bdb7d6;
  --faint: #8e88aa;
  --ok: #7ee2a8;
  --bad: #ff7a90;
  --warn: #ffc56b;
  --info: #8fb4ff;
  --violet: #d8adff;
  --glow-a: 9%;
  --glow-b: 7%;
  --mono: "JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace;
  --sans: "Inter", ui-sans-serif, -apple-system, "SF Pro Text", system-ui, sans-serif;
}
@media (prefers-color-scheme: light) {
  :root {
    --bg: #f5f3fb; --bg2: #ece8f7; --panel: #ffffffaa; --card: #ffffff; --card-hi: #faf8ff;
    --line: #dcd6ee; --text: #221d36; --muted: #6a6386; --faint: #a39dbb;
    --ok: #1f9d5c; --bad: #d63a57; --warn: #c27a00; --info: #3b6ee0; --violet: #8b4fd1;
    --glow-a: 18%; --glow-b: 14%;
  }
}
* { box-sizing: border-box; }
html { background: var(--bg); }
body {
  margin: 0; color: var(--text); font: 14px/1.4 var(--sans);
  background:
    radial-gradient(1200px 600px at 10% -10%, color-mix(in srgb, var(--violet) var(--glow-a), transparent), transparent 60%),
    radial-gradient(900px 500px at 100% 0%, color-mix(in srgb, var(--info) var(--glow-b), transparent), transparent 60%),
    var(--bg);
  background-attachment: fixed;
  min-height: 100vh;
}
a { color: inherit; text-decoration: none; }
.spacer { flex: 1; }
.copy {
  all: unset; position: relative; z-index: 2; cursor: copy; display: inline-flex; align-items: center;
  border-radius: 6px; outline: 1px dashed transparent; outline-offset: 2px;
  transition: outline-color .12s, background .12s, color .12s;
}
.copy::after {
  content: "⧉"; display: inline-block; overflow: hidden; width: 0; opacity: 0; margin-left: 0;
  font: 600 11px var(--sans); color: var(--muted); transition: width .12s, opacity .12s, margin .12s;
}
.copy:hover, .copy:focus-visible { outline-color: var(--muted); }
.copy:hover::after, .copy:focus-visible::after, .copy.copied::after { width: 11px; opacity: 1; margin-left: 4px; }
.copy.copied { outline-color: var(--ok); }
.copy.copied::after { content: "✓"; color: var(--ok); }
.go { display: inline-block; margin-left: 6px; opacity: 0; transform: translate(-3px, 2px); color: var(--muted); transition: opacity .12s, transform .12s; }
.card:hover .go, .row:hover .go { opacity: 1; transform: none; }
.card:has(.copy:hover) .go, .row:has(.copy:hover) .go, .card:has(.jira-go:hover) .go { opacity: 0; }
.toast {
  position: fixed; left: 50%; bottom: 28px; z-index: 50; transform: translate(-50%, 16px); opacity: 0; pointer-events: none;
  padding: 8px 16px; border-radius: 999px; font: 600 13px var(--sans); color: var(--bg);
  background: var(--text); box-shadow: 0 10px 30px #0006; transition: opacity .18s, transform .18s;
}
.toast b { font-family: var(--mono); }
.toast.show { opacity: 1; transform: translate(-50%, 0); }
.toast.error { background: var(--bad); }
.add-pr { display: flex; align-items: center; gap: 6px; }
.add-pr input {
  width: 270px; padding: 6px 12px; border-radius: 999px; font: 12px var(--mono); color: var(--text);
  background: var(--panel); border: 1px solid var(--line); outline: none;
}
.add-pr input:focus { border-color: var(--violet); }
.add-pr input::placeholder { color: var(--faint); font-family: var(--sans); }
.add-pr button {
  padding: 6px 12px; border-radius: 999px; font: 600 12px var(--sans); cursor: pointer;
  color: var(--violet); background: none; border: 1px solid var(--violet);
}
.add-pr button:hover { background: color-mix(in srgb, var(--violet) 16%, transparent); }
.add-pr.busy button { opacity: .5; pointer-events: none; }

.masthead {
  display: flex; align-items: center; gap: 16px; padding: 22px 32px;
  position: sticky; top: 0; z-index: 10;
  background: color-mix(in srgb, var(--bg) 78%, transparent);
  backdrop-filter: blur(14px) saturate(1.4);
  border-bottom: 1px solid var(--line);
}
.masthead .me { width: 44px; height: 44px; border-radius: 50%; box-shadow: 0 0 0 2px var(--violet), 0 0 24px color-mix(in srgb, var(--violet) 50%, transparent); }
.masthead h1 { margin: 0; font-size: 20px; letter-spacing: -0.02em; }
.masthead .sub { margin: 2px 0 0; color: var(--muted); font-size: 12px; }
.status { display: inline-flex; align-items: center; gap: 6px; }
.status i { width: 7px; height: 7px; border-radius: 50%; background: var(--faint); }
.status.live i { background: var(--ok); box-shadow: 0 0 6px var(--ok); }
.status.busy i { background: var(--warn); animation: pulse 1s ease-in-out infinite; }
.status.err i, .status.off i { background: var(--bad); }
.status.err, .status.off { color: var(--bad); }
.refresh {
  margin-left: 8px; font: 600 13px var(--sans); color: var(--muted); background: none; cursor: pointer;
  border: 1px solid var(--line); border-radius: 999px; width: 22px; height: 22px; line-height: 1; padding: 0;
  transition: color .15s, border-color .15s, transform .4s;
}
.refresh:hover { color: var(--text); border-color: var(--muted); transform: rotate(90deg); }
.refresh:disabled { opacity: .5; animation: spin 1s linear infinite; }
.bell { margin-left: 4px; font-size: 11px; filter: grayscale(1); opacity: .6; }
.bell.on { filter: none; opacity: 1; }
.bell:hover { transform: none; }
@keyframes spin { to { transform: rotate(360deg); } }
::view-transition-old(root), ::view-transition-new(root) { animation-duration: .25s; }
.stats { display: flex; gap: 10px; flex-wrap: wrap; }
.stat {
  display: flex; align-items: baseline; gap: 6px; padding: 6px 12px; border-radius: 999px;
  background: var(--panel); border: 1px solid var(--line); color: var(--muted); font-size: 12px;
}
.stat b { font: 700 16px var(--mono); color: var(--text); }
.stat-todo:not(.zero) { border-color: var(--violet); } .stat-todo:not(.zero) b { color: var(--violet); }
.stat-rereview:not(.zero) { border-color: var(--warn); } .stat-rereview:not(.zero) b { color: var(--warn); }
.stat-attention:not(.zero) { border-color: var(--bad); } .stat-attention:not(.zero) b { color: var(--bad); }
.stat-approved:not(.zero) { border-color: var(--ok); } .stat-approved:not(.zero) b { color: var(--ok); }
.stat.zero { opacity: .55; }

main { padding: 8px 32px 40px; display: grid; gap: 28px; }
.group-title {
  font-size: 13px; text-transform: uppercase; letter-spacing: .14em; color: var(--muted);
  margin: 18px 0 12px; display: inline-flex; align-items: center; gap: 8px;
}
.group-title span, .pill span { font: 600 11px var(--mono); padding: 1px 7px; border-radius: 999px; background: var(--line); color: var(--text); letter-spacing: 0; }

.lane { border-left: 3px solid var(--lane); padding-left: 16px; margin-bottom: 22px; }
.pill {
  display: inline-flex; align-items: center; gap: 8px; margin: 0 0 12px; padding: 4px 14px;
  border-radius: 999px; font-size: 13px; font-weight: 700; color: #1a1726;
  background: var(--lane); box-shadow: 0 4px 18px color-mix(in srgb, var(--lane) 35%, transparent);
}
.pill span { background: #0002; color: #1a1726; }

.board { display: grid; gap: 14px; align-items: start; }
.cols-4 { grid-template-columns: repeat(4, minmax(0, 1fr)); }
.cols-3 { grid-template-columns: repeat(3, minmax(0, 1fr)); }
@media (max-width: 1300px) { .cols-4 { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
@media (max-width: 900px) { .cols-4, .cols-3 { grid-template-columns: 1fr; } main, .masthead { padding-inline: 16px; } }

.col {
  --tone: var(--muted);
  background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 10px;
  display: grid; gap: 10px; min-height: 84px;
  border-top: 3px solid var(--tone);
}
.col-draft { --tone: var(--faint); }
.col-review { --tone: var(--info); }
.col-attention { --tone: var(--bad); }
.col-approved { --tone: var(--ok); }
.col-todo { --tone: var(--violet); }
.col-rereview { --tone: var(--warn); }
.col-done { --tone: var(--ok); }
.col > header { display: flex; align-items: baseline; gap: 8px; padding: 2px 4px; }
.col h3 { margin: 0; font-size: 13px; color: var(--tone); letter-spacing: .02em; }
.col .count { font: 600 11px var(--mono); color: var(--muted); }
.col .hint { margin-left: auto; color: var(--faint); font-size: 11px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.col-draft .card { opacity: .72; }
@media (prefers-color-scheme: dark) { .col-draft .card { opacity: .88; } }
.empty { color: var(--faint); font-size: 12px; text-align: center; padding: 14px; border: 1px dashed var(--line); border-radius: 12px; }
.empty.big { padding: 32px; font-size: 14px; }

.card {
  position: relative; background: var(--card); border: 1px solid var(--line); border-radius: 12px;
  padding: 10px 12px; display: grid; gap: 8px;
  transition: transform .12s ease, background .12s ease, box-shadow .12s ease, border-color .12s;
}
.card:hover { transform: translateY(-2px); background: var(--card-hi); border-color: color-mix(in srgb, var(--tone) 60%, var(--line)); box-shadow: 0 10px 28px #0005; opacity: 1; }
.card.is-failing { box-shadow: inset 3px 0 0 var(--bad); }
.card .title::after { content: ""; position: absolute; inset: 0; border-radius: inherit; z-index: 1; }
.card .title { font-weight: 600; font-size: 14px; line-height: 1.35; }
.card:hover .title { color: #fff; }
@media (prefers-color-scheme: light) { .card:hover .title { color: #000; } }
.card:has(.copy:hover, .jira-go:hover) { transform: none; box-shadow: none; }
.card:has(.copy:hover, .jira-go:hover) .title { color: var(--text); }

.top { display: flex; align-items: center; gap: 8px; }
.num { font: 700 17px var(--mono); letter-spacing: -0.02em; color: var(--text); padding: 0 4px; margin-left: -4px; border-radius: 6px; }
.num::before { content: "#"; color: var(--faint); font-weight: 500; user-select: none; -webkit-user-select: none; }
.num:hover { background: var(--line); }
.jira-wrap { display: inline-flex; align-items: center; position: relative; z-index: 2; }
.jira {
  display: inline-flex; align-items: center; gap: 2px; font: 600 12px var(--mono);
  color: var(--violet); background: color-mix(in srgb, var(--violet) 14%, transparent);
  border: 1px solid color-mix(in srgb, var(--violet) 35%, transparent);
  padding: 1px 7px; border-radius: 6px;
}
.jira-go { position: relative; z-index: 2; opacity: .6; padding-left: 3px; }
.jira-go:hover { opacity: 1; }
.repo { font: 11px var(--mono); color: var(--faint); }
.ci { width: 9px; height: 9px; border-radius: 50%; flex: none; }
.ci-pass { background: var(--ok); box-shadow: 0 0 8px var(--ok); }
.ci-fail { background: var(--bad); box-shadow: 0 0 8px var(--bad); }
.ci-pending { background: var(--warn); animation: pulse 1.6s ease-in-out infinite; }
@keyframes pulse { 50% { opacity: .3; } }
.tag {
  display: inline-block; font: 600 10px var(--mono); text-transform: uppercase; letter-spacing: .06em;
  color: var(--muted); border: 1px solid var(--line); border-radius: 4px; padding: 0 4px; margin-right: 6px;
  vertical-align: 2px;
}

.people { display: flex; align-items: center; gap: 6px; min-height: 30px; flex-wrap: wrap; }
.arrow { color: var(--faint); font-size: 12px; }
.stack-av { display: inline-flex; align-items: center; }
.stack-av .av + .av { margin-left: -6px; }
.stack-av .av:hover { z-index: 3; transform: scale(1.15); }

.av { position: relative; z-index: 2; display: inline-block; border-radius: 50%; flex: none; transition: transform .1s; --ring: var(--line); }
.av img { display: block; width: 100%; height: 100%; border-radius: 50%; box-shadow: 0 0 0 2px var(--card), 0 0 0 4px var(--ring); background: var(--line); }
.av-lg { width: 30px; height: 30px; }
.av-md { width: 26px; height: 26px; }
.av-sm { width: 18px; height: 18px; }
.av.bot { filter: grayscale(.8); opacity: .65; }
.av::after {
  position: absolute; right: -5px; bottom: -4px; width: 13px; height: 13px; border-radius: 50%;
  font: 700 9px/13px var(--sans); text-align: center; color: #12101a; background: var(--ring);
  box-shadow: 0 0 0 2px var(--card);
}
.av-sm::after { display: none; }
.st-approved { --ring: var(--ok); } .st-approved::after { content: "✓"; }
.st-changes_requested { --ring: var(--bad); } .st-changes_requested::after { content: "±"; }
.st-commented { --ring: var(--muted); } .st-commented::after { content: "…"; }
.st-dismissed { --ring: var(--faint); }
.st-requested { --ring: transparent; } .st-requested img { box-shadow: 0 0 0 2px var(--card); outline: 2px dashed var(--warn); outline-offset: 2px; }
.st-requested::after { content: "?"; background: var(--warn); }
.av.rerequested img { outline: 2px dashed var(--warn); outline-offset: 3px; }
.av.demo { background: var(--line); vertical-align: -4px; margin-right: 6px; box-shadow: 0 0 0 2px var(--ring); }
.av.st-requested.demo { box-shadow: none; outline: 2px dashed var(--warn); }
.team-chip { font: 11px var(--mono); color: var(--warn); border: 1px dashed color-mix(in srgb, var(--warn) 60%, transparent); border-radius: 999px; padding: 0 7px; }

.sums { display: inline-flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end; }
.sum { font-size: 11px; font-weight: 600; padding: 1px 7px; border-radius: 999px; background: var(--line); color: var(--muted); }
.sum.ok { color: var(--ok); background: color-mix(in srgb, var(--ok) 14%, transparent); }
.sum.bad { color: var(--bad); background: color-mix(in srgb, var(--bad) 14%, transparent); }
.sum.wait { color: var(--warn); background: color-mix(in srgb, var(--warn) 12%, transparent); }
.sum.none { background: transparent; color: var(--faint); font-weight: 500; font-style: italic; }

.mine-st {
  display: flex; align-items: center; gap: 7px; font-size: 12px; padding: 5px 8px; border-radius: 8px;
  background: color-mix(in srgb, var(--mt, var(--muted)) 12%, transparent);
  border: 1px solid color-mix(in srgb, var(--mt, var(--muted)) 30%, transparent);
}
.mine-st b { color: var(--mt, var(--text)); font-weight: 650; }
.mine-st i { color: var(--muted); font-style: normal; }
.mine-st em { margin-left: auto; font-style: normal; font-weight: 700; font-size: 11px; color: var(--warn); }
.mine-st .me-mini { width: 16px; height: 16px; border-radius: 50%; }
.mine-st.todo { --mt: var(--violet); }
.mine-st.rereview { --mt: var(--warn); }
.mine-st.st-approved { --mt: var(--ok); }
.mine-st.st-changes_requested { --mt: var(--bad); }
.mine-st.st-commented, .mine-st.st-dismissed { --mt: var(--info); }

.meta { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; font-size: 11px; color: var(--faint); }
.diff b { font: 600 11px var(--mono); margin-right: 4px; }
.add { color: var(--ok); } .del { color: var(--bad); }
.threads { color: var(--warn); font-weight: 600; }
.stack { font-family: var(--mono); color: var(--info); }
.conflict { color: var(--bad); font-weight: 700; text-transform: uppercase; letter-spacing: .05em; }
.ready { color: var(--ok); font-weight: 700; text-transform: uppercase; letter-spacing: .05em; }
.label {
  font-size: 10px; padding: 0 6px; border-radius: 999px; color: var(--text);
  border: 1px solid color-mix(in srgb, var(--lc) 60%, transparent);
  background: color-mix(in srgb, var(--lc) 16%, transparent);
}

details.group summary { list-style: none; cursor: pointer; display: flex; align-items: baseline; gap: 12px; }
details.group summary::-webkit-details-marker { display: none; }
details.group summary .group-title::before { content: "▸"; transition: transform .15s; display: inline-block; }
details.group[open] summary .group-title::before { transform: rotate(90deg); }
details.group .hint { color: var(--faint); font-size: 12px; }
.deferred-cards { --tone: var(--faint); display: grid; gap: 10px; grid-template-columns: repeat(auto-fill, minmax(260px, 1fr)); align-items: start; }
.deferred .card { filter: grayscale(1); opacity: .5; }
.deferred .card:hover, .deferred .card:focus-within { filter: none; opacity: 1; }
.back-in { color: var(--faint); }
.rows { list-style: none; margin: 0; padding: 0; display: grid; gap: 4px; }
.row {
  display: flex; align-items: center; gap: 10px; padding: 7px 12px; border-radius: 10px;
  background: var(--panel); border: 1px solid transparent; position: relative;
}
.row:hover { border-color: var(--line); background: var(--card); }
.row .num { font-size: 14px; min-width: 70px; }
.row .title { font-size: 13px; color: var(--muted); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; flex: 0 1 auto; }
.row .title::after { content: ""; position: absolute; inset: 0; z-index: 1; }
.row:hover .title { color: var(--text); }
.row:has(.copy:hover) { border-color: transparent; background: var(--panel); }
.row:has(.copy:hover) .title { color: var(--muted); }
.row .when { font-size: 11px; color: var(--faint); min-width: 56px; text-align: right; }

.legend kbd { font: 600 11px var(--mono); padding: 0 5px; border: 1px solid var(--line); border-radius: 4px; }
.legend {
  display: flex; flex-wrap: wrap; gap: 18px; align-items: center; padding: 16px 32px 28px;
  color: var(--faint); font-size: 12px; border-top: 1px solid var(--line);
}

.agent-go, .defer-go {
  all: unset; position: relative; z-index: 2; cursor: pointer; display: inline-grid; place-items: center;
  width: 20px; height: 20px; border-radius: 6px; font-size: 12px; color: var(--violet);
  transition: background .12s, color .12s, transform .12s;
}
.agent-go:hover, .agent-go:focus-visible { background: color-mix(in srgb, var(--violet) 20%, transparent); transform: scale(1.15); }
.defer-go { font-size: 13px; color: var(--faint); }
.timer { width: 13px; height: 13px; fill: none; stroke: currentColor; stroke-width: 1.6; stroke-linecap: round; vertical-align: -2px; }
.defer-go:hover, .defer-go:focus-visible { color: var(--text); background: color-mix(in srgb, var(--faint) 22%, transparent); transform: scale(1.15); }
.card:has(.agent-go:hover, .defer-go:hover) { transform: none; box-shadow: none; }
.card:has(.agent-go:hover, .defer-go:hover) .go { opacity: 0; }
.defer-menu {
  position: absolute; z-index: 20; display: grid; gap: 2px; min-width: 130px; padding: 6px;
  background: var(--card); border: 1px solid var(--line); border-radius: 12px; box-shadow: 0 14px 40px #0008;
}
.defer-menu[hidden] { display: none; }
.defer-menu span { padding: 2px 10px 4px; font-size: 11px; color: var(--faint); text-transform: uppercase; letter-spacing: .08em; }
.defer-menu button { all: unset; cursor: pointer; padding: 5px 10px; border-radius: 8px; font: 13px var(--sans); color: var(--text); }
.defer-menu button:hover, .defer-menu button:focus-visible { background: color-mix(in srgb, var(--violet) 18%, transparent); }
.defer-menu button.default { font-weight: 700; }
.agent-pick {
  display: inline-flex; align-items: center; gap: 2px; margin-left: 10px; padding: 1px 2px 1px 7px; vertical-align: 1px;
  border: 1px solid var(--line); border-radius: 999px; color: var(--violet); font-size: 11px;
}
.agent-pick button {
  all: unset; cursor: pointer; padding: 1px 8px; border-radius: 999px; font: 600 11px var(--sans); color: var(--muted);
}
.agent-pick button:hover { color: var(--text); }
.agent-pick button.on { background: var(--violet); color: var(--bg); }
.agent-dialog {
  width: min(820px, 94vw); padding: 0; border: 1px solid var(--line); border-radius: 16px;
  color: var(--text); background: var(--card); box-shadow: 0 24px 70px #0009;
}
.agent-dialog::backdrop { background: #0009; backdrop-filter: blur(3px); }
.agent-dialog header, .agent-dialog footer { display: flex; align-items: center; gap: 10px; padding: 12px 16px; }
.agent-dialog header b { font-size: 15px; }
.agent-pr, .agent-model { font: 12px var(--mono); color: var(--muted); }
.agent-dialog textarea {
  display: block; width: 100%; height: min(62vh, 560px); margin: 0; padding: 14px 16px; resize: vertical; outline: none;
  border: 0; border-block: 1px solid var(--line); font: 12px/1.55 var(--mono); color: var(--text); background: var(--bg2);
}
.agent-dialog textarea:read-only { color: var(--muted); }
.agent-note { font-size: 12px; color: var(--faint); }
.agent-note.error { color: var(--bad); font-weight: 600; }
.agent-dialog footer button {
  padding: 6px 16px; border-radius: 999px; font: 600 13px var(--sans); cursor: pointer;
  color: var(--muted); background: none; border: 1px solid var(--line);
}
.agent-dialog footer button.primary { color: var(--bg); background: var(--violet); border-color: var(--violet); }
.agent-dialog footer button:disabled { opacity: .45; cursor: default; }
`;
