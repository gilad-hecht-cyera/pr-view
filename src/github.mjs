import { execFileSync } from "node:child_process";

const PR_FIELDS = `
fragment pr on PullRequest {
  id number title url isDraft createdAt updatedAt additions deletions
  reviewDecision headRefName baseRefName headRefOid
  repository { nameWithOwner name }
  author { __typename login avatarUrl(size: 64) }
  labels(first: 10) { nodes { name color } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  reviews(last: 60) {
    nodes {
      id url state submittedAt
      commit { oid }
      author { __typename login avatarUrl(size: 64) }
    }
  }
  comments(last: 10) { nodes { id url createdAt author { __typename login } } }
  reviewRequests(first: 30) {
    nodes {
      requestedReviewer {
        __typename
        ... on User { login avatarUrl(size: 64) }
        ... on Bot { login avatarUrl(size: 64) }
        ... on Team { name slug }
      }
    }
  }
  reviewThreads(first: 60) {
    nodes {
      id isResolved path
      comments(last: 1) { totalCount nodes { id url createdAt author { __typename login } } }
    }
  }
}`;

export const SEARCHES = {
  mine: "is:pr is:open archived:false author:@me",
  requested: "is:pr is:open archived:false user-review-requested:@me",
  reviewed: "is:pr is:open archived:false reviewed-by:@me -author:@me",
  team: "is:pr is:open archived:false review-requested:@me -user-review-requested:@me -reviewed-by:@me -author:@me",
};

const LITE_FIELDS = `
fragment lite on PullRequest {
  id number state updatedAt isDraft reviewDecision headRefOid
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

// GitHub can time out computing mergeability even for a handful of PRs.
// Keep these checks independent of membership and the rest of the card data.
export const MERGE_QUERY = `query($ids: [ID!]!) {
  rateLimit { cost remaining resetAt }
  nodes(ids: $ids) { ... on PullRequest { id headRefOid mergeable mergeStateStatus } }
}`;

export function buildLiteQuery(searches) {
  const parts = Object.keys(searches).map(
    (key) => `${key}: search(query: $${key}, type: ISSUE, first: 50) { nodes { ...lite } }`,
  );
  const vars = Object.keys(searches).map((key) => `$${key}: String!`).join(", ");
  return `query(${vars}) {
  rateLimit { cost remaining resetAt }
  viewer { login avatarUrl(size: 96) }
  ${parts.join("\n  ")}
}
${LITE_FIELDS}`;
}

export const DETAILS_QUERY = `query($ids: [ID!]!) {
  rateLimit { cost remaining resetAt }
  nodes(ids: $ids) { ... on PullRequest { ...pr } }
}
${PR_FIELDS}`;

export const PULSE_QUERY = `query($ids: [ID!]!) {
  rateLimit { cost remaining resetAt }
  nodes(ids: $ids) { ... on PullRequest { ...lite } }
}
${LITE_FIELDS}`;

const KEYCHAIN_SERVICE = "pr-view";

const TOKEN_COMMANDS = [
  ["security", ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-w"]],
  ["gh", ["auth", "token"]],
];

function runQuietly(command, args) {
  return execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
}

function tokenFrom(run, command, args) {
  try {
    return run(command, args).trim();
  } catch {
    return "";
  }
}

export function resolveToken({ env = process.env, run = runQuietly } = {}) {
  if (env.GITHUB_TOKEN) return env.GITHUB_TOKEN;
  if (env.GH_TOKEN) return env.GH_TOKEN;
  for (const [command, args] of TOKEN_COMMANDS) {
    const token = tokenFrom(run, command, args);
    if (token) return token;
  }
  throw new Error(
    `No GitHub token: set GITHUB_TOKEN, add a \`${KEYCHAIN_SERVICE}\` Keychain item, or log in with \`gh auth login\``,
  );
}

async function graphql(token, query, variables) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      authorization: `bearer ${token}`,
      "content-type": "application/json",
      "user-agent": "pr-view",
    },
    body: JSON.stringify({ query, variables }),
  });
  if (!res.ok) throw new GitHubError(res.status, `GitHub API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();
  if (body.errors?.length) {
    throw Object.assign(new Error(`GitHub GraphQL: ${body.errors.map((e) => e.message).join("; ")}`), {
      errors: body.errors,
      data: body.data,
    });
  }
  return body.data;
}

function chunks(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

function partialNodes(err) {
  if (err.data && err.errors?.every((e) => e.type === "NOT_FOUND")) return err.data;
  throw err;
}

const isOpen = (n) => n?.id && n.number && n.state === "OPEN";
const rollupState = (n) => n.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state;
const mergeInputs = (n) => [n.headRefOid, n.isDraft, n.reviewDecision, rollupState(n)].join(" ");

export function createDashboardFetcher({
  token,
  searches = SEARCHES,
  extraQualifiers = "",
  fullEveryMs = 10 * 60_000,
  batchSize = 25,
  mergeBatchSize = 10,
  pulseBatchSize = 50,
  now = Date.now,
  request = (query, variables) => graphql(token, query, variables),
}) {
  const details = new Map();
  let lastFull = -Infinity;
  let last = null;
  const stats = { rateLimit: null, fetched: 0, full: false, pulse: false, closed: 0 };

  async function refreshMergeState(ids) {
    let data;
    try {
      data = await request(MERGE_QUERY, { ids });
    } catch (err) {
      if (!(err instanceof SyntaxError || [502, 503, 504].includes(err.status))) throw err;
      console.warn(`Merge state unavailable for ${ids.length} PRs: ${err.message.split("\n")[0]}`);
      data = { nodes: [] };
    }
    if (data.rateLimit) stats.rateLimit = data.rateLimit;
    const states = new Map(data.nodes.filter(Boolean).map(node => [node.id, node]));
    for (const id of ids) {
      const pr = details.get(id);
      if (!pr) continue;
      const node = states.get(id);
      // Never report a cached "ready to merge" if the check failed or the head moved.
      const state = node?.headRefOid === pr.headRefOid ? node : null;
      details.set(id, { ...pr, mergeable: state?.mergeable ?? "UNKNOWN", mergeStateStatus: state?.mergeStateStatus ?? "UNKNOWN" });
    }
  }

  async function checkMergeState(ids) {
    const batches = chunks([...ids].filter((id) => details.has(id)), mergeBatchSize);
    for (const pair of chunks(batches, 2)) await Promise.all(pair.map(refreshMergeState));
  }

  async function syncDetails(found, doFull) {
    const seen = new Map(Object.values(found).flat().map((n) => [n.id, n]));
    const changed = (n) => {
      const d = details.get(n.id);
      return !d || d.updatedAt !== n.updatedAt || d.headRefOid !== n.headRefOid;
    };
    const stale = [...seen.values()].filter((n) => doFull || changed(n)).map((n) => n.id);
    for (const ids of chunks(stale, batchSize)) {
      const data = await request(DETAILS_QUERY, { ids });
      if (data.rateLimit) stats.rateLimit = data.rateLimit;
      for (const pr of data.nodes ?? []) if (pr?.id) details.set(pr.id, doFull ? pr : withKnownMergeState(pr));
    }
    if (doFull) lastFull = now();
    for (const id of details.keys()) if (!seen.has(id)) details.delete(id);
    stats.fetched = stale.length;
    stats.full = doFull;
  }

  function withKnownMergeState(pr) {
    const known = details.get(pr.id);
    if (known?.headRefOid !== pr.headRefOid || !known.mergeStateStatus) return pr;
    return { ...pr, mergeable: known.mergeable, mergeStateStatus: known.mergeStateStatus };
  }

  function result() {
    const merged = (n) => (details.has(n.id) ? { ...details.get(n.id), ...n } : null);
    const results = Object.fromEntries(Object.entries(last.found).map(([k, nodes]) => [k, nodes.map(merged).filter(Boolean)]));
    return { viewer: last.viewer, results };
  }

  async function poll(full) {
    const vars = Object.fromEntries(Object.entries(searches).map(([k, q]) => [k, `${q} ${extraQualifiers}`.trim()]));
    const lite = await request(buildLiteQuery(searches), vars);
    stats.rateLimit = lite.rateLimit ?? null;
    const found = Object.fromEntries(Object.keys(searches).map((k) => [k, lite[k].nodes.filter(isOpen)]));
    stats.pulse = false;
    stats.closed = 0;
    await syncDetails(found, full || now() - lastFull >= fullEveryMs);
    // Check personal PRs every poll, and team PRs when new, changed or missing a result.
    const check = new Set();
    for (const [key, nodes] of Object.entries(found)) {
      for (const { id } of nodes) {
        const pr = details.get(id);
        if (pr && (key !== "team" || !pr.mergeStateStatus || pr.mergeStateStatus === "UNKNOWN")) check.add(id);
      }
    }
    await checkMergeState(check);
    last = { viewer: lite.viewer, found };
    return result();
  }

  async function pulse() {
    const before = new Map(Object.values(last.found).flat().map((n) => [n.id, n]));
    const live = new Map();
    for (const ids of chunks([...before.keys()], pulseBatchSize)) {
      const data = await request(PULSE_QUERY, { ids }).catch(partialNodes);
      if (data.rateLimit) stats.rateLimit = data.rateLimit;
      for (const n of data.nodes ?? []) if (n?.id) live.set(n.id, n);
    }
    const found = Object.fromEntries(
      Object.entries(last.found).map(([k, nodes]) => [k, nodes.map((n) => live.get(n.id)).filter(isOpen)]),
    );
    const open = new Map(Object.values(found).flat().map((n) => [n.id, n]));
    stats.pulse = true;
    stats.closed = before.size - open.size;
    await syncDetails(found, false);
    const moved = [...open.values()].filter((n) => mergeInputs(n) !== mergeInputs(before.get(n.id))).map((n) => n.id);
    await checkMergeState(moved);
    last = { ...last, found };
    return result();
  }

  async function fetchDashboard({ full = false, pulse: wantsPulse = false } = {}) {
    return wantsPulse && last && !full ? pulse() : poll(full);
  }

  return Object.assign(fetchDashboard, { stats, canPulse: () => last != null });
}

const ACTOR = "author { __typename login }";
const CHECK_NODES = `nodes {
  __typename
  ... on CheckRun { name status conclusion detailsUrl isRequired(pullRequestNumber: $number) checkSuite { workflowRun { workflow { name } } } }
  ... on StatusContext { context state targetUrl isRequired(pullRequestNumber: $number) }
}
pageInfo { hasNextPage endCursor }`;

const DETAIL_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      ...pr
      state merged mergeable mergeStateStatus
      checks: commits(last: 1) { nodes { commit { statusCheckRollup { state contexts(first: 100) { ${CHECK_NODES} } } } } }
      threads: reviewThreads(first: 100) {
        nodes {
          id isResolved isOutdated path line
          comments(first: 50) { nodes { id url createdAt body ${ACTOR} } }
        }
      }
      discussion: comments(last: 100) { nodes { id url createdAt body ${ACTOR} } }
      reviewBodies: reviews(last: 60) { nodes { id url state submittedAt body ${ACTOR} } }
    }
  }
}
${PR_FIELDS}`;

const CHECKS_PAGE_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100, after: $after) { ${CHECK_NODES} } } } } }
    }
  }
}`;

const rollupOf = (pr) => pr?.commits?.nodes?.[0]?.commit?.statusCheckRollup;

export async function fetchPr({ token, owner, repo, number }) {
  const data = await graphql(token, DETAIL_QUERY, { owner, repo, number });
  const pr = data.repository?.pullRequest;
  if (!pr) return null;
  const contexts = rollupOf({ commits: pr.checks })?.contexts;
  let page = contexts?.pageInfo;
  while (page?.hasNextPage) {
    const more = await graphql(token, CHECKS_PAGE_QUERY, { owner, repo, number, after: page.endCursor });
    const next = rollupOf(more.repository.pullRequest).contexts;
    contexts.nodes.push(...next.nodes);
    page = next.pageInfo;
  }
  return { viewer: data.viewer, pr };
}

export class GitHubError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export async function requestReview({ token, owner, repo, number, login, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/requested_reviewers`, {
    method: "POST",
    headers: {
      authorization: `bearer ${token}`,
      accept: "application/vnd.github+json",
      "content-type": "application/json",
      "user-agent": "pr-view",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({ reviewers: [login] }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) {
    const details = (body.errors ?? []).map((e) => e.message ?? e).filter(Boolean);
    throw new GitHubError(res.status, [body.message ?? `GitHub API ${res.status}`, ...details].join(": "));
  }
  if (!(body.requested_reviewers ?? []).some((r) => r.login === login)) {
    throw new GitHubError(422, `GitHub did not add ${login} as a reviewer`);
  }
  return { url: body.html_url, title: body.title };
}

export async function fetchJobLog({ token, owner, repo, jobId, fetchImpl = fetch }) {
  const res = await fetchImpl(`https://api.github.com/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, {
    headers: {
      authorization: `bearer ${token}`,
      accept: "application/vnd.github+json",
      "user-agent": "pr-view",
      "x-github-api-version": "2022-11-28",
    },
    redirect: "manual",
  });
  const location = res.status === 302 ? res.headers.get("location") : null;
  const log = location ? await fetchImpl(location) : res;
  if (!log.ok) throw new GitHubError(log.status, `GitHub API ${log.status} for the log of job ${jobId}`);
  return log.text();
}
