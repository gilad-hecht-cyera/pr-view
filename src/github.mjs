import { execFileSync } from "node:child_process";

const PR_FIELDS = `
fragment pr on PullRequest {
  number title url isDraft createdAt updatedAt additions deletions
  reviewDecision mergeable mergeStateStatus headRefName baseRefName headRefOid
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

export function buildQuery(searches) {
  const parts = Object.keys(searches).map(
    (key) => `${key}: search(query: $${key}, type: ISSUE, first: 50) { nodes { ...pr } }`,
  );
  const vars = Object.keys(searches).map((key) => `$${key}: String!`).join(", ");
  return `query(${vars}) {
  viewer { login avatarUrl(size: 96) }
  ${parts.join("\n  ")}
}
${PR_FIELDS}`;
}

export function resolveToken() {
  if (process.env.GITHUB_TOKEN) return process.env.GITHUB_TOKEN;
  if (process.env.GH_TOKEN) return process.env.GH_TOKEN;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("No GitHub token: set GITHUB_TOKEN or log in with `gh auth login`");
  }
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
  if (!res.ok) throw new Error(`GitHub API ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const body = await res.json();
  if (body.errors?.length) throw new Error(`GitHub GraphQL: ${body.errors.map((e) => e.message).join("; ")}`);
  return body.data;
}

export async function fetchDashboardData({ token, searches = SEARCHES, extraQualifiers = "" }) {
  const entries = await Promise.all(
    Object.entries(searches).map(async ([key, q]) => {
      const data = await graphql(token, buildQuery({ [key]: q }), { [key]: `${q} ${extraQualifiers}`.trim() });
      return [key, data];
    }),
  );
  const viewer = entries[0][1].viewer;
  const results = Object.fromEntries(
    entries.map(([key, data]) => [key, data[key].nodes.filter((n) => n && n.number)]),
  );
  return { viewer, results };
}
