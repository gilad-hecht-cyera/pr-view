import { activeLanes, enabled } from "./settings.mjs";

const JIRA_KEY = /^[A-Z][A-Z0-9]+-\d+$/;
const JIRA_ANYWHERE = /\b([A-Z][A-Z0-9]+-\d+)\b/;
const JIRA_IN_BRANCH = /(?:^|[/_-])([A-Za-z][A-Za-z0-9]*)[-_](\d+)(?=$|[/_-])/;
const DECISIVE = new Set(["APPROVED", "CHANGES_REQUESTED", "DISMISSED"]);

export function parseTitle(title, branch = "") {
  let rest = title.trim();
  const tags = [];
  let jira = null;
  for (;;) {
    const m = rest.match(/^\[([^\]]+)\]\s*/);
    if (!m) break;
    const tag = m[1].trim();
    if (!jira && JIRA_KEY.test(tag)) jira = tag;
    else tags.push(tag);
    rest = rest.slice(m[0].length);
  }
  if (!jira) jira = title.match(JIRA_ANYWHERE)?.[1] ?? jiraFromBranch(branch);
  return { jira, tags, text: rest || title };
}

function jiraFromBranch(branch) {
  const m = branch.match(JIRA_IN_BRANCH);
  return m ? `${m[1].toUpperCase()}-${m[2]}` : null;
}

export function isBot(actor) {
  return actor?.__typename === "Bot" || /\[bot\]$/.test(actor?.login ?? "");
}

export function reviewers(pr) {
  const authorLogin = pr.author?.login;
  const byLogin = new Map();
  for (const r of pr.reviews?.nodes ?? []) {
    const login = r.author?.login;
    if (!login || login === authorLogin || r.state === "PENDING") continue;
    const cur = byLogin.get(login) ?? {
      login,
      avatarUrl: r.author.avatarUrl,
      bot: isBot(r.author),
      state: null,
      at: null,
      requested: false,
    };
    if (DECISIVE.has(r.state)) cur.state = r.state;
    else if (!cur.state) cur.state = "COMMENTED";
    cur.at = r.submittedAt;
    byLogin.set(login, cur);
  }
  const teams = [];
  for (const { requestedReviewer: rr } of pr.reviewRequests?.nodes ?? []) {
    if (!rr) continue;
    if (rr.__typename === "Team") {
      teams.push(rr.name);
      continue;
    }
    const cur = byLogin.get(rr.login) ?? {
      login: rr.login,
      avatarUrl: rr.avatarUrl,
      bot: isBot(rr),
      state: null,
      at: null,
      requested: false,
    };
    cur.requested = true;
    byLogin.set(rr.login, cur);
  }
  const people = [...byLogin.values()].sort(
    (a, b) => Number(a.bot) - Number(b.bot) || stateRank(a) - stateRank(b),
  );
  return { people, teams };
}

function stateRank(p) {
  return { APPROVED: 0, CHANGES_REQUESTED: 1, COMMENTED: 2, DISMISSED: 3 }[p.state] ?? 4;
}

export function myReview(pr, me) {
  const mine = (pr.reviews?.nodes ?? []).filter((r) => r.author?.login === me && r.state !== "PENDING");
  const rerequested = (pr.reviewRequests?.nodes ?? []).some((n) => n.requestedReviewer?.login === me);
  if (!mine.length) return { reviewed: false, rerequested };
  const last = mine[mine.length - 1];
  const decisive = [...mine].reverse().find((r) => DECISIVE.has(r.state));
  return {
    reviewed: true,
    state: decisive?.state ?? "COMMENTED",
    at: last.submittedAt,
    stale: Boolean(last.commit?.oid && pr.headRefOid && last.commit.oid !== pr.headRefOid),
    rerequested,
  };
}

export function ciState(pr) {
  const s = pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
  if (!s) return null;
  if (s === "SUCCESS") return "pass";
  if (s === "FAILURE" || s === "ERROR") return "fail";
  return "pending";
}

export function unresolvedThreads(pr) {
  return (pr.reviewThreads?.nodes ?? []).filter((t) => !t.isResolved).length;
}

export function threadsAwaitingAuthor(pr) {
  const author = pr.author?.login;
  return (pr.reviewThreads?.nodes ?? []).filter(
    (t) => !t.isResolved && t.comments?.nodes?.at(-1)?.author?.login !== author,
  ).length;
}

export function changesRequested(pr, people = reviewers(pr).people) {
  return pr.reviewDecision === "CHANGES_REQUESTED" || people.some((p) => !p.bot && p.state === "CHANGES_REQUESTED");
}

export function isApproved(pr, people = reviewers(pr).people) {
  if (changesRequested(pr, people)) return false;
  return pr.reviewDecision === "APPROVED" || (!pr.reviewDecision && people.some((p) => !p.bot && p.state === "APPROVED"));
}

const MERGEABLE_STATES = new Set(["CLEAN", "HAS_HOOKS"]);

export function isReady(pr, people = reviewers(pr).people) {
  return !pr.isDraft && isApproved(pr, people) && ciState(pr) === "pass" && MERGEABLE_STATES.has(pr.mergeStateStatus);
}

export function classifyMine(pr, people = reviewers(pr).people) {
  if (pr.isDraft) return "draft";
  if (changesRequested(pr, people)) return "attention";
  if (isApproved(pr, people)) return "approved";
  if (threadsAwaitingAuthor(pr) > 0) return "attention";
  return "review";
}

export function classifyReviewing(mine) {
  if (!mine.reviewed) return "todo";
  if (mine.rerequested || mine.stale) return "rereview";
  return "done";
}

const RULE_MATCHERS = {
  branch: (pr, text) => pr.headRefName.includes(text),
  label: (pr, name) => pr.labels?.nodes?.some((label) => label.name === name),
  base: (pr, text) => pr.baseRefName.includes(text),
  author: (pr, login) => pr.author?.login?.toLowerCase() === login.toLowerCase(),
  repo: (pr, text) => pr.repository.nameWithOwner.includes(text),
};

export const RULE_KEYS = Object.keys(RULE_MATCHERS);

export function matchesRule(pr, rule) {
  return Object.entries(RULE_MATCHERS).some(([key, matches]) => rule[key] && matches(pr, rule[key]));
}

export function matchLane(pr, lanes) {
  return lanes.find((lane) => matchesRule(pr, lane))?.name ?? null;
}

export function relativeTime(iso, now = Date.now()) {
  if (!iso) return "";
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.round(h / 24);
  if (d < 30) return `${d}d ago`;
  return `${Math.round(d / 30)}mo ago`;
}

export function timeUntil(iso, now = Date.now()) {
  const m = Math.max(1, Math.round((new Date(iso).getTime() - now) / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h`;
  return `${Math.round(h / 24)}d`;
}

function byUpdated(a, b) {
  return b.updatedAt.localeCompare(a.updatedAt);
}

function branchKey(pr, branch) {
  return `${pr.repository.nameWithOwner}:${branch}`;
}

function dedupe(prs) {
  const seen = new Map();
  for (const pr of prs) seen.set(pr.url, pr);
  return [...seen.values()];
}

export function enrich(pr, me) {
  const { people, teams } = reviewers(pr);
  return {
    pr,
    title: parseTitle(pr.title, pr.headRefName),
    people,
    teams,
    ci: ciState(pr),
    ready: isReady(pr, people),
    unresolved: unresolvedThreads(pr),
    me: myReview(pr, me),
  };
}

export function buildModel({ viewer, results }, config = {}) {
  const me = viewer.login;
  const lanes = activeLanes(config);
  const mineRaw = dedupe(results.mine ?? []);
  const headToNumber = new Map(mineRaw.map((pr) => [branchKey(pr, pr.headRefName), pr.number]));

  const mine = mineRaw.sort(byUpdated).map((pr) => {
    const card = enrich(pr, me);
    card.column = classifyMine(pr, card.people);
    card.lane = matchLane(pr, lanes) ?? config.defaultLane ?? "My PRs";
    card.stackedOn = headToNumber.get(branchKey(pr, pr.baseRefName)) ?? null;
    return card;
  });

  const reviewingRaw = dedupe([...(results.requested ?? []), ...(results.reviewed ?? [])]).filter(
    (pr) => pr.author?.login !== me,
  );
  const reviewing = reviewingRaw.sort(byUpdated).map((pr) => {
    const card = enrich(pr, me);
    card.column = classifyReviewing(card.me);
    return card;
  });

  const taken = new Set([...mineRaw, ...reviewingRaw].map((pr) => pr.url));
  const team = (enabled(config, "teamQueue") ? dedupe(results.team ?? []) : [])
    .filter((pr) => !taken.has(pr.url) && pr.author?.login !== me)
    .sort(byUpdated)
    .map((pr) => enrich(pr, me));

  const laneNames = [...new Set([config.defaultLane ?? "My PRs", ...lanes.map((l) => l.name)])];
  return { viewer, mine, reviewing, team, laneNames };
}
