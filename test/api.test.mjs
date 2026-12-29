import assert from "node:assert/strict";
import { createServer } from "node:http";
import { describe, it } from "node:test";
import {
  boardJson,
  checksJson,
  createApi,
  isAllowedRequest,
  isLocalHost,
  parsePrRef,
  prDetailJson,
  refusalReason,
} from "../src/api.mjs";
import { createEventLog } from "../src/events.mjs";
import { ACLI_INSTALL, JiraError } from "../src/jira.mjs";
import { SettingsError, validateSettings } from "../src/settings.mjs";
import { buildModel } from "../src/model.mjs";
import { bot, ME, pr, review, user, viewer } from "./fixtures.mjs";

const run = (name, conclusion, extra = {}) => ({
  __typename: "CheckRun",
  name,
  status: conclusion ? "COMPLETED" : "IN_PROGRESS",
  conclusion,
  detailsUrl: `https://ci/${name}`,
  isRequired: false,
  checkSuite: { workflowRun: { workflow: { name: "CI" } } },
  ...extra,
});
const status = (context, state) => ({ __typename: "StatusContext", context, state, targetUrl: null, isRequired: true });
const body = (author, text, at) => ({ id: `c-${text}`, url: `https://c/${text}`, createdAt: at, body: text, author });

describe("parsePrRef", () => {
  it("accepts URLs, owner/repo#n and owner/repo/n", () => {
    const want = { owner: "acme", repo: "core.js", number: 12, key: "acme/core.js#12" };
    assert.deepEqual(parsePrRef("https://github.com/acme/core.js/pull/12/files"), want);
    assert.deepEqual(parsePrRef(" acme/core.js#12 "), want);
    assert.deepEqual(parsePrRef("acme/core.js/12"), want);
    assert.deepEqual(parsePrRef("acme/core.js/pull/12"), want);
  });

  it("rejects anything else", () => {
    for (const bad of ["", "12", "acme#12", "acme/core", "https://github.com/acme/core/issues/1"]) {
      assert.equal(parsePrRef(bad), null, bad);
    }
  });

  it("rejects . and .. as owner or repo, which would change the GitHub API path", () => {
    for (const bad of ["https://github.com/../user/pull/1", "../user#1", "acme/..#1", "./core/1", "acme/./pull/1"]) {
      assert.equal(parsePrRef(bad), null, bad);
    }
    assert.equal(parsePrRef("acme/.github#1").repo, ".github");
  });
});

describe("isLocalHost", () => {
  it("accepts localhost and 127.0.0.1 on any port", () => {
    for (const host of ["localhost", "localhost:7878", "LocalHost:80", "127.0.0.1", "127.0.0.1:7878"]) {
      assert.equal(isLocalHost(host), true, host);
    }
  });

  it("rejects other names, including ones that resolve to 127.0.0.1", () => {
    const rebound = ["evil.com:7878", "localhost.evil.com:7878", "127.0.0.1.nip.io:7878"];
    const malformed = [undefined, "", "evil.com@localhost:7878", "localhost:7878/x", "localhost:"];
    const unbound = ["[::1]:7878", "0.0.0.0:7878"];
    for (const host of [...rebound, ...malformed, ...unbound]) {
      assert.equal(isLocalHost(host), false, String(host));
    }
  });
});

describe("isAllowedRequest", () => {
  const fetchFrom = (site, mode, dest) => ({ "sec-fetch-site": site, "sec-fetch-mode": mode, "sec-fetch-dest": dest });

  it("allows the board itself, typed URLs and clients that send no fetch metadata", () => {
    assert.equal(isAllowedRequest("POST", fetchFrom("same-origin", "cors", "empty")), true);
    assert.equal(isAllowedRequest("GET", fetchFrom("none", "navigate", "document")), true);
    assert.equal(isAllowedRequest("POST", {}), true);
  });

  it("allows a link from another site to open a page in a tab", () => {
    assert.equal(isAllowedRequest("GET", fetchFrom("cross-site", "navigate", "document")), true);
  });

  it("refuses everything else another site, or another localhost port, can send", () => {
    const refused = [
      ["GET", fetchFrom("cross-site", "no-cors", "empty")],
      ["GET", fetchFrom("cross-site", "no-cors", "image")],
      ["GET", fetchFrom("cross-site", "navigate", "iframe")],
      ["GET", fetchFrom("cross-site", "cors", "empty")],
      ["POST", fetchFrom("cross-site", "navigate", "document")],
      ["POST", fetchFrom("same-site", "no-cors", "empty")],
      ["GET", fetchFrom("same-site", "navigate", "iframe")],
    ];
    for (const [method, headers] of refused) {
      assert.equal(isAllowedRequest(method, headers), false, `${method} ${JSON.stringify(headers)}`);
    }
  });
});

describe("refusalReason", () => {
  it("checks the Host before where the request came from", () => {
    const local = { host: "localhost:7878" };
    assert.equal(refusalReason({ method: "GET", headers: local }), null);
    assert.match(refusalReason({ method: "GET", headers: { host: "evil.com:7878" } }), /localhost or 127\.0\.0\.1/);
    assert.match(refusalReason({ method: "POST", headers: { ...local, "sec-fetch-site": "cross-site" } }), /other sites/);
  });
});

describe("checksJson", () => {
  const rollup = {
    state: "FAILURE",
    contexts: {
      nodes: [
        run("lint", "SUCCESS"),
        run("build", null),
        run("docs", "SKIPPED"),
        run("unit", "TIMED_OUT", { isRequired: true }),
        run("e2e", "CANCELLED"),
        status("deploy", "PENDING"),
        run("info", "NEUTRAL"),
      ],
    },
  };

  it("counts results and lists only failing and pending, failures and required first", () => {
    const c = checksJson(rollup);
    assert.equal(c.state, "FAILURE");
    assert.deepEqual(c.counts, { pass: 1, fail: 2, pending: 2, skipped: 2 });
    assert.deepEqual(c.items.map((i) => [i.name, i.result, i.required]), [
      ["unit", "fail", true],
      ["e2e", "fail", false],
      ["deploy", "pending", true],
      ["build", "pending", false],
    ]);
    assert.equal(c.items[0].workflow, "CI");
    assert.equal(c.items[0].url, "https://ci/unit");
  });

  it("lists everything with all", () => {
    assert.equal(checksJson(rollup, { all: true }).items.length, 7);
  });

  it("handles a missing rollup", () => {
    assert.deepEqual(checksJson(undefined), { state: null, counts: { pass: 0, fail: 0, pending: 0, skipped: 0 }, items: [] });
  });
});

describe("prDetailJson", () => {
  const baz = bot("baz-reviewer");
  const raw = (overrides = {}) => ({
    viewer,
    pr: {
      ...pr({ author: user(ME), reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }),
      state: "OPEN",
      merged: false,
      checks: { nodes: [{ commit: { statusCheckRollup: { state: "SUCCESS", contexts: { nodes: [run("lint", "SUCCESS")] } } } }] },
      threads: {
        nodes: [
          {
            id: "t1",
            isResolved: false,
            isOutdated: false,
            path: "a.rs",
            line: 3,
            comments: { nodes: [body(baz, "old", "2026-12-01T00:00:00Z"), body(user(ME), "fixed", "2026-12-02T00:00:00Z")] },
          },
          { id: "t2", isResolved: true, isOutdated: true, path: "b.rs", line: null, comments: { nodes: [body(baz, "done", "2026-12-03T00:00:00Z")] } },
          { id: "t3", isResolved: false, isOutdated: false, path: "c.rs", line: 9, comments: { nodes: [body(user("bob"), "nit", "2026-12-04T00:00:00Z")] } },
        ],
      },
      discussion: { nodes: [body(baz, "summary", "2026-12-05T00:00:00Z")] },
      reviewBodies: {
        nodes: [
          { ...body(baz, "", "x"), state: "COMMENTED", submittedAt: "2026-12-05T00:00:00Z" },
          { ...body(user("bob"), "", "x"), state: "APPROVED", submittedAt: "2026-12-06T00:00:00Z" },
          { ...body(user("carol"), "draft", "x"), state: "PENDING", submittedAt: null },
        ],
      },
      ...overrides,
    },
  });

  it("summarises state and keeps open threads with full context", () => {
    const d = prDetailJson(raw());
    assert.equal(d.key, `o/r#${d.number}`);
    assert.equal(d.role, "mine");
    assert.equal(d.column, "approved");
    assert.equal(d.ready, true);
    assert.equal(d.state, "OPEN");
    assert.deepEqual(d.threads.map((t) => t.id), ["t1", "t3"]);
    assert.deepEqual(d.threads[0].comments.map((c) => [c.author, c.bot, c.body]), [
      ["baz-reviewer", true, "old"],
      [ME, false, "fixed"],
    ]);
    assert.deepEqual(d.reviews.map((r) => [r.author, r.state]), [["bob", "APPROVED"]]);
    assert.deepEqual(d.comments.map((c) => c.body), ["summary"]);
  });

  it("filters by author substring, time and resolution", () => {
    assert.deepEqual(prDetailJson(raw(), { author: "BAZ" }).threads.map((t) => t.id), ["t1"]);
    assert.deepEqual(prDetailJson(raw(), { author: "baz", threads: "all" }).threads.map((t) => t.id), ["t1", "t2"]);
    const recent = prDetailJson(raw(), { since: "2026-12-03T12:00:00Z", threads: "all" });
    assert.deepEqual(recent.threads.map((t) => t.id), ["t3"]);
    assert.deepEqual(recent.comments.map((c) => c.body), ["summary"]);
    assert.deepEqual(prDetailJson(raw(), { since: "2026-12-05T12:00:00Z" }).comments, []);
  });

  it("rejects a bad since", () => {
    assert.throws(() => prDetailJson(raw(), { since: "yesterday" }), { status: 400 });
  });

  it("classifies someone else's PR from my review", () => {
    const d = prDetailJson(raw({ author: user("alice"), reviews: { nodes: [review(user(ME), "APPROVED")] } }));
    assert.equal(d.role, "reviewing");
    assert.equal(d.column, "done");
    assert.equal(d.myReview.state, "APPROVED");
  });
});

describe("boardJson", () => {
  it("flattens the board with roles and columns", () => {
    const mine = pr({ author: user(ME) });
    const theirs = pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
    const team = pr();
    const b = boardJson(buildModel({ viewer, results: { mine: [mine], requested: [theirs], team: [team] } }), { cursor: 4 });
    assert.equal(b.cursor, 4);
    assert.equal(b.viewer, ME);
    assert.deepEqual(b.prs.map((p) => [p.number, p.role, p.column]), [
      [mine.number, "mine", "review"],
      [theirs.number, "reviewing", "todo"],
      [team.number, "team", null],
    ]);
    assert.equal(b.prs[0].lane, "My PRs");
    assert.equal(b.prs[0].myReview, undefined);
    assert.equal(b.prs[1].myReview.reviewed, false);
  });

  it("gives each stacked PR of mine the key of its base", () => {
    const base = pr({ author: user(ME), headRefName: "s/1", baseRefName: "main" });
    const stacked = pr({ author: user(ME), headRefName: "s/2", baseRefName: "s/1" });
    const b = boardJson(buildModel({ viewer, results: { mine: [base, stacked] } }));
    const byNum = Object.fromEntries(b.prs.map((p) => [p.number, p]));
    assert.equal(byNum[stacked.number].stackedOn, `o/r#${base.number}`);
    assert.equal("stackedOn" in byNum[base.number], false);
  });
});

async function serve(deps) {
  const handle = createApi(deps);
  const server = createServer(async (req, res) => {
    if (!(await handle(req, res, new URL(req.url, "http://x")))) res.writeHead(418).end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = async (path, init) => {
    const res = await fetch(base + path, init);
    const text = await res.text();
    return { status: res.status, body: res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text };
  };
  return { get, close: () => server.close() };
}

describe("createApi", () => {
  const model = buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } });
  const store = { ready: async () => true, state: { fetchedAt: "t", error: null } };
  const events = createEventLog({ now: () => "t" });
  events.push([
    { kind: "ready", pr: { key: "Acme/Core#1" } },
    { kind: "comment", pr: { key: "acme/core#2" } },
    { kind: "ci_failed", pr: { key: "acme/core#1" } },
  ]);
  const deps = (over = {}) => ({ store, events, boot: "b1", currentModel: () => model, fetchPr: async () => null, logError: () => {}, ...over });

  it("serves the board and leaves other paths alone", async () => {
    const api = await serve(deps());
    try {
      const board = await api.get("/api/prs");
      assert.equal(board.status, 200);
      assert.equal(board.body.boot, "b1");
      assert.equal(board.body.cursor, 3);
      assert.equal(board.body.prs.length, 1);
      assert.equal((await api.get("/")).status, 418);
      assert.equal((await api.get("/api/nope")).status, 404);
      assert.equal((await api.get("/api/prs", { method: "POST" })).status, 405);
    } finally {
      api.close();
    }
  });

  it("filters events by cursor, PR (case-insensitive) and kind, and resets on another boot", async () => {
    const api = await serve(deps());
    try {
      const ids = async (q) => (await api.get(`/api/events?${q}`)).body.events.map((e) => e.id);
      assert.deepEqual(await ids(""), [1, 2, 3]);
      assert.deepEqual(await ids("since=1"), [2, 3]);
      assert.deepEqual(await ids(`pr=${encodeURIComponent("https://github.com/acme/core/pull/1")}`), [1, 3]);
      assert.deepEqual(await ids("kind=comment,ci_failed"), [2, 3]);
      assert.deepEqual(await ids("boot=old&since=3"), [1, 2, 3]);
      assert.deepEqual(await ids("boot=b1&since=3"), []);
      assert.equal((await api.get("/api/events?pr=nope")).status, 400);
    } finally {
      api.close();
    }
  });

  it("fetches PR detail by path, with 404 for unknown PRs and 502 for GitHub errors", async () => {
    const seen = [];
    const api = await serve(
      deps({
        fetchPr: async (ref) => {
          seen.push(ref);
          if (ref.number === 500) throw new Error("GitHub down");
          return null;
        },
      }),
    );
    try {
      assert.equal((await api.get("/api/pr/acme/core/7")).status, 404);
      assert.deepEqual(seen, [{ owner: "acme", repo: "core", number: 7 }]);
      const failed = await api.get("/api/pr/acme/core/500");
      assert.deepEqual(failed, { status: 502, body: { error: "GitHub down" } });
    } finally {
      api.close();
    }
  });

  it("validates wait options and waits on live PR detail", async () => {
    const raw = () => ({
      viewer,
      pr: {
        ...pr({ author: user(ME), reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }),
        state: "OPEN",
        merged: false,
        checks: { nodes: [] },
        threads: { nodes: [] },
        discussion: { nodes: [] },
        reviewBodies: { nodes: [] },
      },
    });
    const refs = [];
    const api = await serve(deps({ fetchPr: async (ref) => (refs.push(ref), raw()), nextPoll: () => {} }));
    try {
      const bad = async (q) => (await api.get(`/api/wait?${q}`)).status;
      assert.equal(await bad("until=ci"), 400);
      assert.equal(await bad("pr=o/r%231&until=soon"), 400);
      assert.equal(await bad("pr=o/r%231&until=ci&timeout=later"), 400);
      assert.equal(await bad("pr=o/r%231&until=comment&since=yesterday"), 400);
      const ok = await api.get("/api/wait?pr=o/r%231&until=ready&timeout=5s");
      assert.equal(ok.status, 200);
      assert.equal(ok.body.key, "o/r#1");
      assert.equal(ok.body.outcome, "met");
      assert.equal(ok.body.reason, "ready");
      assert.deepEqual(refs, [{ owner: "o", repo: "r", number: 1 }]);
    } finally {
      api.close();
    }
  });

  it("requests my review from a JSON POST and refreshes the board", async () => {
    const calls = [];
    let refreshed = 0;
    const ready = { ready: async () => true, state: { fetchedAt: "t", error: null, data: { viewer } } };
    const api = await serve(
      deps({
        store: ready,
        requestReview: async (ref) => {
          calls.push(ref);
          if (ref.number === 9) throw Object.assign(new Error("Review cannot be requested from pull request author."), { status: 422 });
          return { url: "https://github.com/o/r/pull/1", title: "T" };
        },
        refreshSoon: () => refreshed++,
      }),
    );
    const post = (body, type = "application/json") =>
      api.get("/api/review-request", { method: "POST", headers: { "content-type": type }, body });
    try {
      const ok = await post(JSON.stringify({ pr: "https://github.com/o/r/pull/1" }));
      assert.deepEqual(ok, { status: 200, body: { key: "o/r#1", url: "https://github.com/o/r/pull/1", title: "T", reviewer: ME } });
      assert.deepEqual(calls, [{ owner: "o", repo: "r", number: 1, login: ME }]);
      assert.equal(refreshed, 1);
      assert.deepEqual(await post(JSON.stringify({ pr: "o/r#9" })), {
        status: 422,
        body: { error: "Review cannot be requested from pull request author." },
      });
      assert.equal((await post("pr=o/r%231", "application/x-www-form-urlencoded")).status, 415);
      assert.equal((await post("{nope")).status, 400);
      assert.equal((await post(JSON.stringify({ pr: "nope" }))).status, 400);
      assert.equal((await post("x".repeat(20_000))).status, 413);
      assert.equal((await api.get("/api/review-request")).status, 405);
      assert.equal(calls.length, 2);
      assert.equal(refreshed, 1);
    } finally {
      api.close();
    }
  });

  it("builds an agent prompt from the PR's live detail", async () => {
    const live = { viewer, pr: { ...pr({ author: user(ME) }), state: "OPEN", checks: { nodes: [] }, threads: { nodes: [] } } };
    const seen = [];
    const api = await serve(
      deps({
        fetchPr: async (ref) => (ref.number === 404 ? null : live),
        agentPrompt: async (detail) => (seen.push(detail.key), `prompt for ${detail.key}`),
      }),
    );
    try {
      const ok = await api.get(`/api/pr/o/r/${live.pr.number}/agent-prompt`);
      assert.deepEqual(ok, { status: 200, body: { key: `o/r#${live.pr.number}`, prompt: `prompt for o/r#${live.pr.number}` } });
      assert.deepEqual(seen, [`o/r#${live.pr.number}`]);
      assert.equal((await api.get("/api/pr/o/r/404/agent-prompt")).status, 404);
    } finally {
      api.close();
    }
  });

  it("starts an agent session from a JSON POST with a known agent and a prompt", async () => {
    const launches = [];
    const api = await serve(
      deps({
        launchAgent: async (session) => {
          launches.push(session);
          if (session.ref.repo === "unknown") throw Object.assign(new Error("Add it to agentRepos"), { status: 400 });
        },
      }),
    );
    const post = (body, type = "application/json") =>
      api.get("/api/agent-session", { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    try {
      const big = "x".repeat(200_000);
      assert.deepEqual(await post({ pr: "o/r#1", agent: "codex", prompt: `  ${big}  ` }), { status: 200, body: { key: "o/r#1", agent: "codex" } });
      assert.equal(launches[0].prompt, big);
      assert.deepEqual(launches[0].ref, { owner: "o", repo: "r", number: 1, key: "o/r#1" });
      assert.deepEqual(await post({ pr: "o/unknown#1", agent: "claude", prompt: "p" }), { status: 400, body: { error: "Add it to agentRepos" } });
      assert.equal((await post({ pr: "o/r#1", agent: "gemini", prompt: "p" })).status, 400);
      assert.equal((await post({ pr: "o/r#1", agent: "claude", prompt: "   " })).status, 400);
      assert.equal((await post({ pr: "nope", agent: "claude", prompt: "p" })).status, 400);
      assert.equal((await post({ pr: "o/r#1", agent: "claude", prompt: "p" }, "text/plain")).status, 415);
      assert.equal((await post({ pr: "o/r#1", agent: "claude", prompt: "x".repeat(300_000) })).status, 413);
      assert.equal(launches.length, 2);
    } finally {
      api.close();
    }
  });

  it("refuses the agent routes when Send to agent is off", async () => {
    let calls = 0;
    const settings = { path: "c.json", current: { features: { sendToAgent: false } } };
    const api = await serve(deps({ settings, agentPrompt: async () => calls++, launchAgent: async () => calls++ }));
    try {
      const prompt = await api.get("/api/pr/o/r/1/agent-prompt");
      const session = await api.get("/api/agent-session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pr: "o/r#1", agent: "claude", prompt: "p" }),
      });
      assert.deepEqual([prompt.status, session.status], [403, 403]);
      assert.match(session.body.error, /features\.sendToAgent/);
      assert.equal(calls, 0);
    } finally {
      api.close();
    }
  });

  it("defers a PR and brings it back through JSON POSTs", async () => {
    const calls = [];
    const deferrals = {
      until: () => null,
      defer: async (key, days) => (calls.push(["defer", key, days]), "2026-12-23T00:00:00.000Z"),
      undefer: async (key) => (calls.push(["undefer", key]), true),
    };
    const api = await serve(deps({ deferrals }));
    const post = (path, body, type = "application/json") =>
      api.get(path, { method: "POST", headers: { "content-type": type }, body: JSON.stringify(body) });
    try {
      assert.deepEqual(await post("/api/defer", { pr: "o/r#1" }), { status: 200, body: { key: "o/r#1", until: "2026-12-23T00:00:00.000Z" } });
      assert.equal((await post("/api/defer", { pr: "o/r#2", days: 14 })).status, 200);
      for (const days of [0, -1, 91, "3", "soon"]) assert.equal((await post("/api/defer", { pr: "o/r#1", days })).status, 400, String(days));
      assert.equal((await post("/api/defer", { pr: "nope" })).status, 400);
      assert.equal((await post("/api/defer", { pr: "o/r#1" }, "text/plain")).status, 415);
      const back = await post("/api/undefer", { pr: "https://github.com/o/r/pull/1" });
      assert.deepEqual(back, { status: 200, body: { key: "o/r#1", wasDeferred: true } });
      assert.deepEqual(calls, [["defer", "o/r#1", 3], ["defer", "o/r#2", 14], ["undefer", "o/r#1"]]);
    } finally {
      api.close();
    }
  });

  it("defers for the deferDays in the current settings", async () => {
    const calls = [];
    const deferrals = { until: () => null, defer: async (key, days) => (calls.push(days), "2026-12-27T00:00:00.000Z") };
    const settings = { path: "c.json", current: { deferDays: 7 } };
    const api = await serve(deps({ deferrals, settings }));
    try {
      const res = await api.get("/api/defer", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pr: "o/r#1" }) });
      assert.equal(res.status, 200);
      assert.deepEqual(calls, [7]);
    } finally {
      api.close();
    }
  });

  it("marks deferred PRs on the board", async () => {
    const key = `o/r#${model.mine[0].pr.number}`;
    const until = (k) => (k === key ? "2026-12-23T00:00:00.000Z" : null);
    const deferredApi = await serve(deps({ deferrals: { until } }));
    const plainApi = await serve(deps());
    try {
      assert.equal((await deferredApi.get("/api/prs")).body.prs[0].deferredUntil, "2026-12-23T00:00:00.000Z");
      assert.equal("deferredUntil" in (await plainApi.get("/api/prs")).body.prs[0], false);
    } finally {
      deferredApi.close();
      plainApi.close();
    }
  });

  it("refuses the defer routes and shows nothing deferred when Defer PRs is off", async () => {
    let calls = 0;
    const key = `o/r#${model.mine[0].pr.number}`;
    const deferrals = { until: (k) => (k === key ? "2026-12-23T00:00:00.000Z" : null), defer: async () => calls++, undefer: async () => calls++ };
    const settings = { path: "c.json", current: { features: { defer: false } } };
    const api = await serve(deps({ deferrals, settings }));
    const post = (path) => api.get(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ pr: "o/r#1" }) });
    try {
      const [defer, undefer] = [await post("/api/defer"), await post("/api/undefer")];
      assert.deepEqual([defer.status, undefer.status], [403, 403]);
      assert.match(defer.body.error, /features\.defer/);
      assert.equal(calls, 0);
      assert.equal("deferredUntil" in (await api.get("/api/prs")).body.prs[0], false);
    } finally {
      api.close();
    }
  });

  it("moves a PR to a custom row or home, and marks it on the board", async () => {
    const calls = [];
    const key = `o/r#${model.mine[0].pr.number}`;
    const moves = { movedTo: (k) => (k === key ? "QA" : undefined), move: async (k, row) => (calls.push([k, row]), row) };
    const settings = { path: "c.json", current: { rows: [{ name: "QA" }] } };
    const api = await serve(deps({ moves, settings }));
    const post = (body) => api.get("/api/move", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      assert.deepEqual(await post({ pr: "o/r#1", row: "QA" }), { status: 200, body: { key: "o/r#1", row: "QA" } });
      assert.deepEqual(await post({ pr: "o/r#1", row: null }), { status: 200, body: { key: "o/r#1", row: null } });
      for (const row of ["Nope", "mine", undefined]) assert.equal((await post({ pr: "o/r#1", row })).status, 400, String(row));
      assert.equal((await post({ pr: "nope", row: "QA" })).status, 400);
      assert.deepEqual(calls, [["o/r#1", "QA"], ["o/r#1", null]]);
      assert.equal((await api.get("/api/prs")).body.prs[0].row, "QA");
    } finally {
      api.close();
    }
  });

  it("moves a row and saves the new order", async () => {
    const saved = [];
    const settings = {
      path: "c.json",
      current: { pollSeconds: 30, rows: [{ name: "QA" }] },
      async save(next) {
        saved.push(next);
        this.current = next;
      },
    };
    const api = await serve(deps({ settings }));
    const post = (body) => api.get("/api/rows/move", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const moved = await post({ row: "QA", before: "reviewing" });
      assert.deepEqual(moved, { status: 200, body: { rows: ["mine", "QA", "reviewing", "deferred", "team"] } });
      assert.deepEqual(saved, [{ pollSeconds: 30, rows: ["mine", { name: "QA" }, "reviewing", "deferred", "team"] }]);
      assert.deepEqual((await post({ row: "mine" })).body.rows, ["QA", "reviewing", "deferred", "team", "mine"]);
      for (const bad of [{ row: "Nope" }, { row: "QA", before: "QA" }, { row: "QA", before: "Nope" }]) {
        assert.equal((await post(bad)).status, 400, JSON.stringify(bad));
      }
      assert.equal(saved.length, 2);
    } finally {
      api.close();
    }
  });

  it("refuses the move routes and marks no rows when Custom rows is off", async () => {
    let calls = 0;
    const moves = { movedTo: () => "QA", move: async () => calls++ };
    const settings = { path: "c.json", current: { rows: [{ name: "QA" }], features: { customRows: false } }, save: async () => calls++ };
    const api = await serve(deps({ moves, settings }));
    const post = (path, body) => api.get(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    try {
      const [move, rowMove] = [await post("/api/move", { pr: "o/r#1", row: "QA" }), await post("/api/rows/move", { row: "QA" })];
      assert.deepEqual([move.status, rowMove.status], [403, 403]);
      assert.match(move.body.error, /features\.customRows/);
      assert.equal(calls, 0);
      assert.equal("row" in (await api.get("/api/prs")).body.prs[0], false);
    } finally {
      api.close();
    }
  });

  it("refuses to add a PR when the Add PR feature is off", async () => {
    let calls = 0;
    const settings = { path: "c.json", current: { features: { addPr: false } } };
    const api = await serve(deps({ settings, requestReview: async () => calls++ }));
    try {
      const res = await api.get("/api/review-request", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pr: "o/r#1" }),
      });
      assert.equal(res.status, 403);
      assert.match(res.body.error, /features\.addPr/);
      assert.equal(calls, 0);
    } finally {
      api.close();
    }
  });

  it("reads and saves settings, and returns each invalid field", async () => {
    const saved = [];
    const settings = {
      path: "/x/config.json",
      current: { pollSeconds: 60, retiredSetting: {} },
      async save(next) {
        const errors = validateSettings(next);
        if (errors.length) throw new SettingsError(errors);
        saved.push(next);
        this.current = next;
        return next;
      },
    };
    const api = await serve(deps({ settings }));
    const put = (body, type = "application/json") =>
      api.get("/api/settings", { method: "PUT", headers: { "content-type": type }, body });
    try {
      const got = await api.get("/api/settings");
      assert.equal(got.status, 200);
      assert.equal(got.body.path, "/x/config.json");
      assert.deepEqual(got.body.settings, { pollSeconds: 60, retiredSetting: {} });
      assert.deepEqual(got.body.unknownKeys, ["retiredSetting"]);
      assert.ok(got.body.features.every((f) => typeof f.enabled === "boolean"));
      assert.ok(got.body.eventKinds.includes("ci_failed"));

      const ok = await put(JSON.stringify({ pollSeconds: 30, features: { teamQueue: false } }));
      assert.equal(ok.status, 200);
      assert.equal(ok.body.features.find((f) => f.key === "teamQueue").enabled, false);
      assert.deepEqual(saved, [{ pollSeconds: 30, features: { teamQueue: false } }]);

      const bad = await put(JSON.stringify({ pollSeconds: 1, lanes: [{}] }));
      assert.equal(bad.status, 400);
      assert.deepEqual(bad.body.errors.map((e) => e.path), ["pollSeconds", "lanes[0].name"]);
      assert.match(bad.body.error, /pollSeconds: must be/);
      assert.equal((await put("{}", "text/plain")).status, 415);
      assert.equal(saved.length, 1);

      const wrong = await api.get("/api/settings", { method: "DELETE" });
      assert.equal(wrong.status, 405);
      assert.match(wrong.body.error, /GET or PUT/);
    } finally {
      api.close();
    }
  });

  it("serves a Jira issue only when the Jira preview is on, with setup steps when acli is missing", async () => {
    const raw = { key: "DL-1", fields: { summary: "Fix", labels: ["a"], status: { name: "To Do", statusCategory: { key: "new" } } } };
    const asked = [];
    const jira = {
      view: async (key) => {
        asked.push(key);
        if (key === "DL-2") throw new JiraError(503, "No acli", ACLI_INSTALL);
        if (key === "DL-3") throw new JiraError(404, "Issue does not exist");
        return raw;
      },
    };
    const on = { path: "c.json", current: { features: { jiraPreview: true }, jiraBaseUrl: "https://acme.atlassian.net/" } };
    const off = await serve(deps({ jira }));
    const api = await serve(deps({ jira, settings: on }));
    try {
      const refused = await off.get("/api/jira/DL-1");
      assert.equal(refused.status, 403);
      assert.match(refused.body.error, /features\.jiraPreview/);

      const issue = await api.get("/api/jira/DL-1");
      assert.equal(issue.status, 200);
      assert.equal(issue.body.url, "https://acme.atlassian.net/browse/DL-1");
      assert.deepEqual(issue.body.status, { name: "To Do", category: "new" });

      const missing = await api.get("/api/jira/DL-2");
      assert.equal(missing.status, 503);
      assert.deepEqual(missing.body.setup, ACLI_INSTALL);
      assert.equal((await api.get("/api/jira/DL-3")).status, 404);
      assert.equal((await api.get("/api/jira/dl-1")).status, 404);
      assert.equal((await api.get("/api/jira/DL-1;rm")).status, 404);
      assert.deepEqual(asked, ["DL-1", "DL-2", "DL-3"]);
    } finally {
      off.close();
      api.close();
    }
  });

  it("can't save settings without a settings file", async () => {
    const api = await serve(deps());
    try {
      const res = await api.get("/api/settings", { method: "PUT", headers: { "content-type": "application/json" }, body: "{}" });
      assert.equal(res.status, 503);
    } finally {
      api.close();
    }
  });
});
