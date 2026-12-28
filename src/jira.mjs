import { execFile } from "node:child_process";
import { userInfo } from "node:os";
import { promisify } from "node:util";
import { esc } from "./render.mjs";

export const JIRA_FIELDS = "summary,status,labels,assignee,priority,issuetype,description,comment";
export const JIRA_KEY_PATH = /^\/api\/jira\/([A-Z][A-Z0-9]*-\d+)$/;
export const ACLI_INSTALL = ["brew tap atlassian/homebrew-acli", "brew install acli", "acli jira auth login --web"];
export const ACLI_LOGIN = ["acli jira auth login --web"];
const REFRESH_MS = 15 * 60_000;
const RETRY_MS = 5 * 60_000;
const WARM_CONCURRENCY = 4;
const ACLI_TIMEOUT_MS = 20_000;
const SAFE_HREF = /^(?:https?:|mailto:)/i;
const NOT_FOUND = /does not exist|do not have permission/i;
const SIGNED_OUT = /unauthori[sz]ed|not (?:logged|signed) in|log ?in|authenticat|401|token/i;

export class JiraError extends Error {
  constructor(status, message, setup) {
    super(message);
    this.status = status;
    if (setup) this.setup = setup;
  }
}

const NODE_IO = { execFile: promisify(execFile), loginShell: () => userInfo().shell || "/bin/sh" };

async function findAcli(io) {
  try {
    const { stdout } = await io.execFile(io.loginShell(), ["-ilc", "command -v acli"], { timeout: ACLI_TIMEOUT_MS });
    const path = stdout.split("\n").map((line) => line.trim()).findLast((line) => line.startsWith("/"));
    if (path) return path;
  } catch {}
  throw new JiraError(503, "No acli on your login shell's PATH. Install the Atlassian CLI and sign in to see Jira issues here.", ACLI_INSTALL);
}

export function acliError(err) {
  if (err instanceof JiraError) return err;
  const said = String(err.stderr || err.message || err).replace(/^\s*✗\s*Error:\s*/m, "").trim();
  if (NOT_FOUND.test(said)) return new JiraError(404, said);
  if (SIGNED_OUT.test(said)) return new JiraError(502, `acli could not reach Jira: ${said}`, ACLI_LOGIN);
  return new JiraError(502, `acli failed: ${said}`);
}

export function acliRunner(io = NODE_IO) {
  let path = null;
  return async (key) => {
    path ??= await findAcli(io);
    try {
      const args = ["jira", "workitem", "view", key, "--fields", JIRA_FIELDS, "--json"];
      const { stdout } = await io.execFile(path, args, { timeout: ACLI_TIMEOUT_MS, maxBuffer: 8 * 1024 * 1024 });
      return slimIssue(JSON.parse(stdout));
    } catch (err) {
      if (err.code === "ENOENT") path = null;
      throw acliError(err);
    }
  };
}

function isoTime(time) {
  const ms = Date.parse(time ?? "");
  return Number.isNaN(ms) ? null : new Date(ms).toISOString();
}

export function slimIssue(raw) {
  const comment = raw.fields?.comment;
  if (!comment) return raw;
  const latest = comment.comments?.at(-1);
  const total = comment.total ?? comment.comments?.length ?? 0;
  const slim = {
    total,
    latest: latest ? { id: latest.id, at: isoTime(latest.created), by: latest.author?.displayName ?? null } : null,
  };
  return { ...raw, fields: { ...raw.fields, comment: slim } };
}

export function createJira({
  view = acliRunner(),
  refreshMs = REFRESH_MS,
  retryMs = RETRY_MS,
  concurrency = WARM_CONCURRENCY,
  now = Date.now,
  onUpdate = () => {},
  log = console,
} = {}) {
  const entries = new Map();
  let revision = 0;
  let warming = null;
  let lastWarmError = null;

  function fetchKey(key) {
    const entry = entries.get(key);
    if (entry?.pending) return entry.pending;
    const pending = view(key).then(
      (data) => {
        if (JSON.stringify(data) !== JSON.stringify(entries.get(key)?.data)) revision++;
        entries.set(key, { at: now(), data });
        return data;
      },
      (err) => {
        entries.set(key, { at: now(), data: entries.get(key)?.data, error: err });
        throw err;
      },
    );
    entries.set(key, { ...entry, pending });
    return pending;
  }

  const isStale = (entry) => now() - entry.at >= (entry.error ? retryMs : refreshMs);

  async function warmKeys(keys) {
    const wanted = new Set(keys);
    for (const [key, entry] of entries) if (!wanted.has(key) && !entry.pending) entries.delete(key);
    const queue = [...wanted].filter((key) => {
      const entry = entries.get(key);
      return !entry || (!entry.pending && isStale(entry));
    });
    const before = revision;
    const worker = async () => {
      for (let key = queue.shift(); key; key = queue.shift()) {
        try {
          await fetchKey(key);
          lastWarmError = null;
        } catch (err) {
          if (err.message !== lastWarmError) log.error(`jira: could not load ${key}: ${err.message}`);
          lastWarmError = err.message;
          if (err.setup) queue.length = 0;
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, worker));
    if (revision !== before) onUpdate();
  }

  return {
    get revision() {
      return revision;
    },
    peek(key) {
      return entries.get(key)?.data ?? null;
    },
    view(key) {
      const entry = entries.get(key);
      if (!entry?.data) return fetchKey(key);
      if (!entry.pending && isStale(entry)) fetchKey(key).then(() => onUpdate(), () => {});
      return Promise.resolve(entry.data);
    },
    warm(keys) {
      warming ??= warmKeys(keys).finally(() => (warming = null));
      return warming;
    },
  };
}

const MARK_TAGS = { strong: "strong", em: "em", strike: "s", underline: "u", code: "code" };

function markText(text, marks = []) {
  let html = esc(text);
  for (const mark of marks) {
    if (MARK_TAGS[mark.type]) html = `<${MARK_TAGS[mark.type]}>${html}</${MARK_TAGS[mark.type]}>`;
    else if (mark.type === "subsup") html = mark.attrs?.type === "sub" ? `<sub>${html}</sub>` : `<sup>${html}</sup>`;
    else if (mark.type === "link") html = link(mark.attrs?.href, html);
  }
  return html;
}

function link(href, html) {
  if (!SAFE_HREF.test(href ?? "")) return html;
  return `<a href="${esc(href)}" target="_blank" rel="noopener noreferrer">${html}</a>`;
}

function plainText(node) {
  if (node.type === "text") return node.text ?? "";
  return (node.content ?? []).map(plainText).join("");
}

const WRAP = {
  paragraph: "p",
  blockquote: "blockquote",
  bulletList: "ul",
  orderedList: "ol",
  listItem: "li",
  table: "table",
  tableRow: "tr",
  tableHeader: "th",
  tableCell: "td",
  taskList: "ul",
  decisionList: "ul",
};

export function adfToHtml(node) {
  if (node == null) return "";
  if (typeof node === "string") return node.split(/\n{2,}/).map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`).join("");
  if (Array.isArray(node)) return node.map(adfToHtml).join("");
  const inner = adfToHtml(node.content ?? []);
  const attrs = node.attrs ?? {};
  switch (node.type) {
    case "text":
      return markText(node.text ?? "", node.marks);
    case "hardBreak":
      return "<br>";
    case "rule":
      return "<hr>";
    case "heading": {
      const tag = `h${Math.min(6, Math.max(1, Number(attrs.level) || 1) + 2)}`;
      return `<${tag}>${inner}</${tag}>`;
    }
    case "codeBlock":
      return `<pre><code>${esc(plainText(node))}</code></pre>`;
    case "mention":
      return `<span class="mention">${esc(attrs.text || "@someone")}</span>`;
    case "emoji":
      return esc(attrs.text || attrs.shortName || "");
    case "status":
      return `<span class="lozenge">${esc(attrs.text)}</span>`;
    case "date":
      return esc(Number.isFinite(Number(attrs.timestamp)) ? new Date(Number(attrs.timestamp)).toISOString().slice(0, 10) : "");
    case "inlineCard":
    case "blockCard":
    case "embedCard":
      return link(attrs.url, esc(attrs.url ?? ""));
    case "media":
      return `<span class="media">📎 ${esc(attrs.alt || "attachment")}</span>`;
    case "panel":
      return `<div class="adf-panel">${inner}</div>`;
    case "expand":
    case "nestedExpand":
      return `<details><summary>${esc(attrs.title || "More")}</summary>${inner}</details>`;
    case "taskItem":
      return `<li>${attrs.state === "DONE" ? "☑" : "☐"} ${inner}</li>`;
    case "decisionItem":
      return `<li>◆ ${inner}</li>`;
    default:
      return WRAP[node.type] ? `<${WRAP[node.type]}>${inner}</${WRAP[node.type]}>` : inner;
  }
}

const TONES = [
  ["bug", /bug|defect|incident/i],
  ["story", /story/i],
  ["epic", /epic/i],
  ["task", /task/i],
];

export function issueTone(typeName) {
  return TONES.find(([, pattern]) => pattern.test(typeName ?? ""))?.[0] ?? "other";
}

export function jiraIconUrl(iconUrl, jiraBaseUrl) {
  if (!iconUrl || !jiraBaseUrl) return null;
  try {
    const icon = new URL(iconUrl);
    const url = new URL(icon.pathname + icon.search, jiraBaseUrl);
    if (url.pathname.includes("/universal_avatar/")) url.searchParams.set("format", "svg");
    return url.href;
  } catch {
    return null;
  }
}

function commentsJson(key, comment, base) {
  const count = comment?.total ?? 0;
  if (!count) return null;
  const latest = comment.latest ?? null;
  const focus = latest?.id ? `?focusedCommentId=${encodeURIComponent(latest.id)}` : "";
  return {
    count,
    url: base ? `${base}/browse/${key}${focus}` : null,
    latestAt: latest?.at ?? null,
    latestBy: latest?.by ?? null,
  };
}

export function issueMeta(raw, jiraBaseUrl) {
  const f = raw.fields ?? {};
  const base = jiraBaseUrl?.replace(/\/$/, "");
  return {
    key: raw.key,
    url: base ? `${base}/browse/${raw.key}` : null,
    summary: f.summary ?? "",
    type: f.issuetype?.name ?? null,
    typeIcon: jiraIconUrl(f.issuetype?.iconUrl, base),
    tone: issueTone(f.issuetype?.name),
    status: f.status ? { name: f.status.name, category: f.status.statusCategory?.key ?? null } : null,
    priority: f.priority?.name ?? null,
    priorityIcon: jiraIconUrl(f.priority?.iconUrl, base),
    assignee: f.assignee?.displayName ?? null,
    labels: f.labels ?? [],
    comments: commentsJson(raw.key, f.comment, base),
  };
}

export function issueJson(raw, jiraBaseUrl) {
  return { ...issueMeta(raw, jiraBaseUrl), descriptionHtml: adfToHtml(raw.fields?.description) };
}
