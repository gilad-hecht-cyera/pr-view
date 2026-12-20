import { DEFAULT_NOTIFY, EVENT_KINDS } from "./events.mjs";
import { contentSecurityPolicy, CSS, esc, laneColor } from "./render.mjs";
import { featureList, NOTIFY_ROLES } from "./settings.mjs";

const ROLE_LABELS = { mine: "Mine", reviewing: "Reviewing", team: "Team" };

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
<style>${CSS}${SETTINGS_CSS}</style>
<script type="application/json" id="settings-data">${jsonData({ settings: config, notify, defaultColors: lanes.map((l, i) => laneColor({}, l.name, i)) })}</script>
<script type="module">${SETTINGS_JS}</script>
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
    ${field({ path: "jiraBaseUrl", label: "Jira URL", value: config.jiraBaseUrl ?? "", placeholder: "https://acme.atlassian.net", hint: "Adds a ↗ link next to Jira keys" })}
  </section>

  <section class="panel">
    <h2>Notify</h2>
    <p class="hint">Which events show a browser notification, per role. Needs the Notifications feature.</p>
    ${notifyGrid(notify)}
  </section>

  <section class="panel">
    <h2>GitHub</h2>
    ${field({ path: "pollSeconds", label: "Poll every (seconds)", type: "number", value: config.pollSeconds ?? "", placeholder: "60", attrs: 'min="10" step="1"' })}
    ${field({ path: "fullRefreshMinutes", label: "Refetch everything every (minutes)", type: "number", value: config.fullRefreshMinutes ?? "", placeholder: "10", attrs: 'min="1"' })}
    ${field({ path: "extraQualifiers", label: "Extra search qualifiers", value: config.extraQualifiers ?? "", placeholder: "org:acme", hint: "Appended to every GitHub search" })}
  </section>
</main>
</body>
</html>
`;
}

export const SETTINGS_JS = `
const data = JSON.parse(document.getElementById("settings-data").textContent);
let saved = data.settings;
const lanesBody = document.getElementById("lanes");
const errorsList = document.getElementById("errors");
const note = document.getElementById("save-note");
const saveButton = document.getElementById("save");

const input = (path) => document.querySelector('[data-path="' + path + '"]');
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function setText(next, key) {
  const value = input(key).value.trim();
  if (value) next[key] = value;
  else delete next[key];
}

function setNumber(next, key) {
  const raw = input(key).value.trim();
  if (raw) next[key] = Number(raw);
  else delete next[key];
}

function features(next) {
  const out = { ...(next.features ?? {}) };
  for (const box of document.querySelectorAll("[data-feature]")) {
    if (String(box.checked) === box.dataset.default) delete out[box.dataset.feature];
    else out[box.dataset.feature] = box.checked;
  }
  if (Object.keys(out).length) next.features = out;
  else delete next.features;
}

function lanes(next) {
  const rows = [...lanesBody.querySelectorAll(".lane-row")];
  rows.forEach((row, i) => {
    for (const el of row.querySelectorAll("[data-lane]")) el.dataset.path = "lanes[" + i + "]." + el.dataset.lane;
  });
  const list = rows.map((row) => {
    const get = (key) => row.querySelector('[data-lane="' + key + '"]');
    const lane = { name: get("name").value.trim() };
    for (const key of ["branch", "label", "base"]) {
      const value = get(key).value.trim();
      if (value) lane[key] = value;
    }
    if (get("color").dataset.set) lane.color = get("color").value;
    if (!get("enabled").checked) lane.enabled = false;
    return lane;
  });
  if (list.length || next.lanes) next.lanes = list;
}

function notify(next) {
  const out = {};
  for (const box of document.querySelectorAll("[data-notify-kind]")) {
    out[box.dataset.notifyRole] ??= [];
    if (box.checked) out[box.dataset.notifyRole].push(box.dataset.notifyKind);
  }
  if (!same(out, data.notify) || next.notify) next.notify = out;
}

function collect() {
  const next = structuredClone(saved);
  features(next);
  setText(next, "defaultLane");
  lanes(next);
  const labels = input("hideLabels").value.split(",").map((s) => s.trim()).filter(Boolean);
  if (labels.length || next.hideLabels) next.hideLabels = labels;
  setText(next, "jiraBaseUrl");
  notify(next);
  setNumber(next, "pollSeconds");
  setNumber(next, "fullRefreshMinutes");
  setText(next, "extraQualifiers");
  return next;
}

function showErrors(errors) {
  for (const el of document.querySelectorAll(".invalid")) el.classList.remove("invalid");
  errorsList.replaceChildren(
    ...errors.map((e) => Object.assign(document.createElement("li"), { textContent: (e.path ? e.path + ": " : "") + e.message })),
  );
  errorsList.hidden = !errors.length;
  for (const e of errors) {
    const base = e.path.replace(/\\.\\w+$/, "");
    (input(e.path) ?? input(base))?.classList.add("invalid");
  }
}

function showNote(text, cls = "") {
  note.textContent = text;
  note.className = "save-note " + cls;
}

async function save() {
  saveButton.disabled = true;
  showNote("Saving…");
  try {
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(collect()),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      showErrors(body.errors ?? [{ path: "", message: body.error ?? "HTTP " + res.status }]);
      showNote("Not saved", "error");
      return;
    }
    saved = body.settings;
    data.notify = saved.notify ?? data.notify;
    showErrors([]);
    showNote("Saved", "ok");
  } catch (err) {
    showNote("Could not save: " + err.message, "error");
  } finally {
    saveButton.disabled = false;
  }
}

document.getElementById("add-lane").addEventListener("click", () => {
  lanesBody.append(document.getElementById("lane-template").content.cloneNode(true));
  lanesBody.lastElementChild.querySelector('[data-lane="name"]').focus();
});
lanesBody.addEventListener("click", (e) => {
  const row = e.target.closest(".lane-row");
  if (e.target.closest("[data-lane-remove]")) row.remove();
  if (e.target.closest("[data-lane-up]") && row.previousElementSibling) row.previousElementSibling.before(row);
});
lanesBody.addEventListener("input", (e) => {
  if (e.target.dataset.lane === "color") e.target.dataset.set = "1";
});
document.addEventListener("input", () => showNote("Unsaved changes"));
saveButton.addEventListener("click", save);
document.addEventListener("keydown", (e) => {
  if (e.key === "s" && (e.metaKey || e.ctrlKey)) {
    e.preventDefault();
    save();
  }
});
`;

export const SETTINGS_CSP = contentSecurityPolicy(SETTINGS_JS);

const SETTINGS_CSS = `
.masthead h1 a:hover { color: var(--violet); }
.masthead code, .settings code { font: 11px var(--mono); color: var(--violet); }
.settings { max-width: 980px; margin: 0 auto; padding-top: 24px; }
.panel { background: var(--panel); border: 1px solid var(--line); border-radius: 16px; padding: 16px 20px; display: grid; gap: 12px; }
.panel h2 { margin: 0; font-size: 13px; text-transform: uppercase; letter-spacing: .14em; color: var(--muted); }
.hint { color: var(--faint); font-size: 12px; margin: 0; }
.field { display: grid; grid-template-columns: 220px minmax(0, 1fr); align-items: center; gap: 4px 14px; }
.field .hint { grid-column: 2; }
.field .name { font-weight: 600; font-size: 13px; }
.settings input[type=text], .settings input[type=number] {
  width: 100%; padding: 6px 10px; border-radius: 8px; font: 12px var(--mono); color: var(--text);
  background: var(--bg2); border: 1px solid var(--line); outline: none;
}
.settings input:focus { border-color: var(--violet); }
.settings input.invalid { border-color: var(--bad); box-shadow: 0 0 0 1px var(--bad); }
.settings input[type=checkbox] { accent-color: var(--violet); width: 15px; height: 15px; }
.settings input[type=color] { width: 34px; height: 24px; padding: 0; border: 1px solid var(--line); border-radius: 6px; background: none; }
.switches { display: grid; gap: 12px; }
.switch { display: grid; grid-template-columns: auto 1fr; gap: 12px; align-items: start; cursor: pointer; }
.switch input { position: absolute; opacity: 0; pointer-events: none; }
.switch .knob { grid-row: span 2; width: 34px; height: 20px; border-radius: 999px; background: var(--line); position: relative; transition: background .15s; margin-top: 1px; }
.switch .knob::after { content: ""; position: absolute; top: 3px; left: 3px; width: 14px; height: 14px; border-radius: 50%; background: var(--text); transition: transform .15s; }
.switch input:checked + .knob { background: var(--violet); }
.switch input:checked + .knob::after { transform: translateX(14px); background: var(--bg); }
.switch input:focus-visible + .knob { outline: 2px solid var(--violet); outline-offset: 2px; }
.grid { border-collapse: collapse; width: 100%; }
.grid th { font-size: 11px; text-align: left; color: var(--faint); font-weight: 600; padding: 4px 6px; }
.grid td { padding: 4px 6px; }
.grid.notify { width: auto; justify-self: start; }
.notify th { text-align: center; }
.notify th:not(:first-child), .notify td { min-width: 90px; }
.notify td { text-align: center; }
.notify tr:hover { background: var(--card); }
.row-actions { white-space: nowrap; }
.row-actions button { all: unset; cursor: pointer; padding: 2px 6px; border-radius: 6px; color: var(--muted); }
.row-actions button:hover { background: var(--line); color: var(--text); }
.btn {
  justify-self: start; padding: 6px 14px; border-radius: 999px; font: 600 12px var(--sans); cursor: pointer;
  color: var(--muted); background: none; border: 1px solid var(--line);
}
.btn:hover { color: var(--text); border-color: var(--muted); }
.btn.primary { color: var(--bg); background: var(--violet); border-color: var(--violet); }
.btn:disabled { opacity: .5; cursor: default; }
.save-note { font-size: 12px; color: var(--faint); }
.save-note.ok { color: var(--ok); }
.save-note.error { color: var(--bad); font-weight: 600; }
.errors { margin: 0; padding: 10px 14px 10px 30px; border: 1px solid var(--bad); border-radius: 12px; color: var(--bad); font: 12px var(--mono); }
`;
