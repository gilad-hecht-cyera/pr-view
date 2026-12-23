import { watch as fsWatch } from "node:fs";
import { readFile, rename, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { AGENT_NAMES } from "./agent.mjs";
import { isDeferDays, MAX_DEFER_DAYS } from "./defer.mjs";
import { EVENT_KINDS } from "./events.mjs";

export const FEATURES = [
  {
    key: "teamQueue",
    label: "Team queue",
    description: "List PRs requested from one of your teams but not from you. Off also skips that GitHub search.",
    default: true,
  },
  {
    key: "addPr",
    label: "Add PR box",
    description: "Paste a PR in the header to request your own review on GitHub. The author sees the request.",
    default: true,
  },
  {
    key: "notifications",
    label: "Notifications",
    description: "Browser notifications for the events picked under Notify.",
    default: true,
  },
  {
    key: "jira",
    label: "Jira keys",
    description: "Show the Jira key from the title or branch on each card, with a link when the Jira URL is set.",
    default: true,
  },
  {
    key: "jiraPreview",
    label: "Jira preview",
    description: "Colours Jira keys by issue type, and clicking one shows the issue's status, labels and description in a popover. ⌥-click copies the key. Needs acli, the Atlassian CLI, signed in: brew tap atlassian/homebrew-acli && brew install acli, then acli jira auth login --web.",
    default: false,
  },
  {
    key: "sendToAgent",
    label: "Send to agent",
    description: "✦ on your PRs with something to fix builds a prompt from their open issues and starts Claude or Codex in your checkout, or copies the prompt.",
    default: true,
  },
  {
    key: "defer",
    label: "Defer PRs",
    description: "A timer on each card hides the PR in a Deferred section, without notifications, for a few days. Off puts deferred PRs back on the board.",
    default: true,
  },
  {
    key: "stackArrows",
    label: "Stack arrows",
    description: "Keep each stack of your PRs together in its column, base on top, with an arrow from each base to the PR stacked on it.",
    default: true,
  },
  {
    key: "keyboard",
    label: "Keyboard",
    description: "Move between cards with j k h l or the arrows and act on the selected PR. ? lists the keys. Off leaves only r to refresh, for vim-style browser extensions.",
    default: true,
  },
];

export const NOTIFY_ROLES = ["mine", "reviewing", "team"];
const LANE_KEYS = new Set(["name", "color", "branch", "label", "base", "enabled"]);
const COLOR = /^#[0-9a-f]{3,8}$/i;
const KNOWN_KEYS = new Set([
  "defaultLane",
  "lanes",
  "hideLabels",
  "jiraBaseUrl",
  "extraQualifiers",
  "pollSeconds",
  "pulseSeconds",
  "fullRefreshMinutes",
  "notify",
  "features",
  "agentRepos",
  "agents",
  "agentTerminal",
  "deferDays",
]);

export class SettingsError extends Error {
  constructor(errors) {
    super(errors.map((e) => (e.path ? `${e.path}: ${e.message}` : e.message)).join("; "));
    this.status = 400;
    this.errors = errors;
  }
}

export function enabled(config, key) {
  const feature = FEATURES.find((f) => f.key === key);
  if (!feature) throw new Error(`Unknown feature ${key}`);
  return config.features?.[key] ?? feature.default;
}

export function featureList(config) {
  return FEATURES.map((f) => ({ ...f, enabled: enabled(config, f.key) }));
}

export function activeLanes(config) {
  return (config.lanes ?? []).filter((lane) => lane.enabled !== false);
}

const isObject = (v) => v != null && typeof v === "object" && !Array.isArray(v);

export function validateSettings(input) {
  if (!isObject(input)) return [{ path: "", message: "must be a JSON object" }];
  const errors = [];
  const fail = (path, message) => errors.push({ path, message });
  const optionalString = (key) => {
    if (input[key] != null && typeof input[key] !== "string") fail(key, "must be text");
  };

  optionalString("defaultLane");
  optionalString("extraQualifiers");
  optionalString("jiraBaseUrl");
  optionalString("agentTerminal");
  if (typeof input.jiraBaseUrl === "string" && input.jiraBaseUrl && !/^https?:\/\/\S+$/.test(input.jiraBaseUrl)) {
    fail("jiraBaseUrl", "must start with https:// or http://");
  }
  if (input.hideLabels != null && !(Array.isArray(input.hideLabels) && input.hideLabels.every((l) => typeof l === "string"))) {
    fail("hideLabels", "must be a list of label names");
  }
  if (input.pollSeconds != null && !(Number.isInteger(input.pollSeconds) && input.pollSeconds >= 10)) {
    fail("pollSeconds", "must be a whole number of seconds, at least 10");
  }
  if (input.pulseSeconds != null && !(Number.isInteger(input.pulseSeconds) && (input.pulseSeconds === 0 || input.pulseSeconds >= 5))) {
    fail("pulseSeconds", "must be a whole number of seconds, at least 5, or 0 to turn pulses off");
  }
  if (input.fullRefreshMinutes != null && !(typeof input.fullRefreshMinutes === "number" && input.fullRefreshMinutes >= 1)) {
    fail("fullRefreshMinutes", "must be a number of minutes, at least 1");
  }
  if (input.deferDays != null && !isDeferDays(input.deferDays)) {
    fail("deferDays", `must be a number of days above 0 and at most ${MAX_DEFER_DAYS}`);
  }
  validateLanes(input.lanes, fail);
  validateNotify(input.notify, fail);
  validateFeatures(input.features, fail);
  validateAgentRepos(input.agentRepos, fail);
  validateAgents(input.agents, fail);
  return errors;
}

function validateAgentRepos(repos, fail) {
  if (repos == null) return;
  if (!isObject(repos) || !Object.values(repos).every((dir) => typeof dir === "string")) {
    fail("agentRepos", 'must map "owner/repo" to the path of your checkout');
  }
}

function validateAgents(agents, fail) {
  if (agents == null) return;
  if (!isObject(agents)) return fail("agents", "must be an object");
  for (const [name, agent] of Object.entries(agents)) {
    if (!AGENT_NAMES.includes(name)) fail(`agents.${name}`, `is not an agent (one of ${AGENT_NAMES.join(", ")})`);
    else if (!isObject(agent) || (agent.model != null && typeof agent.model !== "string")) fail(`agents.${name}`, "must be { model }");
  }
}

function validateLanes(lanes, fail) {
  if (lanes == null) return;
  if (!Array.isArray(lanes)) return fail("lanes", "must be a list");
  const names = new Set();
  lanes.forEach((lane, i) => {
    const at = `lanes[${i}]`;
    if (!isObject(lane)) return fail(at, "must be an object");
    if (typeof lane.name !== "string" || !lane.name.trim()) fail(`${at}.name`, "is required");
    else if (names.has(lane.name)) fail(`${at}.name`, `"${lane.name}" is used twice`);
    else names.add(lane.name);
    for (const key of ["branch", "label", "base"]) {
      if (lane[key] != null && typeof lane[key] !== "string") fail(`${at}.${key}`, "must be text");
    }
    if (lane.color != null && !(typeof lane.color === "string" && COLOR.test(lane.color))) fail(`${at}.color`, "must be a hex color like #ffcb6b");
    if (lane.enabled != null && typeof lane.enabled !== "boolean") fail(`${at}.enabled`, "must be true or false");
    for (const key of Object.keys(lane)) if (!LANE_KEYS.has(key)) fail(`${at}.${key}`, "is not a lane setting");
  });
}

function validateNotify(notify, fail) {
  if (notify == null) return;
  if (!isObject(notify)) return fail("notify", "must be an object");
  for (const [role, kinds] of Object.entries(notify)) {
    if (!NOTIFY_ROLES.includes(role)) {
      fail(`notify.${role}`, `is not a role (one of ${NOTIFY_ROLES.join(", ")})`);
      continue;
    }
    if (!Array.isArray(kinds)) {
      fail(`notify.${role}`, "must be a list of event kinds");
      continue;
    }
    for (const kind of kinds) if (!EVENT_KINDS.includes(kind)) fail(`notify.${role}`, `unknown event kind ${kind}`);
  }
}

function validateFeatures(features, fail) {
  if (features == null) return;
  if (!isObject(features)) return fail("features", "must be an object");
  for (const [key, value] of Object.entries(features)) {
    if (!FEATURES.some((f) => f.key === key)) fail(`features.${key}`, `is not a feature (one of ${FEATURES.map((f) => f.key).join(", ")})`);
    else if (typeof value !== "boolean") fail(`features.${key}`, "must be true or false");
  }
}

export function parseSettings(text, path = "config") {
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (err) {
    throw new SettingsError([{ path: "", message: `${path} is not valid JSON: ${err.message}` }]);
  }
  const errors = validateSettings(parsed);
  if (errors.length) throw new SettingsError(errors);
  return parsed;
}

export function setPath(settings, path, value) {
  const keys = path.replace(/\[(\d+)\]/g, ".$1").split(".");
  if (keys.some((k) => !k || k === "__proto__" || k === "constructor" || k === "prototype")) throw new Error(`Bad setting path ${path}`);
  const next = structuredClone(settings);
  let at = next;
  for (const [i, key] of keys.slice(0, -1).entries()) {
    if (at[key] == null || typeof at[key] !== "object") at[key] = /^\d+$/.test(keys[i + 1]) ? [] : {};
    at = at[key];
  }
  const last = keys.at(-1);
  if (value !== undefined) at[last] = value;
  else if (Array.isArray(at) && /^\d+$/.test(last)) at.splice(Number(last), 1);
  else delete at[last];
  return next;
}

export function unknownKeys(settings) {
  return Object.keys(settings).filter((key) => !KNOWN_KEYS.has(key));
}

const NODE_FS = { readFile, writeFile, rename, watch: fsWatch };

export async function openSettings(path, { fs = NODE_FS, log = console, debounceMs = 100 } = {}) {
  let current = {};
  let lastText = null;
  let revision = 0;
  const listeners = new Set();

  async function readText() {
    try {
      return await fs.readFile(path, "utf8");
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw err;
    }
  }

  function apply(next, text) {
    const previous = current;
    current = next;
    lastText = text;
    revision++;
    for (const listener of listeners) listener(current, previous);
  }

  const text = await readText();
  if (text != null) {
    current = parseSettings(text, path);
    lastText = text;
  }

  async function reload() {
    const text = await readText();
    if (text === lastText) return;
    try {
      apply(text == null ? {} : parseSettings(text, path), text);
      log.log(`settings reloaded from ${path}`);
    } catch (err) {
      log.error(`ignoring the change to ${path}: ${err.message}`);
    }
  }

  let timer = null;
  let watcher = null;

  return {
    path,
    get current() {
      return current;
    },
    get revision() {
      return revision;
    },
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    async save(next) {
      const errors = validateSettings(next);
      if (errors.length) throw new SettingsError(errors);
      const text = `${JSON.stringify(next, null, 2)}\n`;
      const tmp = `${path}.${process.pid}.tmp`;
      await fs.writeFile(tmp, text, { mode: 0o600 });
      await fs.rename(tmp, path);
      apply(next, text);
      return current;
    },
    reload,
    watch() {
      if (watcher) return;
      watcher = fs.watch(dirname(path), (_event, name) => {
        if (name && name !== basename(path)) return;
        clearTimeout(timer);
        timer = setTimeout(() => reload().catch((err) => log.error(err)), debounceMs);
      });
      watcher.unref?.();
    },
    close() {
      clearTimeout(timer);
      watcher?.close();
      watcher = null;
    },
  };
}
