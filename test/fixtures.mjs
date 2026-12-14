export const ME = "me";
export const user = (login) => ({ __typename: "User", login, avatarUrl: `https://a/${login}` });
export const bot = (login) => ({ __typename: "Bot", login, avatarUrl: `https://a/${login}` });
export const viewer = { login: ME, avatarUrl: "https://a/me" };

let seq = 1;
export const nextId = (prefix) => `${prefix}_${seq++}`;

export const review = (author, state, oid = "head", at = "2026-12-01T00:00:00Z") => ({
  id: nextId("PRR"),
  url: `https://r/${seq}`,
  state,
  submittedAt: at,
  commit: { oid },
  author,
});

export const comment = (author) => ({ id: nextId("C"), url: `https://c/${seq}`, createdAt: "2026-12-01T00:00:00Z", author });

export const thread = (...comments) => ({
  id: nextId("T"),
  isResolved: false,
  path: "src/a.rs",
  comments: { totalCount: comments.length, nodes: comments.slice(-1) },
});

export function pr(overrides = {}) {
  const n = seq++;
  return {
    number: n,
    title: `[ABC-${n}] Thing ${n}`,
    url: `https://github.com/o/r/pull/${n}`,
    isDraft: false,
    updatedAt: `2026-12-0${(n % 9) + 1}T00:00:00Z`,
    additions: 1,
    deletions: 2,
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    headRefName: `me/ABC-${n}/x`,
    baseRefName: "main",
    headRefOid: "head",
    repository: { nameWithOwner: "o/r", name: "r" },
    author: user("alice"),
    labels: { nodes: [] },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS" } } }] },
    reviews: { nodes: [] },
    reviewRequests: { nodes: [] },
    reviewThreads: { nodes: [] },
    comments: { nodes: [] },
    ...overrides,
  };
}

export const rollup = (state) => ({ nodes: [{ commit: { statusCheckRollup: state && { state } } }] });
