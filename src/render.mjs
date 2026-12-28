import { DEFAULT_AGENT_MODELS } from "./agent.mjs";
import { DEFAULT_DEFER_DAYS, deferPresets } from "./defer.mjs";
import { prKey } from "./events.mjs";
import { relativeTime, RULE_KEYS, timeUntil } from "./model.mjs";
import { boardRows, enabled } from "./settings.mjs";

export const esc = (s) =>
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

const COLUMN_NAMES = Object.fromEntries([...MINE_COLUMNS, ...REVIEW_COLUMNS].map((col) => [col.id, col.name]));

const STATE_LABEL = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "requested changes",
  COMMENTED: "commented",
  DISMISSED: "review dismissed",
};

const LANE_COLORS = ["#c792ea", "#f78c6c", "#82aaff", "#ffcb6b", "#c3e88d", "#89ddff"];

export function laneColor(config, name, i) {
  return config.lanes?.find((l) => l.name === name)?.color ?? LANE_COLORS[i % LANE_COLORS.length];
}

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

const HOT_PRIORITY = /highest|high|critical|blocker/i;

function jiraPeek(key, issue) {
  if (!issue) {
    return `<button type="button" class="copy jira peek" data-jira="${esc(key)}" title="Show ${esc(key)} (⌥-click copies)">${esc(key)}</button>`;
  }
  const icon = issue.typeIcon
    ? `<img class="jira-icon" src="${esc(issue.typeIcon)}" alt="" referrerpolicy="no-referrer">`
    : `<i class="jira-dot" aria-hidden="true"></i>`;
  const hot = issue.priorityIcon && HOT_PRIORITY.test(issue.priority ?? "")
    ? `<img class="jira-icon" src="${esc(issue.priorityIcon)}" alt="${esc(issue.priority)} priority" referrerpolicy="no-referrer">`
    : "";
  const tip = `${issue.type ?? "Issue"}${issue.status ? ` · ${issue.status.name}` : ""}: ${issue.summary} (⌥-click copies)`;
  return `<button type="button" class="copy jira peek tone-${esc(issue.tone)}" data-jira="${esc(key)}" title="${esc(tip)}">${icon}${esc(key)}${hot}</button>`;
}

const COMMENT_ICON = `<svg class="comment-icon" viewBox="0 0 16 16" aria-hidden="true"><path d="M2.75 3.25h10.5v7.5H7.5l-3 2.5v-2.5H2.75z"/></svg>`;

function commentsTip(comments, now) {
  const count = `${comments.count} comment${comments.count === 1 ? "" : "s"}`;
  const latest = comments.latestAt ? `, latest${comments.latestBy ? ` by ${comments.latestBy}` : ""} ${relativeTime(comments.latestAt, now)}` : "";
  return `${count}${latest}${comments.url ? ". Open in Jira" : ""}`;
}

function jiraComments(issue, now) {
  const comments = issue?.comments;
  if (!comments) return "";
  const inner = `${COMMENT_ICON}${comments.count}`;
  const tip = esc(commentsTip(comments, now));
  return comments.url
    ? `<a class="jira-comments" href="${esc(comments.url)}" target="jira:${esc(issue.key)}" title="${tip}">${inner}</a>`
    : `<span class="jira-comments" title="${tip}">${inner}</span>`;
}

function jiraChip(key, { config, jiraIssue = () => null, now }) {
  if (!key || !enabled(config, "jira")) return "";
  const link = config.jiraBaseUrl
    ? `<a class="jira-go" href="${esc(config.jiraBaseUrl.replace(/\/$/, ""))}/browse/${esc(key)}" target="jira:${esc(key)}" title="Open in Jira">↗</a>`
    : "";
  if (!jiraPreviewOn(config)) {
    return `<span class="jira-wrap"><button type="button" class="copy jira" data-copy="${esc(key)}" title="Copy ${esc(key)}">${esc(key)}</button>${link}</span>`;
  }
  const issue = jiraIssue(key);
  return `<span class="jira-wrap">${jiraPeek(key, issue)}${link}${jiraComments(issue, now)}</span>`;
}

const JIRA_POPOVER = `<div id="jira-pop" class="jira-pop" role="dialog" aria-labelledby="jira-summary" hidden>
  <header><button type="button" id="jira-key" class="copy jira" data-copy="" title="Copy key"></button><a id="jira-open" class="jira-open" title="Open in Jira" hidden>Open in Jira ↗</a><a id="jira-comments" class="jira-comments" hidden>${COMMENT_ICON}<span></span></a><span class="spacer"></span><button type="button" id="jira-close" class="jira-close" title="Close (Esc)" aria-label="Close">✕</button></header>
  <div id="jira-body" class="jira-body"></div>
</div>`;

export function jiraPreviewOn(config) {
  return enabled(config, "jira") && enabled(config, "jiraPreview");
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
  <footer><span id="agent-note" class="agent-note">Edit the prompt if you like. ⌘↵ sends.</span><span class="spacer"></span><button type="button" id="agent-cancel">Cancel</button><button type="button" id="agent-copy">Copy prompt</button><button type="button" id="agent-send" class="primary">Send</button></footer>
</dialog>`;

const STACK_LINKS = `<svg class="stack-links" aria-hidden="true"><defs><marker id="stack-head" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L8 4L0 8z"/></marker></defs><g></g></svg>`;

const GRIP_ICON = `<svg class="grip" viewBox="0 0 10 16" aria-hidden="true"><circle cx="3" cy="3" r="1.4"/><circle cx="7" cy="3" r="1.4"/><circle cx="3" cy="8" r="1.4"/><circle cx="7" cy="8" r="1.4"/><circle cx="3" cy="13" r="1.4"/><circle cx="7" cy="13" r="1.4"/></svg>`;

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

function card(c, ctx) {
  const { config, viewer, kind, until, now, isUnderBase = false, isInCustomRow = false } = ctx;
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
    isInCustomRow ? `<span class="col-chip">${esc(COLUMN_NAMES[c.column])}</span>` : "",
    until ? backIn(until, now) : "",
    `<span class="diff"><b class="add">+${pr.additions}</b><b class="del">−${pr.deletions}</b></span>`,
    `<span>${esc(relativeTime(pr.updatedAt))}</span>`,
    pr.headRefName ? `<button type="button" class="copy branch" data-copy="${esc(pr.headRefName)}" title="Copy branch ${esc(pr.headRefName)}">${esc(pr.headRefName)}</button>` : "",
    c.unresolved ? `<span class="threads" title="Unresolved review threads">● ${c.unresolved} open</span>` : "",
    c.stackedOn ? `<span class="stack" title="Base branch ${esc(pr.baseRefName)}">⤷ on #${c.stackedOn}</span>` : "",
    pr.mergeable === "CONFLICTING" ? `<span class="conflict">conflicts</span>` : "",
    kind === "mine" && c.ready ? `<span class="ready" title="Approved, CI green, mergeable">ready to merge</span>` : "",
  ]
    .filter(Boolean)
    .join("");

  const stackedOn = c.stackedOn ? ` data-stacked-on="${esc(stackBaseKey(c))}"` : "";
  const isDraggable = !until && enabled(config, "customRows");
  const drag = isDraggable ? ` draggable="true" data-home="${kind === "mine" ? "mine" : "reviewing"}"` : "";
  const classes = ["card", c.ci === "fail" && "is-failing", isUnderBase && "under-base", isInCustomRow && `col-${c.column}`].filter(Boolean).join(" ");
  return `<article class="${classes}" data-pr="${esc(prKey(pr))}"${stackedOn}${drag}>
  <div class="top">
    <button type="button" class="copy num" data-copy="${pr.number}" title="Copy PR number">${pr.number}</button>
    ${jiraChip(title.jira, ctx)}
    <span class="spacer"></span>
    <span class="repo">${esc(pr.repository.name)}</span>
    ${ci}
    ${kind === "mine" && needsAgent(c) && enabled(config, "sendToAgent") ? agentButton(pr) : ""}
    ${enabled(config, "defer") ? (until ? undeferButton(pr) : deferButton(pr)) : ""}
  </div>
  <a class="title" href="${esc(pr.url)}" target="${esc(tabName(pr))}"${isDraggable ? ' draggable="false"' : ""}>${tags}${esc(title.text)}<span class="go" aria-hidden="true">↗</span></a>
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

function stackBaseKey(prCard) {
  return prCard.stackedOn ? prKey({ repository: prCard.pr.repository, number: prCard.stackedOn }) : null;
}

function stackRoot(prCard, byKey) {
  const chain = new Set([prCard]);
  let root = prCard;
  for (;;) {
    const base = byKey.get(stackBaseKey(root));
    if (!base || chain.has(base)) return root;
    chain.add(base);
    root = base;
  }
}

function stackOrder(cards) {
  const byKey = new Map(cards.map((prCard) => [prKey(prCard.pr), prCard]));
  const dependents = new Map();
  for (const prCard of cards) {
    const base = byKey.get(stackBaseKey(prCard));
    if (base) dependents.set(base, [...(dependents.get(base) ?? []), prCard]);
  }
  const ordered = new Set();
  const place = (prCard) => {
    if (ordered.has(prCard)) return;
    ordered.add(prCard);
    for (const dependent of dependents.get(prCard) ?? []) place(dependent);
  };
  for (const prCard of cards) place(stackRoot(prCard, byKey));
  return [...ordered];
}

function column(col, cards, ctx, tone) {
  const showsStacks = enabled(ctx.config, "stackArrows");
  const isUnderBase = (prCard, index) => showsStacks && index > 0 && stackBaseKey(prCard) === prKey(cards[index - 1].pr);
  const body = cards.length
    ? cards.map((prCard, index) => card(prCard, { ...ctx, isUnderBase: isUnderBase(prCard, index) })).join("\n")
    : `<div class="empty">nothing here</div>`;
  return `<section class="col col-${col.id} tone-${tone}">
  <header><h3>${esc(col.name)}</h3><span class="count">${cards.length}</span><span class="hint">${esc(col.hint)}</span></header>
  ${body}
</section>`;
}

function board(columns, cards, ctx, tone) {
  const order = enabled(ctx.config, "stackArrows") ? stackOrder : (columnCards) => columnCards;
  return `<div class="board cols-${columns.length}">${columns
    .map((col) => column(col, order(cards.filter((c) => c.column === col.id)), ctx, tone))
    .join("\n")}</div>`;
}

function teamRow(c, ctx) {
  const { pr, title } = c;
  return `<li class="row" data-pr="${esc(prKey(pr))}">
  <button type="button" class="copy num" data-copy="${pr.number}" title="Copy PR number">${pr.number}</button>
  ${jiraChip(title.jira, ctx)}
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
  return `<details class="group deferred" data-row="deferred" data-wake="${esc(deferred[0].until)}">
    <summary>${groupTitle("deferred", "Deferred", deferred.length, ctx.config)}<span class="hint">Back on the board when their time is up</span></summary>
    <div class="deferred-cards">${cards.join("\n")}</div>
  </details>`;
}

function groupTitle(id, label, count, config) {
  const isDraggable = enabled(config, "customRows");
  const drag = isDraggable ? ` draggable="true" data-drag-row="${esc(id)}" title="Drag to move this row"` : "";
  return `<h2 class="group-title"${drag}>${isDraggable ? GRIP_ICON : ""}${label} <span>${count}</span></h2>`;
}

function laneBoards(model, ctx) {
  return model.laneNames
    .map((name, i) => ({ name, color: laneColor(ctx.config, name, i), cards: model.mine.filter((c) => c.lane === name) }))
    .filter((l) => l.cards.length)
    .map(
      (l) => `<div class="lane" style="--lane:${l.color}">
  <h2 class="pill">${esc(l.name)} <span>${l.cards.length}</span></h2>
  ${board(MINE_COLUMNS, l.cards, { ...ctx, kind: "mine" }, "mine")}
</div>`,
    )
    .join("\n");
}

function placedCards(model, kind) {
  return [...(model.rows?.values() ?? [])].flat().filter((entry) => entry.kind === kind);
}

function emptyMineText(model) {
  const isDeferred = (model.deferred ?? []).some((entry) => entry.kind === "mine");
  const elsewhere = [isDeferred && "deferred", placedCards(model, "mine").length && "in other rows"].filter(Boolean);
  return elsewhere.length ? `All your open PRs are ${elsewhere.join(" or ")}.` : "No open PRs. Go write some code.";
}

function mineGroup(model, ctx) {
  return `<section class="group mine" data-row="mine">
    ${enabled(ctx.config, "stackArrows") && model.mine.some((c) => c.stackedOn) ? STACK_LINKS : ""}
    ${groupTitle("mine", "Mine", model.mine.length, ctx.config)}
    ${laneBoards(model, ctx) || `<div class="empty big">${emptyMineText(model)}</div>`}
  </section>`;
}

function reviewingGroup(model, ctx) {
  return `<section class="group reviewing" data-row="reviewing">
    ${groupTitle("reviewing", "Reviewing", model.reviewing.length, ctx.config)}
    <div class="lane" style="--lane:#82aaff">
      ${board(REVIEW_COLUMNS, model.reviewing, { ...ctx, kind: "review" }, "review")}
    </div>
  </section>`;
}

function teamGroup(team, ctx) {
  if (!team.length) return "";
  return `<details class="group team" data-row="team">
    <summary>${groupTitle("team", "Team queue", team.length, ctx.config)}<span class="hint">Requested from one of your teams, not from you directly</span></summary>
    <ul class="rows">${team.map((c) => teamRow(c, ctx)).join("\n")}</ul>
  </details>`;
}

const FILTER_LABELS = { branch: "branch has", label: "label", base: "base has", author: "author", repo: "repo has" };

function filterHint(row) {
  const filters = RULE_KEYS.filter((key) => row[key]).map((key) => `${FILTER_LABELS[key]} ${row[key]}`);
  return filters.length ? `Filter: ${filters.join(" or ")}` : "";
}

function customGroup(row, entries, ctx) {
  const cards = entries.map(({ card: prCard, kind }) => card(prCard, { ...ctx, kind, isInCustomRow: true }));
  const body = cards.length ? `<div class="row-cards">${cards.join("\n")}</div>` : `<div class="empty">Drag cards here</div>`;
  return `<details class="group custom" data-row="${esc(row.name)}" open>
    <summary>${groupTitle(row.name, esc(row.name), entries.length, ctx.config)}<span class="hint">${esc(filterHint(row))}</span></summary>
    ${body}
  </details>`;
}

function groups(model, ctx) {
  const builtins = {
    mine: () => mineGroup(model, ctx),
    reviewing: () => reviewingGroup(model, ctx),
    deferred: () => deferredGroup(model.deferred ?? [], ctx),
    team: () => teamGroup(model.team, ctx),
  };
  const isShown = (row) => typeof row === "string" || enabled(ctx.config, "customRows");
  return boardRows(ctx.config)
    .filter(isShown)
    .map((row) => (typeof row === "string" ? builtins[row]() : customGroup(row, model.rows?.get(row.name) ?? [], ctx)))
    .join("\n\n");
}

function boardCounts(model) {
  const reviewing = [...model.reviewing, ...placedCards(model, "review").map((entry) => entry.card)];
  const mine = [...model.mine, ...placedCards(model, "mine").map((entry) => entry.card)];
  const count = (cards, column) => cards.filter((c) => c.column === column).length;
  return {
    todo: count(reviewing, "todo"),
    rereview: count(reviewing, "rereview"),
    attention: count(mine, "attention"),
    approved: count(mine, "approved"),
  };
}

export function favicon(pending = 0) {
  const badge =
    pending > 0
      ? `<circle cx="50" cy="14" r="12" fill="#ff7a90" stroke="#16141f" stroke-width="3"/><text x="50" y="20" text-anchor="middle" font-family="ui-sans-serif,system-ui,sans-serif" font-size="${pending > 9 ? 12 : 17}" font-weight="800" fill="#16141f">${pending > 9 ? "9+" : pending}</text>`
      : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#d8adff"/><stop offset="1" stop-color="#82aaff"/></linearGradient></defs><rect width="64" height="64" rx="16" fill="url(#g)"/><g fill="none" stroke="#16141f" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"><circle cx="18" cy="18" r="6"/><circle cx="18" cy="46" r="6"/><circle cx="46" cy="46" r="6"/><path d="M18 24v16"/><path d="M46 40V28a8 8 0 0 0-8-8h-6"/><path d="M37 14l-6 6 6 6"/></g>${badge}</svg>`;
}

export function render(model, config = {}, { generatedAt = new Date(), version = "", now = Date.now(), jiraIssue } = {}) {
  const { viewer } = model;
  const ctx = { config, viewer, now, jiraIssue };
  const counts = boardCounts(model);
  const toReview = counts.todo + counts.rereview;
  const stats = [
    ["todo", counts.todo, "to review"],
    ["rereview", counts.rereview, "re-review"],
    ["attention", counts.attention, "need you"],
    ["approved", counts.approved, "ready to merge"],
  ]
    .map(([key, value, label]) => `<span class="stat stat-${key}${value ? "" : " zero"}"><b>${value}</b>${label}</span>`)
    .join("");

  const stamp = generatedAt.toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" });

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(favicon(toReview))}">
<title>PReView · ${toReview} to review</title>
<link rel="stylesheet" href="/assets/board.css">
<script type="module" src="/assets/board.js"></script>
</head>
<body data-version="${esc(version)}">
<header class="masthead">
  <a class="me-link" href="/settings" title="Settings and features"><img class="me" src="${esc(viewer.avatarUrl)}" alt="Settings" referrerpolicy="no-referrer"><span class="me-gear" aria-hidden="true">⚙</span></a>
  <div>
    <h1>PReView</h1>
    <p class="sub">@${esc(viewer.login)} · <span id="status" class="status" data-at="${esc(generatedAt.toISOString())}" title="Last fetched ${esc(stamp)}"><i></i><span>updated ${esc(stamp)}</span></span><button id="refresh" class="refresh" type="button" title="Refresh now (r)">↻</button>${enabled(config, "notifications") ? `<button id="notify" class="refresh bell" type="button" hidden>🔕</button>` : ""}${enabled(config, "sendToAgent") ? agentSwitch(config) : ""}</p>
  </div>
  <span class="spacer"></span>
  ${enabled(config, "addPr") ? ADD_PR_FORM : ""}
  <div class="stats">${stats}</div>
</header>

<main>
  ${groups(model, ctx)}
</main>

${enabled(config, "sendToAgent") ? AGENT_DIALOG : ""}
${enabled(config, "defer") ? deferMenu(config) : ""}
${jiraPreviewOn(config) ? JIRA_POPOVER : ""}
${enabled(config, "keyboard") ? keysDialog(config) + KEYS_HINT : ""}

<footer class="legend">
  <span><span class="av av-sm st-approved demo"></span>approved</span>
  <span><span class="av av-sm st-changes_requested demo"></span>changes requested</span>
  <span><span class="av av-sm st-commented demo"></span>commented</span>
  <span><span class="av av-sm st-requested demo"></span>requested</span>
  <span class="spacer"></span>
  <span>${jiraPreviewOn(config) ? "Click a PR number or branch to copy it, a Jira key to preview it (⌥ copies)" : "Click a PR number, Jira key or branch to copy it"} · ${enabled(config, "sendToAgent") ? "✦ sends the PR's issues to an agent · " : ""}${enabled(config, "defer") ? `${TIMER_ICON} defers it · ` : ""}${enabled(config, "customRows") ? "drag a card or a row's title to move it · " : ""}click anywhere else to open the PR · <kbd>r</kbd> refresh${enabled(config, "keyboard") ? " · <kbd>?</kbd> keyboard" : ""}</span>
</footer>
</body>
</html>
`;
}

function keyGroup(name, rows) {
  const items = rows.filter(Boolean).map(([keys, what]) => `<dt>${keys.map((k) => `<kbd>${esc(k)}</kbd>`).join(" ")}</dt><dd>${esc(what)}</dd>`);
  return `<section><h3>${esc(name)}</h3><dl>${items.join("")}</dl></section>`;
}

function keysDialog(config) {
  const on = (key, row) => (enabled(config, key) ? row : null);
  const move = keyGroup("Move", [
    [["j", "↓"], "Next card in the column, then the lane below"],
    [["k", "↑"], "Previous card in the column, then the lane above"],
    [["h", "←"], "Column to the left"],
    [["l", "→"], "Column to the right"],
    [["g g", "Home"], "First card"],
    [["G", "End"], "Last card"],
    [["Esc"], "Clear the selection"],
  ]);
  const act = keyGroup("Selected PR", [
    [["↵", "o"], "Open the PR"],
    [["y"], "Copy the PR number"],
    on("jira", [["Y"], "Copy the Jira key"]),
    [["b"], "Copy the branch name"],
    on("sendToAgent", [["s"], "Send to agent (✦)"]),
    on("defer", [["d"], "Defer: j k or 1–4 to pick, ↵ to confirm"]),
    on("defer", [["u"], "Bring a deferred PR back"]),
  ]);
  const board = keyGroup("Board", [
    [["r"], "Refresh now"],
    on("addPr", [["a"], "Add a PR to review (Esc leaves the box)"]),
    on("teamQueue", [["t"], "Open or close the Team queue"]),
    on("defer", [["D"], "Open or close Deferred"]),
    [[","], "Settings"],
    [["?"], "This help"],
  ]);
  return `<dialog id="keys-dialog" class="keys-dialog" aria-labelledby="keys-title">
  <header><b id="keys-title">Keyboard</b><span class="spacer"></span><button type="button" data-close aria-label="Close">Esc</button></header>
  <div class="keys-grid">${move}${act}${board}</div>
</dialog>`;
}

const KEYS_HINT = `<div id="keys-hint" class="keys-hint" aria-hidden="true"></div>`;

const ADD_PR_FORM = `<form id="add-pr" class="add-pr" title="Requests your review on GitHub, so the PR lands in To review. The author will see it.">
    <input name="pr" type="text" placeholder="Add PR to review: URL or owner/repo#123" autocomplete="off" spellcheck="false" required>
    <button type="submit">Add</button>
  </form>`;


export const CONTENT_SECURITY_POLICY = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' https: data:",
  "connect-src 'self'",
  "form-action 'self'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
].join("; ");
