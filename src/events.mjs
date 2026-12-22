import { changesRequested, isApproved, isBot, isReady } from "./model.mjs";

export const EVENT_KINDS = [
  "ready",
  "approved",
  "changes_requested",
  "ci_passed",
  "ci_failed",
  "review",
  "comment",
  "review_requested",
  "removed",
];

export function prKey(pr) {
  return `${pr.repository.nameWithOwner}#${pr.number}`;
}

function actor(node, me) {
  return {
    id: node.id,
    url: node.url,
    author: node.author?.login ?? null,
    bot: isBot(node.author),
    mine: node.author?.login === me,
  };
}

export function statusOf(card, role, me) {
  const { pr } = card;
  return {
    key: prKey(pr),
    url: pr.url,
    number: pr.number,
    repo: pr.repository.nameWithOwner,
    title: pr.title,
    role,
    ci: card.ci,
    ready: card.ready,
    mergeUnknown: pr.mergeStateStatus === "UNKNOWN",
    readyIfMergeable: isReady({ ...pr, mergeStateStatus: "CLEAN" }, card.people),
    approved: isApproved(pr, card.people),
    changesRequested: changesRequested(pr, card.people),
    requested: (pr.reviewRequests?.nodes ?? []).some((n) => n.requestedReviewer?.login === me),
    reviews: (pr.reviews?.nodes ?? [])
      .filter((r) => r.id && r.state !== "PENDING")
      .map((r) => ({ ...actor(r, me), state: r.state })),
    threads: (pr.reviewThreads?.nodes ?? [])
      .filter((t) => t.id)
      .map((t) => {
        const last = t.comments?.nodes?.at(-1);
        return {
          id: t.id,
          path: t.path ?? null,
          total: t.comments?.totalCount ?? t.comments?.nodes?.length ?? 0,
          last: last?.id ? actor(last, me) : null,
        };
      }),
    comments: (pr.comments?.nodes ?? []).filter((c) => c.id).map((c) => actor(c, me)),
  };
}

export function snapshot(model) {
  const me = model.viewer.login;
  const out = new Map();
  for (const [role, cards] of [
    ["mine", model.mine],
    ["reviewing", model.reviewing],
    ["team", model.team],
  ]) {
    for (const card of cards ?? []) {
      const s = statusOf(card, role, me);
      if (!out.has(s.key)) out.set(s.key, s);
    }
  }
  return out;
}

function ref(s) {
  return { key: s.key, url: s.url, number: s.number, repo: s.repo, title: s.title, role: s.role };
}

function who(a) {
  return { author: a.author, bot: a.bot, url: a.url };
}

export function diff(prev, next) {
  const events = [];
  const emit = (s, kind, detail = {}) => events.push({ kind, pr: ref(s), ...detail });

  for (const [key, s] of next) {
    const p = prev.get(key);
    if (!p) {
      if (s.requested) emit(s, "review_requested");
      continue;
    }
    if (!p.ready && s.ready) emit(s, "ready");
    if (!p.approved && s.approved) emit(s, "approved");
    if (!p.changesRequested && s.changesRequested) emit(s, "changes_requested");
    if (p.ci !== s.ci && s.ci === "pass") emit(s, "ci_passed");
    if (p.ci !== s.ci && s.ci === "fail") emit(s, "ci_failed");
    if (!p.requested && s.requested) emit(s, "review_requested");

    const seenReviews = new Set(p.reviews.map((r) => r.id));
    for (const r of s.reviews) {
      if (!seenReviews.has(r.id) && !r.mine) emit(s, "review", { state: r.state, ...who(r) });
    }

    const prevThreads = new Map(p.threads.map((t) => [t.id, t]));
    for (const t of s.threads) {
      const pt = prevThreads.get(t.id);
      if (!t.last || t.last.mine || pt?.last?.id === t.last.id) continue;
      const count = Math.max(1, t.total - (pt?.total ?? 0));
      emit(s, "comment", { where: "thread", path: t.path, count, ...who(t.last) });
    }

    const seenComments = new Set(p.comments.map((c) => c.id));
    for (const c of s.comments) {
      if (!seenComments.has(c.id) && !c.mine) emit(s, "comment", { where: "issue", count: 1, ...who(c) });
    }
  }

  for (const [key, p] of prev) {
    if (!next.has(key)) emit(p, "removed");
  }
  return events;
}

export function createTracker() {
  let prev = null;
  return {
    update(model) {
      const next = snapshot(model);
      for (const [key, s] of next) {
        const p = prev?.get(key);
        if (p && s.mergeUnknown) s.ready = p.ready && s.readyIfMergeable;
      }
      const events = prev ? diff(prev, next) : [];
      prev = next;
      return events;
    },
  };
}

export function createEventLog({ limit = 1000, now = () => new Date().toISOString() } = {}) {
  const events = [];
  let cursor = 0;
  return {
    get cursor() {
      return cursor;
    },
    push(list) {
      const added = list.map((e) => ({ id: ++cursor, at: now(), ...e }));
      events.push(...added);
      if (events.length > limit) events.splice(0, events.length - limit);
      return added;
    },
    since(after = 0, { pr, kinds } = {}) {
      const key = pr?.toLowerCase();
      return events.filter(
        (e) => e.id > after && (!key || e.pr.key.toLowerCase() === key) && (!kinds?.length || kinds.includes(e.kind)),
      );
    },
  };
}

export const DEFAULT_NOTIFY = {
  mine: ["ready", "ci_failed", "changes_requested"],
  reviewing: ["review_requested"],
};

export function shouldNotify(event, notify = DEFAULT_NOTIFY, deferredUntil = () => null) {
  return Boolean(notify[event.pr.role]?.includes(event.kind)) && !deferredUntil(event.pr.key);
}

const REVIEW_VERB = { APPROVED: "approved", CHANGES_REQUESTED: "requested changes", COMMENTED: "reviewed" };

export function describe(event) {
  const by = event.author ? ` by ${event.author}` : "";
  const title = {
    ready: "Ready to merge",
    approved: "Approved",
    changes_requested: "Changes requested",
    ci_passed: "CI passed",
    ci_failed: "CI failed",
    review: `${event.author} ${REVIEW_VERB[event.state] ?? "reviewed"}`,
    comment: `${event.count > 1 ? `${event.count} new comments` : "New comment"}${by}`,
    review_requested: "Review requested",
    removed: "Closed or merged",
  }[event.kind];
  return { title: title ?? event.kind, body: `${event.pr.repo}#${event.pr.number} ${event.pr.title}` };
}
