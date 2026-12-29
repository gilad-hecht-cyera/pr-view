import { AGENT_NAMES } from "./agent.mjs";
import { DEFAULT_DEFER_DAYS, isDeferDays, MAX_DEFER_DAYS } from "./defer.mjs";
import { EVENT_KINDS, prKey } from "./events.mjs";
import { issueJson, JIRA_KEY_PATH, JiraError } from "./jira.mjs";
import { rowsByKey } from "./moves.mjs";
import { boardRows, customRows, enabled, featureList, moveRow, NOTIFY_ROLES, rowId, unknownKeys } from "./settings.mjs";
import { parseDuration, UNTIL, waitFor } from "./wait.mjs";
import { changesRequested, classifyMine, classifyReviewing, enrich, isApproved, isBot } from "./model.mjs";

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1)(?::\d+)?$/i;
const TRUSTED_FETCH_SITES = new Set(["same-origin", "none"]);
const DOT_SEGMENT = /^\.\.?$/;

export function isLocalHost(host) {
  return LOCAL_HOST.test(host ?? "");
}

export function isAllowedRequest(method, headers) {
  const site = headers["sec-fetch-site"];
  if (!site || TRUSTED_FETCH_SITES.has(site)) return true;
  return method === "GET" && headers["sec-fetch-mode"] === "navigate" && headers["sec-fetch-dest"] === "document";
}

export function refusalReason({ method, headers }) {
  if (!isLocalHost(headers.host)) return "Reach pr-view at localhost or 127.0.0.1";
  if (!isAllowedRequest(method, headers)) return "pr-view does not answer requests from other sites";
  return null;
}

export function parsePrRef(input) {
  const s = String(input ?? "").trim();
  const m =
    s.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/) ?? s.match(/^([\w.-]+)\/([\w.-]+)(?:#|\/pull\/|\/)(\d+)$/);
  if (!m) return null;
  const [, owner, repo, n] = m;
  if (DOT_SEGMENT.test(owner) || DOT_SEGMENT.test(repo)) return null;
  return { owner, repo, number: Number(n), key: `${owner}/${repo}#${n}` };
}

function reviewerJson(p) {
  return { login: p.login, state: p.state, requested: p.requested, bot: p.bot, at: p.at };
}

function core(card, role) {
  const { pr } = card;
  return {
    key: prKey(pr),
    url: pr.url,
    number: pr.number,
    repo: pr.repository.nameWithOwner,
    title: pr.title,
    jira: card.title.jira,
    role,
    author: pr.author?.login ?? null,
    draft: pr.isDraft,
    headRefName: pr.headRefName,
    baseRefName: pr.baseRefName,
    headRefOid: pr.headRefOid,
    ci: card.ci,
    ready: card.ready,
    approved: isApproved(pr, card.people),
    changesRequested: changesRequested(pr, card.people),
    reviewDecision: pr.reviewDecision,
    mergeStateStatus: pr.mergeStateStatus ?? null,
    mergeable: pr.mergeable,
    unresolvedThreads: card.unresolved,
    updatedAt: pr.updatedAt,
    reviewers: card.people.map(reviewerJson),
    teams: card.teams,
    ...(role === "mine" ? {} : { myReview: card.me }),
  };
}

export function cardJson(card, role) {
  return {
    ...core(card, role),
    column: card.column ?? null,
    ...(card.lane ? { lane: card.lane } : {}),
    ...(card.stackedOn ? { stackedOn: prKey({ repository: card.pr.repository, number: card.stackedOn }) } : {}),
  };
}

export function boardJson(model, meta = {}, deferredUntil = () => null, rowOf = () => null) {
  const entry = (card, role) => {
    const until = deferredUntil(prKey(card.pr));
    const row = rowOf(prKey(card.pr));
    return { ...cardJson(card, role), ...(until ? { deferredUntil: until } : {}), ...(row ? { row } : {}) };
  };
  return {
    ...meta,
    viewer: model.viewer.login,
    prs: [
      ...model.mine.map((c) => entry(c, "mine")),
      ...model.reviewing.map((c) => entry(c, "reviewing")),
      ...model.team.map((c) => entry(c, "team")),
    ],
  };
}

const CHECK_FAIL = new Set(["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE", "ERROR"]);
const CHECK_ORDER = { fail: 0, pending: 1, pass: 2, skipped: 3 };

export function checkJson(node) {
  if (node.__typename === "CheckRun") {
    const result =
      node.status !== "COMPLETED"
        ? "pending"
        : CHECK_FAIL.has(node.conclusion)
          ? "fail"
          : node.conclusion === "SKIPPED" || node.conclusion === "NEUTRAL"
            ? "skipped"
            : "pass";
    return {
      name: node.name,
      workflow: node.checkSuite?.workflowRun?.workflow?.name ?? null,
      result,
      conclusion: node.conclusion ?? node.status,
      required: Boolean(node.isRequired),
      url: node.detailsUrl ?? null,
    };
  }
  const result = node.state === "SUCCESS" ? "pass" : CHECK_FAIL.has(node.state) ? "fail" : "pending";
  return {
    name: node.context,
    workflow: null,
    result,
    conclusion: node.state,
    required: Boolean(node.isRequired),
    url: node.targetUrl ?? null,
  };
}

export function checksJson(rollup, { all = false } = {}) {
  const items = (rollup?.contexts?.nodes ?? [])
    .filter(Boolean)
    .map(checkJson)
    .sort((a, b) => CHECK_ORDER[a.result] - CHECK_ORDER[b.result] || Number(b.required) - Number(a.required));
  const counts = { pass: 0, fail: 0, pending: 0, skipped: 0 };
  for (const c of items) counts[c.result]++;
  return {
    state: rollup?.state ?? null,
    counts,
    items: all ? items : items.filter((c) => c.result === "fail" || c.result === "pending"),
  };
}

function commentJson(c) {
  return {
    id: c.id,
    url: c.url,
    author: c.author?.login ?? null,
    bot: isBot(c.author),
    createdAt: c.createdAt,
    body: c.body,
  };
}

function parseSince(since) {
  if (!since) return null;
  const ms = Date.parse(since);
  if (Number.isNaN(ms)) throw new HttpError(400, `Bad since: ${since} (use an ISO timestamp)`);
  return ms;
}

export function prDetailJson({ viewer, pr }, { threads = "open", since, author, checks = "problems" } = {}) {
  const me = viewer.login;
  const card = enrich(pr, me);
  const role = pr.author?.login === me ? "mine" : "reviewing";
  const sinceMs = parseSince(since);
  const needle = author?.toLowerCase();
  const wanted = (login, at) =>
    (!needle || (login ?? "").toLowerCase().includes(needle)) && (sinceMs == null || Date.parse(at) > sinceMs);

  return {
    ...core(card, role),
    viewer: me,
    state: pr.state,
    merged: pr.merged,
    column: role === "mine" ? classifyMine(pr, card.people) : classifyReviewing(card.me),
    checks: checksJson(pr.checks?.nodes?.[0]?.commit?.statusCheckRollup, { all: checks === "all" }),
    threads: (pr.threads?.nodes ?? [])
      .filter((t) => threads === "all" || !t.isResolved)
      .filter((t) => t.comments.nodes.some((c) => wanted(c.author?.login, c.createdAt)))
      .map((t) => ({
        id: t.id,
        path: t.path,
        line: t.line,
        resolved: t.isResolved,
        outdated: t.isOutdated,
        comments: t.comments.nodes.map(commentJson),
      })),
    comments: (pr.discussion?.nodes ?? []).filter((c) => wanted(c.author?.login, c.createdAt)).map(commentJson),
    reviews: (pr.reviewBodies?.nodes ?? [])
      .filter((r) => r.state !== "PENDING" && (r.body?.trim() || r.state !== "COMMENTED"))
      .filter((r) => wanted(r.author?.login, r.submittedAt))
      .map((r) => ({ ...commentJson({ ...r, createdAt: r.submittedAt }), state: r.state })),
  };
}

export const DEFAULT_WAIT_MS = 10 * 60_000;
export const MAX_WAIT_MS = 60 * 60_000;

function waitOptions(q) {
  const ref = requirePr(q.get("pr"));
  const until = q.get("until");
  if (!UNTIL.includes(until)) throw new HttpError(400, `Bad until: ${until} (one of ${UNTIL.join(", ")})`);
  const timeoutMs = q.has("timeout") ? parseDuration(q.get("timeout")) : DEFAULT_WAIT_MS;
  if (timeoutMs == null) throw new HttpError(400, `Bad timeout: ${q.get("timeout")} (e.g. 90s, 20m, 1h)`);
  const since = q.get("since") ?? undefined;
  parseSince(since);
  return {
    ref,
    until,
    since,
    timeoutMs: Math.min(timeoutMs, MAX_WAIT_MS),
    author: q.get("author") ?? undefined,
    head: q.get("head") ?? undefined,
  };
}

const MAX_BODY = 16 * 1024;
const MAX_AGENT_SESSION_BODY = 256 * 1024;

async function readJson(req, maxBytes = MAX_BODY) {
  if (!/^application\/json\b/.test(req.headers["content-type"] ?? "")) {
    throw new HttpError(415, "Send the body as application/json");
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > maxBytes) throw new HttpError(413, "Body too large");
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
  } catch {
    throw new HttpError(400, "Body is not valid JSON");
  }
}

function sendJson(res, status, body) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(`${JSON.stringify(body, null, 2)}\n`);
}

function requirePr(input) {
  const ref = parsePrRef(input);
  if (!ref) throw new HttpError(400, `Not a PR reference: ${input} (use a URL or owner/repo#123)`);
  return ref;
}

function agentSessionRequest(body) {
  const ref = requirePr(body.pr);
  if (!AGENT_NAMES.includes(body.agent)) throw new HttpError(400, `Bad agent: ${body.agent} (one of ${AGENT_NAMES.join(", ")})`);
  const prompt = String(body.prompt ?? "").trim();
  if (!prompt) throw new HttpError(400, "The prompt is empty");
  return { ref, agent: body.agent, prompt };
}

function deferRequest(body, defaultDays) {
  const ref = requirePr(body.pr);
  const days = body.days ?? defaultDays;
  if (!isDeferDays(days)) throw new HttpError(400, `Bad days: ${days} (a number above 0 and at most ${MAX_DEFER_DAYS})`);
  return { ref, days };
}

const NO_DEFERRALS = { until: () => null };
const NO_MOVES = { movedTo: () => undefined };
const NO_JIRA = {
  async view() {
    throw new HttpError(503, "This server has no Jira connection");
  },
};

function moveRequest(body, config) {
  const ref = requirePr(body.pr);
  const isKnownRow = body.row === null || customRows(config).some((row) => row.name === body.row);
  if (!isKnownRow) throw new HttpError(400, `Bad row: ${body.row} (a custom row's name, or null to put the PR back)`);
  return { ref, row: body.row };
}

function rowMoveRequest(body, config) {
  const ids = boardRows(config).map(rowId);
  if (!ids.includes(body.row)) throw new HttpError(400, `Bad row: ${body.row} (one of ${ids.join(", ")})`);
  const before = body.before ?? null;
  if (before !== null && (!ids.includes(before) || before === body.row)) {
    throw new HttpError(400, `Bad before: ${before} (another row, or null for the bottom)`);
  }
  return { row: body.row, before };
}

function requireFeature(settings, key, label) {
  if (!enabled(settings.current, key)) throw new HttpError(403, `The ${label} feature is off: turn on features.${key} in /settings`);
}

const READ_ONLY_SETTINGS = {
  path: null,
  current: {},
  async save() {
    throw new HttpError(503, "This server has no settings file");
  },
};

export function settingsJson(settings) {
  return {
    path: settings.path,
    settings: settings.current,
    features: featureList(settings.current),
    eventKinds: EVENT_KINDS,
    notifyRoles: NOTIFY_ROLES,
    unknownKeys: unknownKeys(settings.current),
  };
}

export function createApi({
  store,
  events,
  boot,
  currentModel,
  fetchPr,
  requestReview,
  settings = READ_ONLY_SETTINGS,
  agentPrompt,
  launchAgent,
  deferrals = NO_DEFERRALS,
  moves = NO_MOVES,
  jira = NO_JIRA,
  refreshSoon = () => {},
  nextPoll,
  now,
  pause,
  logError = console.error,
}) {
  const deferredUntil = (key) => (enabled(settings.current, "defer") ? deferrals.until(key) : null);
  const rowOfIn = (model) => {
    const rows = rowsByKey(model, moves.movedTo, settings.current);
    return (key) => rows.get(key) ?? null;
  };
  const routes = [
    {
      method: "GET",
      path: /^\/api\/prs$/,
      async run() {
        if (!(await store.ready())) throw new HttpError(503, store.state.error ?? "no data yet");
        const model = currentModel();
        return boardJson(model, { fetchedAt: store.state.fetchedAt, boot, cursor: events.cursor }, deferredUntil, rowOfIn(model));
      },
    },
    {
      method: "GET",
      path: /^\/api\/pr\/([\w.-]+)\/([\w.-]+)\/(\d+)$/,
      async run(url, [, owner, repo, n]) {
        const raw = await fetchPr({ owner, repo, number: Number(n) });
        if (!raw) throw new HttpError(404, `No PR ${owner}/${repo}#${n}`);
        const q = url.searchParams;
        return prDetailJson(raw, {
          threads: q.get("threads") ?? "open",
          since: q.get("since"),
          author: q.get("author"),
          checks: q.get("checks") ?? "problems",
        });
      },
    },
    {
      method: "GET",
      path: /^\/api\/events$/,
      async run(url) {
        const q = url.searchParams;
        const sameBoot = !q.get("boot") || q.get("boot") === boot;
        const since = sameBoot ? Number(q.get("since")) || 0 : 0;
        const pr = q.get("pr") ? requirePr(q.get("pr")).key : undefined;
        const kinds = q.get("kind")?.split(",").filter(Boolean);
        return { boot, cursor: events.cursor, events: events.since(since, { pr, kinds }) };
      },
    },
    {
      method: "GET",
      path: /^\/api\/wait$/,
      async run(url, _match, _req, res) {
        const { ref, ...opts } = waitOptions(url.searchParams);
        let closed = false;
        res.on("close", () => (closed = true));
        const fetchDetail = async ({ since }) => {
          const raw = await fetchPr({ owner: ref.owner, repo: ref.repo, number: ref.number });
          return raw && prDetailJson(raw, { since, threads: opts.until === "comment" ? "all" : "open" });
        };
        const deps = { fetchDetail, nextPoll, ...(now ? { now } : {}), ...(pause ? { pause } : {}) };
        return { key: ref.key, ...(await waitFor(deps, { ...opts, isCancelled: () => closed })) };
      },
    },
    {
      method: "POST",
      path: /^\/api\/review-request$/,
      async run(_url, _match, req) {
        if (!enabled(settings.current, "addPr")) {
          throw new HttpError(403, "The Add PR feature is off: turn on features.addPr in /settings");
        }
        const ref = requirePr((await readJson(req)).pr);
        if (!(await store.ready())) throw new HttpError(503, store.state.error ?? "no data yet");
        const login = store.state.data.viewer.login;
        const pr = await requestReview({ owner: ref.owner, repo: ref.repo, number: ref.number, login });
        refreshSoon();
        return { key: ref.key, url: pr.url, title: pr.title, reviewer: login };
      },
    },
    {
      method: "GET",
      path: /^\/api\/settings$/,
      async run() {
        return settingsJson(settings);
      },
    },
    {
      method: "PUT",
      path: /^\/api\/settings$/,
      async run(_url, _match, req) {
        await settings.save(await readJson(req));
        return settingsJson(settings);
      },
    },
    {
      method: "GET",
      path: /^\/api\/pr\/([\w.-]+)\/([\w.-]+)\/(\d+)\/agent-prompt$/,
      async run(_url, [, owner, repo, n]) {
        requireFeature(settings, "sendToAgent", "Send to agent");
        const raw = await fetchPr({ owner, repo, number: Number(n) });
        if (!raw) throw new HttpError(404, `No PR ${owner}/${repo}#${n}`);
        const detail = prDetailJson(raw);
        return { key: detail.key, prompt: await agentPrompt(detail) };
      },
    },
    {
      method: "POST",
      path: /^\/api\/agent-session$/,
      async run(_url, _match, req) {
        requireFeature(settings, "sendToAgent", "Send to agent");
        const session = agentSessionRequest(await readJson(req, MAX_AGENT_SESSION_BODY));
        await launchAgent(session);
        return { key: session.ref.key, agent: session.agent };
      },
    },
    {
      method: "GET",
      path: JIRA_KEY_PATH,
      async run(_url, [, key]) {
        requireFeature(settings, "jiraPreview", "Jira preview");
        return issueJson(await jira.view(key), settings.current.jiraBaseUrl);
      },
    },
    {
      method: "POST",
      path: /^\/api\/defer$/,
      async run(_url, _match, req) {
        requireFeature(settings, "defer", "Defer PRs");
        const { ref, days } = deferRequest(await readJson(req), settings.current.deferDays ?? DEFAULT_DEFER_DAYS);
        return { key: ref.key, until: await deferrals.defer(ref.key, days) };
      },
    },
    {
      method: "POST",
      path: /^\/api\/undefer$/,
      async run(_url, _match, req) {
        requireFeature(settings, "defer", "Defer PRs");
        const ref = requirePr((await readJson(req)).pr);
        return { key: ref.key, wasDeferred: await deferrals.undefer(ref.key) };
      },
    },
    {
      method: "POST",
      path: /^\/api\/move$/,
      async run(_url, _match, req) {
        requireFeature(settings, "customRows", "Custom rows");
        const { ref, row } = moveRequest(await readJson(req), settings.current);
        return { key: ref.key, row: await moves.move(ref.key, row) };
      },
    },
    {
      method: "POST",
      path: /^\/api\/rows\/move$/,
      async run(_url, _match, req) {
        requireFeature(settings, "customRows", "Custom rows");
        const { row, before } = rowMoveRequest(await readJson(req), settings.current);
        const rows = moveRow(boardRows(settings.current), row, before);
        await settings.save({ ...settings.current, rows });
        return { rows: rows.map(rowId) };
      },
    },
  ];

  return async function handle(req, res, url) {
    if (!url.pathname.startsWith("/api/")) return false;
    const matching = routes.filter((r) => r.path.test(url.pathname));
    const route = matching.find((r) => r.method === req.method);
    try {
      if (!matching.length) throw new HttpError(404, `No route ${url.pathname}`);
      if (!route) throw new HttpError(405, `Use ${matching.map((r) => r.method).join(" or ")} for ${url.pathname}`);
      sendJson(res, 200, await route.run(url, url.pathname.match(route.path), req, res));
    } catch (err) {
      const status = err instanceof HttpError || err instanceof JiraError || (err.status >= 400 && err.status < 500) ? err.status : 502;
      if (status >= 500) logError(err);
      sendJson(res, status, {
        error: String(err.message ?? err),
        ...(err.errors ? { errors: err.errors } : {}),
        ...(err.setup ? { setup: err.setup } : {}),
      });
    }
    return true;
  };
}
