const data = JSON.parse(document.getElementById("settings-data").textContent);
let saved = data.settings;
const lanesBody = document.getElementById("lanes");
const rowsBody = document.getElementById("rows");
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

function customRow(entry, index) {
  const row = {};
  for (const field of entry.querySelectorAll("[data-row-field]")) {
    field.dataset.path = "rows[" + index + "]." + field.dataset.rowField;
    const value = field.value.trim();
    if (value || field.dataset.rowField === "name") row[field.dataset.rowField] = value;
  }
  return row;
}

function rows(next) {
  const entries = [...rowsBody.querySelectorAll(".board-row")];
  const list = entries.map((entry, index) => entry.dataset.builtin ?? customRow(entry, index));
  if (!same(list, data.defaultRows) || next.rows) next.rows = list;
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
  rows(next);
  lanes(next);
  const labels = input("hideLabels").value.split(",").map((s) => s.trim()).filter(Boolean);
  if (labels.length || next.hideLabels) next.hideLabels = labels;
  setText(next, "jiraBaseUrl");
  notify(next);
  setNumber(next, "pollSeconds");
  setNumber(next, "pulseSeconds");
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
    const base = e.path.replace(/\.\w+$/, "");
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

document.getElementById("add-row").addEventListener("click", () => {
  rowsBody.append(document.getElementById("row-template").content.cloneNode(true));
  rowsBody.lastElementChild.querySelector('[data-row-field="name"]').focus();
});
rowsBody.addEventListener("click", (e) => {
  if (e.target.closest("[data-row-remove]")) {
    e.target.closest(".board-row").remove();
    showNote("Unsaved changes");
  }
});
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
