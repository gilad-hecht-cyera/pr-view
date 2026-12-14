export const UNTIL = ["ready", "approved", "ci", "comment", "merged"];
const MAX_ERRORS = 3;

function activityAfter(detail, { since, author, me }) {
  const needle = author?.toLowerCase();
  const sinceMs = Date.parse(since);
  const wanted = (c) =>
    c.author !== me && Date.parse(c.createdAt) > sinceMs && (!needle || (c.author ?? "").toLowerCase().includes(needle));
  return {
    threads: detail.threads.filter((t) => t.comments.some(wanted)),
    comments: detail.comments.filter(wanted),
    reviews: detail.reviews.filter(wanted),
  };
}

export function evaluate(detail, { until, head, since, author, me }) {
  if (detail.state === "MERGED") return until === "merged" ? { outcome: "met", reason: "merged" } : { outcome: "failed", reason: "merged" };
  if (detail.state === "CLOSED") return { outcome: "failed", reason: "closed" };
  if (head && !detail.headRefOid.startsWith(head)) return { outcome: "failed", reason: "head_changed" };

  if (until === "comment") {
    const found = activityAfter(detail, { since, author, me });
    const any = found.threads.length + found.comments.length + found.reviews.length > 0;
    return any ? { outcome: "met", reason: "comment", found } : { outcome: null };
  }
  if (until === "ci") {
    if (detail.ci === "pass") return { outcome: "met", reason: "ci_passed" };
    if (detail.ci === "fail") return { outcome: "failed", reason: "ci_failed" };
    return { outcome: null };
  }
  if (until === "approved") {
    if (detail.approved) return { outcome: "met", reason: "approved" };
    if (detail.changesRequested) return { outcome: "failed", reason: "changes_requested" };
    return { outcome: null };
  }
  if (until === "ready") {
    if (detail.ready) return { outcome: "met", reason: "ready" };
    if (detail.changesRequested) return { outcome: "failed", reason: "changes_requested" };
    if (detail.ci === "fail") return { outcome: "failed", reason: "ci_failed" };
    if (detail.mergeable === "CONFLICTING") return { outcome: "failed", reason: "conflicts" };
    return { outcome: null };
  }
  return { outcome: null };
}

function summary(detail) {
  const { threads, comments, reviews, ...rest } = detail;
  return rest;
}

export function untilNextPoll(nextPoll, ms, setTimer = setTimeout, clearTimer = clearTimeout) {
  let timer;
  return Promise.race([nextPoll(), new Promise((r) => (timer = setTimer(r, ms)))]).finally(() => clearTimer(timer));
}

export async function waitFor(
  { fetchDetail, nextPoll, now = () => Date.now(), pause = untilNextPoll },
  { until, head, author, since, timeoutMs, me, isCancelled = () => false },
) {
  const start = now();
  const baseline = since ?? new Date(start).toISOString();
  const deadline = start + timeoutMs;
  let errors = 0;
  let last = null;
  const done = (result) => ({ until, since: baseline, checkedAt: new Date(now()).toISOString(), ...result });

  for (;;) {
    try {
      const detail = await fetchDetail({ since: until === "comment" ? baseline : undefined });
      if (!detail) return done({ outcome: "error", reason: "not_found" });
      errors = 0;
      last = summary(detail);
      const { outcome, reason, found } = evaluate(detail, { until, head, since: baseline, author, me: detail.viewer });
      if (outcome) return done({ outcome, reason, pr: last, ...(found ? { new: found } : {}) });
    } catch (err) {
      if (++errors >= MAX_ERRORS) return done({ outcome: "error", reason: String(err.message ?? err), pr: last });
    }
    const left = deadline - now();
    if (left <= 0) return done({ outcome: "timeout", reason: "timeout", pr: last });
    await pause(nextPoll, left);
    if (isCancelled()) return done({ outcome: "cancelled", reason: "cancelled", pr: last });
  }
}

export function parseDuration(text) {
  const m = String(text ?? "").trim().match(/^(\d+(?:\.\d+)?)(ms|s|m|h)?$/);
  if (!m) return null;
  const n = Number(m[1]);
  return Math.round(n * { ms: 1, s: 1000, m: 60_000, h: 3_600_000 }[m[2] ?? "s"]);
}
