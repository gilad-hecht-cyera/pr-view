import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createEventLog, createTracker, DEFAULT_NOTIFY, describe as describeEvent, shouldNotify } from "../src/events.mjs";
import { buildModel, isReady } from "../src/model.mjs";
import { bot, comment, ME, pr, review, rollup, thread, user, viewer } from "./fixtures.mjs";

const model = (results) => buildModel({ viewer, results });
const kinds = (events) => events.map((e) => e.kind);

function track(...steps) {
  const tracker = createTracker();
  return steps.map((results) => tracker.update(model(results)));
}

const approvedMine = (overrides = {}) =>
  pr({ author: user(ME), reviewDecision: "APPROVED", mergeStateStatus: "CLEAN", ...overrides });

describe("isReady", () => {
  it("needs approval, green CI and a clean merge state", () => {
    assert.equal(isReady(approvedMine()), true);
    assert.equal(isReady(approvedMine({ mergeStateStatus: "HAS_HOOKS" })), true);
  });

  it("is not ready when any part is missing", () => {
    assert.equal(isReady(approvedMine({ commits: rollup("PENDING") })), false);
    assert.equal(isReady(approvedMine({ commits: rollup(null) })), false);
    assert.equal(isReady(approvedMine({ mergeStateStatus: "BLOCKED" })), false);
    assert.equal(isReady(approvedMine({ mergeStateStatus: "DIRTY" })), false);
    assert.equal(isReady(approvedMine({ mergeStateStatus: "BEHIND" })), false);
    assert.equal(isReady(approvedMine({ isDraft: true })), false);
    assert.equal(isReady(approvedMine({ reviewDecision: "REVIEW_REQUIRED" })), false);
  });

  it("is not ready while a human still requests changes", () => {
    const p = approvedMine({ reviewDecision: null, reviews: { nodes: [review(user("bob"), "CHANGES_REQUESTED")] } });
    assert.equal(isReady(p), false);
  });
});

describe("createTracker", () => {
  it("treats the first poll as a baseline", () => {
    const [first] = track({ mine: [approvedMine()], requested: [pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } })] });
    assert.deepEqual(first, []);
  });

  it("does not emit ready again when the merge state is unknown for a while", () => {
    const p = approvedMine();
    const unknown = { ...p, mergeStateStatus: "UNKNOWN" };
    const steps = track({ mine: [p] }, { mine: [unknown] }, { mine: [unknown] }, { mine: [p] });
    assert.deepEqual(steps.map(kinds), [[], [], [], []]);
  });

  it("emits ready when a PR that was not ready turns out mergeable after an unknown merge state", () => {
    const p = approvedMine({ mergeStateStatus: "BLOCKED" });
    const [, second, third] = track({ mine: [p] }, { mine: [{ ...p, mergeStateStatus: "UNKNOWN" }] }, { mine: [{ ...p, mergeStateStatus: "CLEAN" }] });
    assert.deepEqual(second, []);
    assert.deepEqual(kinds(third), ["ready"]);
  });

  it("drops ready during an unknown merge state once something else stops it", () => {
    const p = approvedMine();
    const failing = { ...p, mergeStateStatus: "UNKNOWN", commits: rollup("FAILURE") };
    const [, second, third] = track({ mine: [p] }, { mine: [failing] }, { mine: [{ ...p, mergeStateStatus: "CLEAN" }] });
    assert.deepEqual(kinds(second), ["ci_failed"]);
    assert.deepEqual(kinds(third), ["ready", "ci_passed"]);
  });

  it("emits ready once when an approved PR becomes mergeable", () => {
    const p = approvedMine({ commits: rollup("PENDING") });
    const green = { ...p, commits: rollup("SUCCESS") };
    const [, second, third] = track({ mine: [p] }, { mine: [green] }, { mine: [green] });
    assert.deepEqual(kinds(second), ["ready", "ci_passed"]);
    assert.deepEqual(third, []);
    assert.deepEqual(second[0].pr, {
      key: `o/r#${p.number}`,
      url: p.url,
      number: p.number,
      repo: "o/r",
      title: p.title,
      role: "mine",
    });
  });

  it("emits approved and changes_requested on transitions", () => {
    const p = pr({ author: user(ME), mergeStateStatus: "BLOCKED" });
    const approval = review(user("bob"), "APPROVED");
    const approved = { ...p, reviewDecision: "APPROVED", reviews: { nodes: [approval] } };
    const changes = review(user("carol"), "CHANGES_REQUESTED");
    const blocked = { ...p, reviewDecision: "CHANGES_REQUESTED", reviews: { nodes: [approval, changes] } };
    const [, a, b] = track({ mine: [p] }, { mine: [approved] }, { mine: [blocked] });
    assert.deepEqual(kinds(a), ["approved", "review"]);
    assert.equal(a[1].state, "APPROVED");
    assert.equal(a[1].author, "bob");
    assert.deepEqual(kinds(b), ["changes_requested", "review"]);
  });

  it("emits CI pass and fail but not pending", () => {
    const p = pr({ author: user(ME), commits: rollup("SUCCESS") });
    const steps = ["PENDING", "FAILURE", "PENDING", "SUCCESS", "ERROR"].map((s) => ({ mine: [{ ...p, commits: rollup(s) }] }));
    const [, ...events] = track({ mine: [p] }, ...steps);
    assert.deepEqual(events.map(kinds), [[], ["ci_failed"], [], ["ci_passed"], ["ci_failed"]]);
  });

  it("emits new thread and issue comments from others, with bot flag and count", () => {
    const p = pr({ author: user(ME) });
    const baz = bot("baz-reviewer");
    const t = thread(comment(baz));
    const withThread = { ...p, reviewThreads: { nodes: [t] } };
    const myReply = comment(user(ME));
    const replied = { ...p, reviewThreads: { nodes: [{ ...t, comments: { totalCount: 2, nodes: [myReply] } }] } };
    const bobLast = comment(user("bob"));
    const twoMore = { ...p, reviewThreads: { nodes: [{ ...t, comments: { totalCount: 4, nodes: [bobLast] } }] } };
    const summary = comment(baz);
    const withIssue = { ...twoMore, comments: { nodes: [summary] } };

    const [, a, b, c, d] = track({ mine: [p] }, { mine: [withThread] }, { mine: [replied] }, { mine: [twoMore] }, { mine: [withIssue] });
    assert.deepEqual(a.map(({ kind, where, path, count, author, bot }) => ({ kind, where, path, count, author, bot })), [
      { kind: "comment", where: "thread", path: "src/a.rs", count: 1, author: "baz-reviewer", bot: true },
    ]);
    assert.deepEqual(b, []);
    assert.deepEqual(c.map((e) => [e.author, e.count]), [["bob", 2]]);
    assert.deepEqual(d.map((e) => [e.kind, e.where, e.author, e.url]), [["comment", "issue", "baz-reviewer", summary.url]]);
  });

  it("ignores my own reviews and comments", () => {
    const p = pr();
    const mineToo = { ...p, reviews: { nodes: [review(user(ME), "COMMENTED")] }, comments: { nodes: [comment(user(ME))] } };
    const [, events] = track({ reviewed: [p] }, { reviewed: [mineToo] });
    assert.deepEqual(events, []);
  });

  it("emits review_requested for new and re-requested PRs", () => {
    const req = { nodes: [{ requestedReviewer: user(ME) }] };
    const old = pr({ reviews: { nodes: [review(user(ME), "APPROVED")] } });
    const fresh = pr({ reviewRequests: req });
    const [, a, b] = track({ reviewed: [old] }, { reviewed: [old], requested: [fresh] }, { reviewed: [{ ...old, reviewRequests: req }], requested: [fresh] });
    assert.deepEqual(a.map((e) => [e.kind, e.pr.number, e.pr.role]), [["review_requested", fresh.number, "reviewing"]]);
    assert.deepEqual(b.map((e) => [e.kind, e.pr.number]), [["review_requested", old.number]]);
  });

  it("does not replay history for PRs that newly appear", () => {
    const p = approvedMine({ reviewThreads: { nodes: [thread(comment(user("bob")))] }, reviews: { nodes: [review(user("bob"), "APPROVED")] } });
    const [, events] = track({ mine: [] }, { mine: [p] });
    assert.deepEqual(events, []);
  });

  it("emits removed when a PR leaves the board", () => {
    const p = pr({ author: user(ME) });
    const [, events] = track({ mine: [p] }, { mine: [] });
    assert.deepEqual(events.map((e) => [e.kind, e.pr.number]), [["removed", p.number]]);
  });
});

describe("createEventLog", () => {
  const ev = (kind, key = "o/r#1") => ({ kind, pr: { key } });

  it("assigns increasing ids and filters by cursor, PR and kind", () => {
    const log = createEventLog({ now: () => "t" });
    assert.deepEqual(log.push([ev("ready"), ev("comment", "o/r#2")]).map((e) => [e.id, e.at]), [
      [1, "t"],
      [2, "t"],
    ]);
    log.push([ev("ci_failed")]);
    assert.equal(log.cursor, 3);
    assert.deepEqual(log.since(1).map((e) => e.id), [2, 3]);
    assert.deepEqual(log.since(0, { pr: "o/r#1" }).map((e) => e.id), [1, 3]);
    assert.deepEqual(log.since(0, { kinds: ["comment", "ci_failed"] }).map((e) => e.id), [2, 3]);
  });

  it("drops the oldest events past the limit but keeps counting", () => {
    const log = createEventLog({ limit: 2 });
    log.push([ev("a"), ev("b"), ev("c")]);
    assert.deepEqual(log.since(0).map((e) => e.id), [2, 3]);
    assert.equal(log.cursor, 3);
  });
});

describe("notifications", () => {
  const ref = { key: "o/r#7", number: 7, repo: "o/r", title: "[ABC-1] Fix it", role: "mine" };
  const ev = (kind, role = "mine", extra = {}) => ({ kind, pr: { ...ref, role }, ...extra });

  it("notifies by default on my PRs being ready, failing or blocked, and on review requests", () => {
    const on = (e) => shouldNotify(e, DEFAULT_NOTIFY);
    assert.equal(on(ev("ready")), true);
    assert.equal(on(ev("ci_failed")), true);
    assert.equal(on(ev("changes_requested")), true);
    assert.equal(on(ev("review_requested", "reviewing")), true);
    assert.equal(on(ev("comment")), false);
    assert.equal(on(ev("ready", "reviewing")), false);
    assert.equal(on(ev("ci_failed", "team")), false);
  });

  it("follows a custom notify config", () => {
    assert.equal(shouldNotify(ev("comment"), { mine: ["comment"] }), true);
    assert.equal(shouldNotify(ev("ready"), { mine: ["comment"] }), false);
    assert.equal(shouldNotify(ev("ready"), {}), false);
  });

  it("stays quiet about deferred PRs", () => {
    const deferredUntil = (key) => (key === "o/r#7" ? "2026-12-23T00:00:00.000Z" : null);
    assert.equal(shouldNotify(ev("ready"), DEFAULT_NOTIFY, deferredUntil), false);
    assert.equal(shouldNotify({ ...ev("ready"), pr: { ...ref, key: "o/r#8" } }, DEFAULT_NOTIFY, deferredUntil), true);
  });

  it("describes events for a notification", () => {
    assert.deepEqual(describeEvent(ev("ready")), { title: "Ready to merge", body: "o/r#7 [ABC-1] Fix it" });
    assert.equal(describeEvent(ev("comment", "mine", { author: "baz", count: 3 })).title, "3 new comments by baz");
    assert.equal(describeEvent(ev("comment", "mine", { author: "baz", count: 1 })).title, "New comment by baz");
    assert.equal(describeEvent(ev("review", "mine", { author: "bob", state: "CHANGES_REQUESTED" })).title, "bob requested changes");
  });
});
