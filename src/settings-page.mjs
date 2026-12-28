import { DEFAULT_NOTIFY, EVENT_KINDS } from "./events.mjs";
import { esc, laneColor } from "./render.mjs";
import { boardRows, BUILTIN_ROWS, featureList, NOTIFY_ROLES } from "./settings.mjs";

const ROLE_LABELS = { mine: "Mine", reviewing: "Reviewing", team: "Team" };
const BUILTIN_ROW_LABELS = { mine: "Mine", reviewing: "Reviewing", deferred: "Deferred", team: "Team queue" };
const BUILTIN_ROW_HINTS = {
  mine: "Built in: your PRs",
  reviewing: "Built in: PRs you review",
  deferred: "Built in: shown when Defer PRs is on and a PR is deferred",
  team: "Built in: shown when Team queue is on",
};

function field({ path, label, hint, value = "", type = "text", placeholder = "", attrs = "" }) {
  return `<label class="field">
  <span class="name">${esc(label)}</span>
  <input data-path="${esc(path)}" name="${esc(path)}" type="${type}" value="${esc(value)}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false" ${attrs}>
  ${hint ? `<span class="hint">${hint}</span>` : ""}
</label>`;
}

function featureRow(f) {
  return `<label class="switch">
  <input type="checkbox" data-feature="${esc(f.key)}" data-default="${f.default}" ${f.enabled ? "checked" : ""}>
  <span class="knob" aria-hidden="true"></span>
  <span><b>${esc(f.label)}</b> <code>${esc(f.key)}</code><br><span class="hint">${esc(f.description)}</span></span>
</label>`;
}

export function laneRow(lane = {}, color = "#c792ea") {
  const text = (key, placeholder) =>
    `<td><input data-lane="${key}" type="text" value="${esc(lane[key] ?? "")}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"></td>`;
  return `<tr class="lane-row">
  <td><input data-lane="enabled" type="checkbox" title="Lane on" ${lane.enabled === false ? "" : "checked"}></td>
  ${text("name", "Lane name")}
  ${text("branch", "/exp/")}
  ${text("label", "label")}
  ${text("base", "base branch")}
  <td><input data-lane="color" type="color" value="${esc(lane.color ?? color)}" data-set="${lane.color ? "1" : ""}"></td>
  <td class="row-actions"><button type="button" data-lane-up title="Move up (first match wins)">↑</button><button type="button" data-lane-remove title="Remove lane">✕</button></td>
</tr>`;
}

function builtinRowEntry(id) {
  return `<tr class="board-row" data-builtin="${esc(id)}">
  <td><b>${esc(BUILTIN_ROW_LABELS[id])}</b></td>
  <td colspan="5" class="hint">${esc(BUILTIN_ROW_HINTS[id])}</td>
  <td></td>
</tr>`;
}

export function customRowEntry(row = {}) {
  const text = (key, placeholder) =>
    `<td><input data-row-field="${key}" type="text" value="${esc(row[key] ?? "")}" placeholder="${esc(placeholder)}" autocomplete="off" spellcheck="false"></td>`;
  return `<tr class="board-row custom">
  ${text("name", "Row name")}
  ${text("branch", "/exp/")}
  ${text("label", "label")}
  ${text("base", "base branch")}
  ${text("author", "login")}
  ${text("repo", "owner/repo")}
  <td class="row-actions"><button type="button" data-row-remove title="Remove row (its PRs go back)">✕</button></td>
</tr>`;
}

function rowEntry(row) {
  return typeof row === "string" ? builtinRowEntry(row) : customRowEntry(row);
}

function notifyGrid(notify) {
  const head = `<tr><th></th>${NOTIFY_ROLES.map((r) => `<th>${ROLE_LABELS[r]}</th>`).join("")}</tr>`;
  const rows = EVENT_KINDS.map(
    (kind) =>
      `<tr><th><code>${kind}</code></th>${NOTIFY_ROLES.map(
        (role) =>
          `<td><input type="checkbox" data-notify-role="${role}" data-notify-kind="${kind}" aria-label="${ROLE_LABELS[role]}: ${kind}" ${notify[role]?.includes(kind) ? "checked" : ""}></td>`,
      ).join("")}</tr>`,
  ).join("");
  return `<table class="grid notify">${head}${rows}</table>`;
}

const jsonData = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

export function renderSettings(config = {}, { path = "config.json" } = {}) {
  const lanes = config.lanes ?? [];
  const notify = config.notify ?? DEFAULT_NOTIFY;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>PReView · Settings</title>
<link rel="icon" type="image/svg+xml" href="/assets/favicon.svg">
<link rel="stylesheet" href="/assets/board.css">
<link rel="stylesheet" href="/assets/settings.css">
<script type="application/json" id="settings-data">${jsonData({ settings: config, notify, defaultRows: BUILTIN_ROWS, defaultColors: lanes.map((l, i) => laneColor({}, l.name, i)) })}</script>
<script type="module" src="/assets/settings.js"></script>
</head>
<body>
<header class="masthead">
  <div>
    <h1><a href="/">PReView</a> · Settings</h1>
    <p class="sub">Saved to <code>${esc(path)}</code>. Agents can use <code>GET</code>/<code>PUT /api/settings</code> or <code>pr-view settings</code>.</p>
  </div>
  <span class="spacer"></span>
  <span id="save-note" class="save-note" role="status"></span>
  <a class="btn" href="/">Back to board</a>
  <button id="save" class="btn primary" type="button">Save</button>
</header>

<main class="settings">
  <ul id="errors" class="errors" hidden></ul>

  <section class="panel">
    <h2>Features</h2>
    <p class="hint">Turn parts of the board on or off. Defaults are listed in the README.</p>
    <div class="switches">${featureList(config).map(featureRow).join("\n")}</div>
  </section>

  <section class="panel">
    <h2>Rows</h2>
    <p class="hint">The rows on the board, top to bottom. Drag a row's title on the board to move it. A PR in Mine or Reviewing goes to the first custom row it matches: its branch or base contains the text, it has the label, the author is the login or the repo contains the text. Dragging a card onto a row, or back to Mine or Reviewing, overrides the filters. Removing a row puts its PRs back. Needs the Custom rows feature.</p>
    <table class="grid board-rows">
      <thead><tr><th>Row</th><th>Branch has</th><th>Label</th><th>Base has</th><th>Author</th><th>Repo has</th><th></th></tr></thead>
      <tbody id="rows">${boardRows(config).map(rowEntry).join("\n")}</tbody>
    </table>
    <template id="row-template">${customRowEntry()}</template>
    <button id="add-row" class="btn" type="button">+ Add row</button>
  </section>

  <section class="panel">
    <h2>Lanes</h2>
    <p class="hint">Split <b>Mine</b> into lanes. A PR goes to the first lane whose branch or base contains the text, or that has the label. A lane that is off sends its PRs to the default lane.</p>
    ${field({ path: "defaultLane", label: "Default lane", value: config.defaultLane ?? "", placeholder: "My PRs" })}
    <table class="grid lanes">
      <thead><tr><th>On</th><th>Name</th><th>Branch has</th><th>Label</th><th>Base has</th><th>Color</th><th></th></tr></thead>
      <tbody id="lanes">${lanes.map((l, i) => laneRow(l, laneColor({}, l.name, i))).join("\n")}</tbody>
    </table>
    <template id="lane-template">${laneRow()}</template>
    <button id="add-lane" class="btn" type="button">+ Add lane</button>
  </section>

  <section class="panel">
    <h2>Cards</h2>
    ${field({ path: "hideLabels", label: "Hidden labels", value: (config.hideLabels ?? []).join(", "), placeholder: "agent, wip", hint: "Comma-separated label names to leave off cards" })}
    ${field({ path: "jiraBaseUrl", label: "Jira URL", value: config.jiraBaseUrl ?? "", placeholder: "https://acme.atlassian.net", hint: "Adds a ↗ link next to Jira keys, and the issue icons of the Jira preview" })}
  </section>

  <section class="panel">
    <h2>Notify</h2>
    <p class="hint">Which events show a browser notification, per role. Needs the Notifications feature.</p>
    ${notifyGrid(notify)}
  </section>

  <section class="panel">
    <h2>GitHub</h2>
    ${field({ path: "pollSeconds", label: "Poll every (seconds)", type: "number", value: config.pollSeconds ?? "", placeholder: "60", attrs: 'min="10" step="1"' })}
    ${field({ path: "pulseSeconds", label: "Check board PRs every (seconds)", type: "number", value: config.pulseSeconds ?? "", placeholder: "15", attrs: 'min="0" step="1"', hint: "Catches closed, merged and updated PRs between polls, while a board is open. 0 turns it off" })}
    ${field({ path: "fullRefreshMinutes", label: "Refetch everything every (minutes)", type: "number", value: config.fullRefreshMinutes ?? "", placeholder: "10", attrs: 'min="1"' })}
    ${field({ path: "extraQualifiers", label: "Extra search qualifiers", value: config.extraQualifiers ?? "", placeholder: "org:acme", hint: "Appended to every GitHub search" })}
  </section>
</main>
</body>
</html>
`;
}
