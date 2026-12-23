import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { EXIT, runCommand, WAIT_CHUNK_MS } from "../src/cli.mjs";
import { evaluate, parseDuration, untilNextPoll, waitFor } from "../src/wait.mjs";

const detail = (over = {}) => ({
  key: "o/r#1",
  viewer: "me",
  state: "OPEN",
  headRefOid: "abc123",
  ci: "pending",
  ready: false,
  approved: false,
  changesRequested: false,
  mergeable: "MERGEABLE",
  checks: { counts: {}, items: [] },
  threads: [],
  comments: [],
  reviews: [],
  ...over,
});
const note = (author, createdAt, body = "x") => ({ id: `${author}-${createdAt}`, author, createdAt, body });
const T0 = "2026-12-01T00:00:00.000Z";
const outcome = (d, opts) => {
  const { outcome, reason } = evaluate(d, { since: T0, ...opts });
  return [outcome, reason];
};

describe("evaluate", () => {
  it("waits on ci until it passes or fails", () => {
    assert.deepEqual(outcome(detail(), { until: "ci" }), [null, undefined]);
    assert.deepEqual(outcome(detail({ ci: null }), { until: "ci" }), [null, undefined]);
    assert.deepEqual(outcome(detail({ ci: "pass" }), { until: "ci" }), ["met", "ci_passed"]);
    assert.deepEqual(outcome(detail({ ci: "fail" }), { until: "ci" }), ["failed", "ci_failed"]);
  });

  it("keeps waiting while GitHub still shows another head commit", () => {
    assert.deepEqual(outcome(detail({ ci: "pass" }), { until: "ci", head: "def" }), [null, undefined]);
    assert.deepEqual(outcome(detail({ ci: "pass" }), { until: "ci", head: "abc" }), ["met", "ci_passed"]);
  });

  it("waits on ready and fails fast on anything that blocks it", () => {
    assert.deepEqual(outcome(detail({ ready: true }), { until: "ready" }), ["met", "ready"]);
    assert.deepEqual(outcome(detail({ approved: true, ci: "pass" }), { until: "ready" }), [null, undefined]);
    assert.deepEqual(outcome(detail({ ci: "fail" }), { until: "ready" }), ["failed", "ci_failed"]);
    assert.deepEqual(outcome(detail({ changesRequested: true }), { until: "ready" }), ["failed", "changes_requested"]);
    assert.deepEqual(outcome(detail({ mergeable: "CONFLICTING" }), { until: "ready" }), ["failed", "conflicts"]);
  });

  it("waits on approval regardless of CI", () => {
    assert.deepEqual(outcome(detail({ approved: true, ci: "fail" }), { until: "approved" }), ["met", "approved"]);
    assert.deepEqual(outcome(detail({ changesRequested: true }), { until: "approved" }), ["failed", "changes_requested"]);
  });

  it("ends every wait when the PR is merged or closed", () => {
    assert.deepEqual(outcome(detail({ state: "MERGED" }), { until: "merged" }), ["met", "merged"]);
    assert.deepEqual(outcome(detail({ state: "MERGED" }), { until: "ci" }), ["failed", "merged"]);
    assert.deepEqual(outcome(detail({ state: "CLOSED" }), { until: "merged" }), ["failed", "closed"]);
  });

  it("finds new comments from others after since, filtered by author", () => {
    const thread = { id: "t", comments: [note("bob", "2026-11-30T00:00:00Z"), note("baz-reviewer", "2026-12-02T00:00:00Z")] };
    const d = detail({
      threads: [thread, { id: "mine", comments: [note("me", "2026-12-02T00:00:00Z")] }],
      comments: [note("bob", "2026-12-03T00:00:00Z")],
      reviews: [note("baz-reviewer", "2026-11-01T00:00:00Z")],
    });
    const all = evaluate(d, { until: "comment", since: T0, me: "me" });
    assert.equal(all.outcome, "met");
    assert.deepEqual(all.found.threads.map((t) => t.id), ["t"]);
    assert.equal(all.found.threads[0].comments.length, 2);
    assert.equal(all.found.comments.length, 1);
    assert.deepEqual(all.found.reviews, []);
    const baz = evaluate(d, { until: "comment", since: T0, me: "me", author: "Baz" });
    assert.equal(baz.found.comments.length, 0);
    assert.equal(evaluate(d, { until: "comment", since: "2026-12-04T00:00:00Z", me: "me" }).outcome, null);
  });
});

function clock(start = Date.parse(T0)) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

describe("waitFor", () => {
  it("re-checks after each poll until the condition is met", async () => {
    const c = clock();
    const states = [detail(), detail({ ci: "pending" }), detail({ ci: "pass" })];
    const pauses = [];
    const result = await waitFor(
      {
        fetchDetail: async () => states.shift(),
        nextPoll: () => {},
        now: c.now,
        pause: async (_next, left) => (pauses.push(left), c.advance(60_000)),
      },
      { until: "ci", timeoutMs: 10 * 60_000 },
    );
    assert.equal(result.outcome, "met");
    assert.equal(result.reason, "ci_passed");
    assert.deepEqual(pauses, [600_000, 540_000]);
    assert.equal(result.since, T0);
    assert.equal(result.pr.key, "o/r#1");
    assert.equal(result.pr.threads, undefined);
    assert.ok(result.pr.checks);
  });

  it("times out with the last seen state", async () => {
    const c = clock();
    const result = await waitFor(
      { fetchDetail: async () => detail(), nextPoll: () => {}, now: c.now, pause: async () => c.advance(60_000) },
      { until: "ready", timeoutMs: 90_000 },
    );
    assert.equal(result.outcome, "timeout");
    assert.equal(result.pr.ci, "pending");
  });

  it("passes since to the fetch for comment waits only", async () => {
    const seen = [];
    const fetchDetail = async (o) => (seen.push(o.since), detail({ ci: "pass", comments: [note("bob", "2026-12-02T00:00:00Z")] }));
    const deps = { fetchDetail, nextPoll: () => {}, now: clock().now, pause: async () => {} };
    const r = await waitFor(deps, { until: "comment", timeoutMs: 1000, since: T0 });
    await waitFor(deps, { until: "ci", timeoutMs: 1000 });
    assert.deepEqual(seen, [T0, undefined]);
    assert.equal(r.new.comments.length, 1);
  });

  it("survives transient errors but gives up after three in a row", async () => {
    const c = clock();
    let calls = 0;
    const flaky = async () => {
      calls++;
      if (calls === 1) throw new Error("blip");
      if (calls === 2) return detail();
      throw new Error("down");
    };
    const r = await waitFor(
      { fetchDetail: flaky, nextPoll: () => {}, now: c.now, pause: async () => c.advance(1000) },
      { until: "ci", timeoutMs: 60_000 },
    );
    assert.equal(r.outcome, "error");
    assert.equal(r.reason, "down");
    assert.equal(calls, 5);
  });

  it("reports a missing PR and stops when the client goes away", async () => {
    const base = { nextPoll: () => {}, now: clock().now, pause: async () => {} };
    assert.equal((await waitFor({ ...base, fetchDetail: async () => null }, { until: "ci", timeoutMs: 1000 })).reason, "not_found");
    const r = await waitFor({ ...base, fetchDetail: async () => detail() }, { until: "ci", timeoutMs: 1000, isCancelled: () => true });
    assert.equal(r.outcome, "cancelled");
  });
});

describe("untilNextPoll", () => {
  it("resolves on the next poll or the timer, whichever is first, and clears the timer", async () => {
    const cleared = [];
    const setTimer = (fn, ms) => ({ fn, ms });
    await untilNextPoll(() => Promise.resolve(), 5000, setTimer, (t) => cleared.push(t.ms));
    assert.deepEqual(cleared, [5000]);
    await untilNextPoll(() => new Promise(() => {}), 1, setTimeout, clearTimeout);
  });
});

describe("parseDuration", () => {
  it("parses units and defaults to seconds", () => {
    assert.deepEqual(["90", "90s", "1.5m", "2h", "250ms"].map(parseDuration), [90_000, 90_000, 90_000, 7_200_000, 250]);
    assert.equal(parseDuration("soon"), null);
    assert.equal(parseDuration(""), null);
  });
});

describe("runCommand", () => {
  const fakeFetch = (respond) => {
    const calls = [];
    const impl = async (url) => {
      calls.push(url);
      const { status = 200, body } = await respond(new URL(url), calls.length);
      return { ok: status < 400, status, json: async () => body };
    };
    return { impl, calls };
  };
  const capture = () => {
    const lines = [];
    return { out: (s) => lines.push(s), json: () => JSON.parse(lines.at(-1)) };
  };

  it("maps wait outcomes to exit codes", async () => {
    for (const [result, code] of [
      ["met", EXIT.ok],
      ["failed", EXIT.failed],
      ["error", EXIT.error],
    ]) {
      const f = fakeFetch(() => ({ body: { outcome: result, since: T0 } }));
      const o = capture();
      assert.equal(await runCommand("wait", ["o/r#1"], { until: "ci", timeout: "1m" }, { fetch: f.impl, out: o.out }), code);
      assert.equal(o.json().outcome, result);
    }
  });

  it("splits long waits into chunks and keeps the first since", async () => {
    const c = clock();
    const f = fakeFetch((url, n) => {
      c.advance(Number(url.searchParams.get("timeout").replace("ms", "")));
      return { body: { outcome: n < 3 ? "timeout" : "met", since: T0 } };
    });
    const code = await runCommand(
      "wait",
      ["https://github.com/o/r/pull/1"],
      { until: "comment", author: "baz", timeout: "10m", url: "http://h:1/" },
      { fetch: f.impl, out: () => {}, now: c.now },
    );
    assert.equal(code, EXIT.ok);
    const urls = f.calls.map((u) => new URL(u));
    assert.deepEqual(urls.map((u) => u.origin + u.pathname), Array(3).fill("http://h:1/api/wait"));
    assert.deepEqual(urls.map((u) => u.searchParams.get("timeout")), [`${WAIT_CHUNK_MS}ms`, `${WAIT_CHUNK_MS}ms`, "120000ms"]);
    assert.deepEqual(urls.map((u) => u.searchParams.get("since")), [null, T0, T0]);
    assert.equal(urls[0].searchParams.get("pr"), "o/r#1");
    assert.equal(urls[0].searchParams.get("author"), "baz");
  });

  it("stops at the overall timeout", async () => {
    const c = clock();
    const f = fakeFetch((url) => {
      c.advance(Number(url.searchParams.get("timeout").replace("ms", "")));
      return { body: { outcome: "timeout", since: T0 } };
    });
    const code = await runCommand("wait", ["o/r#1"], { until: "ci", timeout: "5m" }, { fetch: f.impl, out: () => {}, now: c.now });
    assert.equal(code, EXIT.timeout);
    assert.equal(f.calls.length, 2);
  });

  it("splits status from comments", async () => {
    const full = { key: "o/r#1", url: "u", viewer: "me", ci: "pass", checks: {}, threads: [1], comments: [2], reviews: [3] };
    const f = fakeFetch(() => ({ body: full }));
    const o = capture();
    await runCommand("status", ["o/r#1"], { checks: "all" }, { fetch: f.impl, out: o.out });
    assert.deepEqual(Object.keys(o.json()), ["key", "url", "viewer", "ci", "checks"]);
    assert.match(f.calls[0], /\/api\/pr\/o\/r\/1\?checks=all$/);
    await runCommand("comments", ["o/r#1"], { all: true, author: "baz" }, { fetch: f.impl, out: o.out });
    assert.deepEqual(o.json(), { key: "o/r#1", url: "u", viewer: "me", threads: [1], comments: [2], reviews: [3] });
    assert.match(f.calls[1], /threads=all&author=baz$/);
  });

  it("reports bad input, server errors and a missing server as JSON with exit 3", async () => {
    const o = capture();
    assert.equal(await runCommand("status", ["nope"], {}, { fetch: async () => assert.fail(), out: o.out }), EXIT.error);
    assert.match(o.json().error, /owner\/repo#123/);
    assert.equal(await runCommand("wait", ["o/r#1"], {}, { out: o.out }), EXIT.error);
    assert.match(o.json().error, /--until/);
    const f = fakeFetch(() => ({ status: 404, body: { error: "No PR o/r#1" } }));
    assert.equal(await runCommand("status", ["o/r#1"], {}, { fetch: f.impl, out: o.out }), EXIT.error);
    assert.equal(o.json().error, "No PR o/r#1");
    const down = async () => {
      throw Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });
    };
    assert.equal(await runCommand("prs", [], { port: "1" }, { fetch: down, out: o.out }), EXIT.error);
    assert.match(o.json().error, /not reachable at http:\/\/localhost:1 \(ECONNREFUSED\)/);
  });

  it("filters prs by role and passes event filters", async () => {
    const f = fakeFetch((url) =>
      url.pathname === "/api/prs" ? { body: { prs: [{ role: "mine" }, { role: "team" }] } } : { body: { events: [] } },
    );
    const o = capture();
    await runCommand("prs", [], { role: "team" }, { fetch: f.impl, out: o.out });
    assert.deepEqual(o.json().prs, [{ role: "team" }]);
    await runCommand("events", ["o/r#1"], { since: "4", boot: "b", kind: "ready" }, { fetch: f.impl, out: o.out });
    assert.match(f.calls[1], /\/api\/events\?since=4&boot=b&pr=o%2Fr%231&kind=ready$/);
  });

  it("adds a PR with a JSON POST", async () => {
    const seen = [];
    const impl = async (url, init) => {
      seen.push([url, init]);
      return { ok: true, status: 200, json: async () => ({ key: "o/r#1" }) };
    };
    const o = capture();
    assert.equal(await runCommand("add", ["https://github.com/o/r/pull/1"], {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.equal(seen[0][0], "http://localhost:7878/api/review-request");
    assert.equal(seen[0][1].method, "POST");
    assert.equal(seen[0][1].headers["content-type"], "application/json");
    assert.deepEqual(JSON.parse(seen[0][1].body), { pr: "o/r#1" });
    assert.equal(await runCommand("add", [], {}, { fetch: impl, out: o.out }), EXIT.error);
  });

  it("defers and undefers a PR with JSON POSTs", async () => {
    const seen = [];
    const impl = async (url, init) => {
      seen.push([url, init.method, JSON.parse(init.body)]);
      return { ok: true, status: 200, json: async () => ({ key: "o/r#1" }) };
    };
    const o = capture();
    assert.equal(await runCommand("defer", ["https://github.com/o/r/pull/1"], {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.equal(await runCommand("defer", ["o/r#1"], { days: "2.5" }, { fetch: impl, out: o.out }), EXIT.ok);
    assert.equal(await runCommand("undefer", ["o/r#1"], {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.deepEqual(seen, [
      ["http://localhost:7878/api/defer", "POST", { pr: "o/r#1" }],
      ["http://localhost:7878/api/defer", "POST", { pr: "o/r#1", days: 2.5 }],
      ["http://localhost:7878/api/undefer", "POST", { pr: "o/r#1" }],
    ]);
    assert.equal(await runCommand("defer", ["o/r#1"], { days: "soon" }, { fetch: impl, out: o.out }), EXIT.error);
    assert.match(o.json().error, /--days soon/);
    assert.equal(await runCommand("undefer", [], {}, { fetch: impl, out: o.out }), EXIT.error);
    assert.equal(seen.length, 3);
  });

  it("reads settings, and sets or unsets keys with one PUT of the whole file", async () => {
    const seen = [];
    let current = { pollSeconds: 60, lanes: [{ name: "auto-improve" }], features: { jira: false } };
    const impl = async (url, init = {}) => {
      seen.push([url, init.method ?? "GET", init.body && JSON.parse(init.body)]);
      if (init.method === "PUT") current = JSON.parse(init.body);
      return { ok: true, status: 200, json: async () => ({ settings: current }) };
    };
    const o = capture();
    assert.equal(await runCommand("settings", [], {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.deepEqual(seen.map(([, m]) => m), ["GET"]);

    const args = ["set", "features.teamQueue=false", "lanes[0].enabled=false", "defaultLane=Mine", "hideLabels=[\"agent\"]"];
    assert.equal(await runCommand("settings", args, {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.equal(seen.at(-1)[0], "http://localhost:7878/api/settings");
    assert.deepEqual(seen.at(-1)[2], {
      pollSeconds: 60,
      lanes: [{ name: "auto-improve", enabled: false }],
      features: { jira: false, teamQueue: false },
      defaultLane: "Mine",
      hideLabels: ["agent"],
    });

    assert.equal(await runCommand("settings", ["unset", "features", "lanes[0]"], {}, { fetch: impl, out: o.out }), EXIT.ok);
    assert.deepEqual(seen.at(-1)[2], { pollSeconds: 60, lanes: [], defaultLane: "Mine", hideLabels: ["agent"] });
  });

  it("reports bad settings commands without saving", async () => {
    const methods = [];
    const impl = async (_url, init = {}) => {
      methods.push(init.method ?? "GET");
      return { ok: true, status: 200, json: async () => ({ settings: {} }) };
    };
    for (const args of [["set"], ["set", "pollSeconds"], ["set", "=3"], ["set", "a..b=1"], ["reset"]]) {
      const o = capture();
      assert.equal(await runCommand("settings", args, {}, { fetch: impl, out: o.out }), EXIT.error, args.join(" "));
    }
    assert.ok(!methods.includes("PUT"));
  });

  it("passes the server's validation error through", async () => {
    const impl = async (_url, init = {}) =>
      init.method === "PUT"
        ? { ok: false, status: 400, json: async () => ({ error: "pollSeconds: must be a whole number of seconds, at least 10" }) }
        : { ok: true, status: 200, json: async () => ({ settings: {} }) };
    const o = capture();
    assert.equal(await runCommand("settings", ["set", "pollSeconds=5"], {}, { fetch: impl, out: o.out }), EXIT.error);
  });
});
