import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  buildModel,
  ciState,
  classifyMine,
  classifyReviewing,
  matchesRule,
  matchLane,
  myReview,
  parseTitle,
  relativeTime,
  reviewers,
  timeUntil,
} from "../src/model.mjs";
import { favicon, render } from "../src/render.mjs";
import { bot, ME, pr, review, user } from "./fixtures.mjs";

describe("parseTitle", () => {
  it("splits leading bracket tags and picks the Jira key", () => {
    assert.deepEqual(parseTitle("[ABC-123][Backend] Skip empty files"), {
      jira: "ABC-123",
      tags: ["Backend"],
      text: "Skip empty files",
    });
  });

  it("handles a tag before the Jira key", () => {
    assert.equal(parseTitle("[WIP][ABC-1] x").jira, "ABC-1");
  });

  it("falls back to the branch when the title has no key", () => {
    const t = parseTitle("Someone/abc 42/support block", "someone/ABC-42/support-block");
    assert.equal(t.jira, "ABC-42");
    assert.equal(t.text, "Someone/abc 42/support block");
  });

  it("finds an uppercase key mid-title but ignores lowercase noise", () => {
    assert.equal(parseTitle("Fix XYZ-77 scoring").jira, "XYZ-77");
    assert.equal(parseTitle("Add Opus 5.5 models").jira, null);
  });

  it("parses branches with auto-improve segments", () => {
    assert.equal(parseTitle("x", "someone/auto-improve/ABC-7/tap-check").jira, "ABC-7");
  });

  it("keeps the whole title when it is only tags", () => {
    assert.equal(parseTitle("[WIP]").text, "[WIP]");
  });
});

describe("reviewers", () => {
  it("keeps the latest decisive state over later comments", () => {
    const p = pr({
      reviews: {
        nodes: [review(user("bob"), "CHANGES_REQUESTED"), review(user("bob"), "APPROVED"), review(user("bob"), "COMMENTED")],
      },
    });
    assert.equal(reviewers(p).people[0].state, "APPROVED");
  });

  it("ignores the author, pending drafts, and marks requests and bots", () => {
    const p = pr({
      reviews: { nodes: [review(user("alice"), "COMMENTED"), review(user("carol"), "PENDING"), review(bot("baz"), "COMMENTED")] },
      reviewRequests: {
        nodes: [{ requestedReviewer: user("dave") }, { requestedReviewer: { __typename: "Team", name: "Core" } }],
      },
    });
    const { people, teams } = reviewers(p);
    assert.deepEqual(
      people.map((x) => [x.login, x.state, x.requested, x.bot]),
      [
        ["dave", null, true, false],
        ["baz", "COMMENTED", false, true],
      ],
    );
    assert.deepEqual(teams, ["Core"]);
  });

  it("flags a re-request on someone who already reviewed", () => {
    const p = pr({
      reviews: { nodes: [review(user("bob"), "APPROVED")] },
      reviewRequests: { nodes: [{ requestedReviewer: user("bob") }] },
    });
    assert.deepEqual(
      reviewers(p).people.map((x) => [x.state, x.requested]),
      [["APPROVED", true]],
    );
  });
});

describe("myReview / classifyReviewing", () => {
  it("is todo when I never reviewed", () => {
    assert.equal(classifyReviewing(myReview(pr(), ME)), "todo");
  });

  it("is done when my review is on the current head", () => {
    const m = myReview(pr({ reviews: { nodes: [review(user(ME), "APPROVED")] } }), ME);
    assert.equal(m.state, "APPROVED");
    assert.equal(classifyReviewing(m), "done");
  });

  it("is rereview when new commits landed after my review", () => {
    const m = myReview(pr({ reviews: { nodes: [review(user(ME), "COMMENTED", "old")] } }), ME);
    assert.equal(m.stale, true);
    assert.equal(classifyReviewing(m), "rereview");
  });

  it("is rereview when I was re-requested", () => {
    const m = myReview(
      pr({
        reviews: { nodes: [review(user(ME), "CHANGES_REQUESTED")] },
        reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] },
      }),
      ME,
    );
    assert.equal(classifyReviewing(m), "rereview");
  });

  it("does not count my pending (unsubmitted) review", () => {
    assert.equal(myReview(pr({ reviews: { nodes: [review(user(ME), "PENDING")] } }), ME).reviewed, false);
  });
});

describe("classifyMine", () => {
  it("puts drafts in draft regardless of reviews", () => {
    assert.equal(classifyMine(pr({ isDraft: true, reviewDecision: "APPROVED" })), "draft");
  });

  it("needs attention on changes requested", () => {
    assert.equal(classifyMine(pr({ reviews: { nodes: [review(user("bob"), "CHANGES_REQUESTED")] } })), "attention");
  });

  it("is approved by review decision even with open threads", () => {
    assert.equal(classifyMine(pr({ reviewDecision: "APPROVED", reviewThreads: { nodes: [{ isResolved: false }] } })), "approved");
  });

  it("falls back to human approvals when the repo has no review rules", () => {
    assert.equal(classifyMine(pr({ reviewDecision: null, reviews: { nodes: [review(user("bob"), "APPROVED")] } })), "approved");
    assert.equal(classifyMine(pr({ reviewDecision: null, reviews: { nodes: [review(bot("b"), "APPROVED")] } })), "review");
  });

  it("needs attention on unresolved threads, otherwise in review", () => {
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [{ isResolved: false }, { isResolved: true }] } })), "attention");
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [{ isResolved: true }] } })), "review");
  });

  it("stays in review when the author replied last on every open thread", () => {
    const thread = (...logins) => ({
      isResolved: false,
      comments: { nodes: logins.map((login) => ({ author: { login } })) },
    });
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [thread("bob", "alice")] } })), "review");
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [thread("alice")] } })), "review");
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [thread("bob", "alice"), thread("bob")] } })), "attention");
    assert.equal(classifyMine(pr({ reviewThreads: { nodes: [thread("alice", "bob")] } })), "attention");
  });
});

describe("helpers", () => {
  it("maps CI rollup states", () => {
    const ci = (state) => ciState(pr({ commits: { nodes: [{ commit: { statusCheckRollup: state && { state } } }] } }));
    assert.deepEqual(["SUCCESS", "FAILURE", "ERROR", "PENDING", null].map(ci), ["pass", "fail", "fail", "pending", null]);
  });

  it("matches lanes by branch, label and base", () => {
    const lanes = [
      { name: "auto", branch: "/auto-improve/" },
      { name: "staging", label: "staging" },
      { name: "rel", base: "release/" },
    ];
    assert.equal(matchLane(pr({ headRefName: "me/auto-improve/ABC-1/x" }), lanes), "auto");
    assert.equal(matchLane(pr({ labels: { nodes: [{ name: "staging" }] } }), lanes), "staging");
    assert.equal(matchLane(pr({ baseRefName: "release/1.2" }), lanes), "rel");
    assert.equal(matchLane(pr(), lanes), null);
  });

  it("formats relative times", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    assert.equal(relativeTime("2026-12-03T11:59:30Z", now), "just now");
    assert.equal(relativeTime("2026-12-03T11:15:00Z", now), "45m ago");
    assert.equal(relativeTime("2026-12-03T07:00:00Z", now), "5h ago");
    assert.equal(relativeTime("2026-11-30T12:00:00Z", now), "3d ago");
  });

  it("formats time left, in hours up to two days", () => {
    const now = Date.parse("2026-12-03T12:00:00Z");
    assert.equal(timeUntil("2026-12-03T12:00:10Z", now), "1m");
    assert.equal(timeUntil("2026-12-03T11:00:00Z", now), "1m");
    assert.equal(timeUntil("2026-12-03T12:45:00Z", now), "45m");
    assert.equal(timeUntil("2026-12-04T12:00:00Z", now), "24h");
    assert.equal(timeUntil("2026-12-06T12:00:00Z", now), "3d");
  });
});

describe("matchesRule", () => {
  const p = pr({ author: user("Dependabot"), headRefName: "deps/bump", baseRefName: "release/1", repository: { nameWithOwner: "acme/web", name: "web" }, labels: { nodes: [{ name: "deps" }] } });

  it("matches when any of the rule's filters matches", () => {
    for (const rule of [{ branch: "deps/" }, { label: "deps" }, { base: "release/" }, { author: "dependabot" }, { repo: "acme/web" }, { label: "nope", repo: "web" }]) {
      assert.equal(matchesRule(p, rule), true, JSON.stringify(rule));
    }
  });

  it("needs the exact label and author, and matches nothing without filters", () => {
    for (const rule of [{}, { label: "dep" }, { author: "dependabot[bot]" }, { repo: "acme/core" }, { name: "x" }]) {
      assert.equal(matchesRule(p, rule), false, JSON.stringify(rule));
    }
  });
});

describe("buildModel", () => {
  const viewer = { login: ME, avatarUrl: "https://a/me" };

  it("lanes my PRs, links stacks, dedupes reviewing and team queue", () => {
    const base = pr({ author: user(ME), headRefName: "me/ABC-1/base" });
    const stacked = pr({ author: user(ME), headRefName: "me/auto-improve/ABC-2/top", baseRefName: "me/ABC-1/base" });
    const both = pr();
    const teamOnly = pr();
    const model = buildModel(
      { viewer, results: { mine: [base, stacked], requested: [both], reviewed: [both], team: [both, teamOnly] } },
      { lanes: [{ name: "auto-improve", branch: "/auto-improve/" }] },
    );
    const byNum = Object.fromEntries(model.mine.map((c) => [c.pr.number, c]));
    assert.equal(byNum[base.number].lane, "My PRs");
    assert.equal(byNum[stacked.number].lane, "auto-improve");
    assert.equal(byNum[stacked.number].stackedOn, base.number);
    assert.deepEqual(model.reviewing.map((c) => c.pr.number), [both.number]);
    assert.deepEqual(model.team.map((c) => c.pr.number), [teamOnly.number]);
    assert.deepEqual(model.laneNames, ["My PRs", "auto-improve"]);
  });

  it("sends PRs of a lane that is off to the default lane", () => {
    const auto = pr({ author: user(ME), headRefName: "me/auto-improve/ABC-2/x" });
    const model = buildModel(
      { viewer, results: { mine: [auto] } },
      { lanes: [{ name: "auto-improve", branch: "/auto-improve/", enabled: false }] },
    );
    assert.equal(model.mine[0].lane, "My PRs");
    assert.deepEqual(model.laneNames, ["My PRs"]);
  });

  it("leaves the team queue empty when the feature is off", () => {
    const model = buildModel({ viewer, results: { team: [pr()] } }, { features: { teamQueue: false } });
    assert.deepEqual(model.team, []);
  });

  it("links a stack only to a PR from the same repo", () => {
    const other = { nameWithOwner: "o/other", name: "other" };
    const base = pr({ author: user(ME), headRefName: "feature" });
    const sameBranchElsewhere = pr({ author: user(ME), headRefName: "feature", repository: other });
    const stacked = pr({ author: user(ME), baseRefName: "feature" });
    const orphan = pr({ author: user(ME), baseRefName: "only-elsewhere" });
    const onlyElsewhere = pr({ author: user(ME), headRefName: "only-elsewhere", repository: other });
    const model = buildModel({ viewer, results: { mine: [base, sameBranchElsewhere, stacked, orphan, onlyElsewhere] } });
    const byNum = Object.fromEntries(model.mine.map((c) => [c.pr.number, c]));
    assert.equal(byNum[stacked.number].stackedOn, base.number);
    assert.equal(byNum[orphan.number].stackedOn, null);
  });
});

describe("render", () => {
  it("produces HTML with escaped titles, a version, and live status", () => {
    const viewer = { login: ME, avatarUrl: "https://a/me" };
    const p = pr({ title: "[ABC-9] <img src=x onerror=alert(1)>", author: user(ME) });
    const html = render(buildModel({ viewer, results: { mine: [p] } }, {}), {}, { version: "abc123" });
    assert.doesNotMatch(html, /<img src=x/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, new RegExp(`class="copy num" data-copy="${p.number}"[^>]*>${p.number}<`));
    assert.match(html, /class="copy jira" data-copy="ABC-9"/);
    assert.match(html, new RegExp(`href="${p.url}" target="pr:o/r#${p.number}"`));
    assert.doesNotMatch(html, /noopener/);
    assert.match(html, /<body data-version="abc123">/);
    assert.match(html, /id="status"/);
    assert.doesNotMatch(html, /http-equiv="refresh"/);
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="data:image\/svg\+xml,/);
  });

  it("badges my ready PRs and adds the notification bell", () => {
    const viewer = { login: ME, avatarUrl: "https://a/me" };
    const ready = pr({ author: user(ME), reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" });
    const blocked = pr({ author: user(ME), reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" });
    const html = render(buildModel({ viewer, results: { mine: [ready, blocked] } }, {}), {});
    assert.equal(html.match(/class="ready"/g).length, 1);
    assert.match(html, /id="notify"/);
    assert.match(html, /<form id="add-pr"[^>]*>\s*<input name="pr"/);
    assert.ok(html.indexOf('id="add-pr"') < html.indexOf("<main>"), "add form lives outside the swapped <main>");
  });

  it("badges the favicon with the review count, capped at 9+", () => {
    assert.doesNotMatch(favicon(0), /<text/);
    assert.match(favicon(3), />3<\/text>/);
    assert.match(favicon(12), />9\+<\/text>/);
  });
});
