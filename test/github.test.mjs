import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDashboardFetcher, DETAILS_QUERY, fetchJobLog, GitHubError, MERGE_QUERY, PULSE_QUERY, requestReview, resolveToken } from "../src/github.mjs";
import { rollup } from "./fixtures.mjs";

const reply = (status, body) => async (url, init) => ({ ok: status < 400, status, json: async () => body, url, init });

describe("resolveToken", () => {
  const commands = (outputs) => {
    const calls = [];
    const run = (command, args) => {
      calls.push([command, ...args].join(" "));
      if (outputs[command] instanceof Error) throw outputs[command];
      return outputs[command] ?? "";
    };
    return { calls, run };
  };
  const keychain = "security find-generic-password -s pr-view -w";

  it("prefers GITHUB_TOKEN, then GH_TOKEN, without running anything", () => {
    const { calls, run } = commands({});
    assert.equal(resolveToken({ env: { GITHUB_TOKEN: "env1", GH_TOKEN: "env2" }, run }), "env1");
    assert.equal(resolveToken({ env: { GH_TOKEN: "env2" }, run }), "env2");
    assert.deepEqual(calls, []);
  });

  it("reads the pr-view Keychain item before falling back to gh", () => {
    const { calls, run } = commands({ security: "narrow\n", gh: "broad\n" });
    assert.equal(resolveToken({ env: {}, run }), "narrow");
    assert.deepEqual(calls, [keychain]);
  });

  it("uses gh when the Keychain item is missing or the security tool does not exist", () => {
    for (const missing of [new Error("exit 44"), Object.assign(new Error("spawn security ENOENT"), { code: "ENOENT" }), ""]) {
      const { calls, run } = commands({ security: missing, gh: "broad\n" });
      assert.equal(resolveToken({ env: {}, run }), "broad");
      assert.deepEqual(calls, [keychain, "gh auth token"]);
    }
  });

  it("explains every source when none has a token", () => {
    const { run } = commands({ security: new Error("exit 44"), gh: new Error("not logged in") });
    assert.throws(() => resolveToken({ env: {}, run }), /GITHUB_TOKEN.*pr-view.*gh auth login/);
  });
});

describe("requestReview", () => {
  const ref = { token: "tok", owner: "o", repo: "r", number: 5, login: "me" };

  it("posts my login to the PR's requested reviewers", async () => {
    let seen;
    const fetchImpl = async (url, init) => {
      seen = { url, init };
      return reply(201, { html_url: "https://github.com/o/r/pull/5", title: "T", requested_reviewers: [{ login: "me" }] })();
    };
    assert.deepEqual(await requestReview({ ...ref, fetchImpl }), { url: "https://github.com/o/r/pull/5", title: "T" });
    assert.equal(seen.url, "https://api.github.com/repos/o/r/pulls/5/requested_reviewers");
    assert.equal(seen.init.method, "POST");
    assert.equal(seen.init.headers.authorization, "bearer tok");
    assert.deepEqual(JSON.parse(seen.init.body), { reviewers: ["me"] });
  });

  it("passes GitHub's error message and status through", async () => {
    const fetchImpl = reply(422, { message: "Validation Failed", errors: ["Review cannot be requested from pull request author."] });
    await assert.rejects(requestReview({ ...ref, fetchImpl }), {
      status: 422,
      message: "Validation Failed: Review cannot be requested from pull request author.",
    });
    await assert.rejects(requestReview({ ...ref, fetchImpl: reply(404, { message: "Not Found" }) }), { status: 404, message: "Not Found" });
  });

  it("fails when GitHub accepts the call but does not add me", async () => {
    const fetchImpl = reply(201, { requested_reviewers: [{ login: "someone" }] });
    await assert.rejects(requestReview({ ...ref, fetchImpl }), { status: 422, message: /did not add me/ });
  });
});

describe("fetchJobLog", () => {
  const response = (status, { location, text = "" } = {}) => ({
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (name) => (name === "location" ? location : null) },
    text: async () => text,
  });

  it("follows GitHub's redirect to the log without sending the token there", async () => {
    const seen = [];
    const fetchImpl = async (url, init) => {
      seen.push({ url, init });
      return seen.length === 1 ? response(302, { location: "https://logs.example/signed" }) : response(200, { text: "the log" });
    };
    assert.equal(await fetchJobLog({ token: "tok", owner: "o", repo: "r", jobId: "22", fetchImpl }), "the log");
    assert.equal(seen[0].url, "https://api.github.com/repos/o/r/actions/jobs/22/logs");
    assert.equal(seen[0].init.headers.authorization, "bearer tok");
    assert.equal(seen[0].init.redirect, "manual");
    assert.equal(seen[1].url, "https://logs.example/signed");
    assert.equal(seen[1].init?.headers?.authorization, undefined);
  });

  it("reports GitHub's status when the log is not available", async () => {
    await assert.rejects(fetchJobLog({ token: "t", owner: "o", repo: "r", jobId: "1", fetchImpl: async () => response(403) }), {
      status: 403,
      message: /GitHub API 403/,
    });
    const goneLog = async (url) => (url.includes("api.github.com") ? response(302, { location: "https://logs.example/x" }) : response(404));
    await assert.rejects(fetchJobLog({ token: "t", owner: "o", repo: "r", jobId: "1", fetchImpl: goneLog }), { status: 404 });
  });
});

describe("createDashboardFetcher", () => {
  const searches = { mine: "author:@me", requested: "user-review-requested:@me" };
  const lite = (id, updatedAt = "t1", extra = {}) => ({ id, number: Number(id.slice(1)), state: "OPEN", updatedAt, headRefOid: "h1", ...extra });
  const heavy = (id, updatedAt, extra = {}) => ({ id, number: Number(id.slice(1)), updatedAt, headRefOid: "h1", title: `PR ${id}`, ...extra });

  function github(initial) {
    const state = { search: initial, heavy: {}, live: {}, calls: [], mergeCalls: [], pulses: [] };
    const request = async (query, vars) => {
      if (query === MERGE_QUERY) {
        state.mergeCalls.push(vars.ids);
        if (state.mergeError) throw state.mergeError;
        return { nodes: vars.ids.map((id) => ({ id, headRefOid: state.heavy[id]?.headRefOid ?? "h1", mergeStateStatus: "CLEAN" })) };
      }
      if (query === PULSE_QUERY) {
        state.pulses.push(vars.ids);
        return { rateLimit: { remaining: 3000 }, nodes: vars.ids.map((id) => (id in state.live ? state.live[id] : lite(id))) };
      }
      if (query === DETAILS_QUERY) {
        state.calls.push(vars.ids);
        return { rateLimit: { remaining: 4000 }, nodes: vars.ids.map((id) => state.heavy[id] ?? null) };
      }
      assert.match(query, /fragment lite/);
      assert.deepEqual(Object.keys(vars), Object.keys(searches));
      return {
        rateLimit: { remaining: 4999 },
        viewer: { login: "me" },
        ...Object.fromEntries(Object.keys(searches).map((k) => [k, { nodes: state.search[k] ?? [] }])),
      };
    };
    return { state, request };
  }

  function setup(search, heavyById, opts = {}) {
    const gh = github(search);
    gh.state.heavy = heavyById;
    let t = 0;
    const fetcher = createDashboardFetcher({ searches, request: gh.request, now: () => t, fullEveryMs: 1000, batchSize: 2, mergeBatchSize: 2, ...opts });
    return { gh, fetcher, advance: (ms) => (t += ms) };
  }

  it("batches details and merge checks once per unique PR", async () => {
    const { gh, fetcher } = setup(
      { mine: [lite("p1")], requested: [lite("p2"), lite("p3"), lite("p1")] },
      { p1: heavy("p1", "t1"), p2: heavy("p2", "t1"), p3: heavy("p3", "t1") },
    );
    const data = await fetcher();
    assert.deepEqual(gh.state.calls, [["p1", "p2"], ["p3"]]);
    assert.deepEqual(gh.state.mergeCalls, gh.state.calls);
    assert.deepEqual(data.viewer, { login: "me" });
    assert.deepEqual(data.results.mine.map((p) => [p.id, p.title, p.mergeStateStatus]), [["p1", "PR p1", "CLEAN"]]);
    assert.deepEqual(data.results.requested.map((p) => p.id), ["p2", "p3", "p1"]);
    assert.deepEqual(fetcher.stats, { rateLimit: { remaining: 4000 }, fetched: 3, full: true, pulse: false, closed: 0 });
  });

  it("refetches only PRs that are new or changed, then everything after the full interval", async () => {
    const { gh, fetcher, advance } = setup({ mine: [lite("p1"), lite("p2")] }, { p1: heavy("p1", "t1"), p2: heavy("p2", "t1") });
    await fetcher();
    gh.state.calls.length = 0;

    advance(100);
    const ci = await fetcher();
    assert.deepEqual(gh.state.calls, []);
    assert.equal(fetcher.stats.fetched, 0);
    assert.equal(ci.results.mine.length, 2);

    gh.state.search = { mine: [lite("p1", "t2"), lite("p2", "t1", { headRefOid: "h2" }), lite("p4")] };
    gh.state.heavy = { p1: heavy("p1", "t2", { title: "new" }), p2: heavy("p2", "t1", { headRefOid: "h2" }), p4: heavy("p4", "t1") };
    advance(100);
    const changed = await fetcher();
    assert.deepEqual(gh.state.calls, [["p1", "p2"], ["p4"]]);
    assert.equal(changed.results.mine[0].title, "new");
    gh.state.calls.length = 0;

    advance(1000);
    await fetcher();
    assert.deepEqual(gh.state.calls.flat(), ["p1", "p2", "p4"]);
    assert.equal(fetcher.stats.full, true);
  });

  it("does a full fetch when asked", async () => {
    const { gh, fetcher, advance } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    await fetcher();
    advance(10);
    await fetcher({ full: true });
    assert.deepEqual(gh.state.calls, [["p1"], ["p1"]]);
  });

  it("forgets PRs that left the searches and drops ones it cannot read", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1"), lite("p2")] }, { p1: heavy("p1", "t1") });
    const first = await fetcher();
    assert.deepEqual(first.results.mine.map((p) => p.id), ["p1"]);
    gh.state.search = { mine: [] };
    await fetcher();
    gh.state.search = { mine: [lite("p1")] };
    gh.state.calls.length = 0;
    await fetcher();
    assert.deepEqual(gh.state.calls, [["p1"]]);
  });

  it("drops PRs that search still returns after they closed or merged", async () => {
    const { gh, fetcher } = setup(
      { mine: [lite("p1"), lite("p2", "t1", { state: "MERGED" }), lite("p3", "t1", { state: "CLOSED" })] },
      { p1: heavy("p1", "t1"), p2: heavy("p2", "t1"), p3: heavy("p3", "t1") },
    );
    const data = await fetcher();
    assert.deepEqual(data.results.mine.map((p) => p.id), ["p1"]);
    assert.deepEqual(gh.state.calls, [["p1"]]);
  });

  it("pulses the known PRs by id between polls, without searching", async () => {
    const { gh, fetcher } = setup(
      { mine: [lite("p1"), lite("p2"), lite("p3")], requested: [lite("p4"), lite("p5")] },
      { p1: heavy("p1", "t1"), p2: heavy("p2", "t1"), p3: heavy("p3", "t1"), p4: heavy("p4", "t1"), p5: heavy("p5", "t1") },
      { pulseBatchSize: 4 },
    );
    await fetcher();
    gh.state.calls.length = 0;
    gh.state.search = { mine: [], requested: [] };
    gh.state.live = {
      p1: lite("p1", "t1", { commits: rollup("FAILURE") }),
      p2: lite("p2", "t1", { state: "MERGED" }),
      p3: lite("p3", "t2"),
      p4: lite("p4", "t1", { state: "CLOSED" }),
      p5: null,
    };
    gh.state.heavy.p3 = heavy("p3", "t2", { title: "edited" });

    const data = await fetcher({ pulse: true });
    assert.deepEqual(gh.state.pulses, [["p1", "p2", "p3", "p4"], ["p5"]]);
    assert.deepEqual(gh.state.calls, [["p3"]]);
    assert.deepEqual(data.results.mine.map((p) => [p.id, p.title, p.commits?.nodes[0].commit.statusCheckRollup.state]), [
      ["p1", "PR p1", "FAILURE"],
      ["p3", "edited", undefined],
    ]);
    assert.deepEqual(data.results.requested, []);
    assert.deepEqual(data.viewer, { login: "me" });
    assert.deepEqual(fetcher.stats, { rateLimit: { remaining: 4000 }, fetched: 1, full: false, pulse: true, closed: 3 });
  });

  it("checks merge state on a pulse only for PRs whose head, CI, review or draft state moved", async () => {
    const { gh, fetcher } = setup(
      { mine: ["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => lite(id)) },
      Object.fromEntries(["p1", "p2", "p3", "p4", "p5", "p6"].map((id) => [id, heavy(id, "t1")])),
    );
    await fetcher();
    gh.state.mergeCalls.length = 0;
    gh.state.calls.length = 0;
    gh.state.live = {
      p2: lite("p2", "t1", { commits: rollup("SUCCESS") }),
      p3: lite("p3", "t1", { reviewDecision: "APPROVED" }),
      p4: lite("p4", "t2"),
      p5: lite("p5", "t1", { isDraft: true }),
      p6: lite("p6", "t2", { headRefOid: "h2" }),
    };
    gh.state.heavy.p4 = heavy("p4", "t2");
    gh.state.heavy.p6 = heavy("p6", "t2", { headRefOid: "h2" });
    const data = await fetcher({ pulse: true });
    assert.deepEqual(gh.state.calls, [["p4", "p6"]]);
    assert.deepEqual(gh.state.mergeCalls.flat().sort(), ["p2", "p3", "p5", "p6"]);
    assert.deepEqual(data.results.mine.map((p) => p.mergeStateStatus), ["CLEAN", "CLEAN", "CLEAN", "CLEAN", "CLEAN", "CLEAN"]);

    gh.state.mergeCalls.length = 0;
    await fetcher({ pulse: true });
    assert.deepEqual(gh.state.mergeCalls, []);
  });

  it("does not carry merge state over a new head commit", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    await fetcher();
    gh.state.live = { p1: lite("p1", "t2", { headRefOid: "h2" }) };
    gh.state.heavy.p1 = heavy("p1", "t2", { headRefOid: "h2" });
    gh.state.mergeError = new GitHubError(502, "Bad Gateway");
    const data = await fetcher({ pulse: true });
    assert.equal(data.results.mine[0].mergeStateStatus, "UNKNOWN");
  });

  it("keeps pulsing when some PRs can no longer be resolved", async () => {
    const { gh } = setup({ mine: [lite("p1"), lite("p2")] }, { p1: heavy("p1", "t1"), p2: heavy("p2", "t1") });
    const fetcher = createDashboardFetcher({ searches, request: async (q, v) => {
      if (q !== PULSE_QUERY) return gh.request(q, v);
      throw Object.assign(new Error("GitHub GraphQL: Could not resolve"), {
        errors: [{ type: "NOT_FOUND", message: "Could not resolve to a node" }],
        data: { nodes: [lite("p1"), null] },
      });
    } });
    await fetcher();
    const data = await fetcher({ pulse: true });
    assert.deepEqual(data.results.mine.map((p) => p.id), ["p1"]);
  });

  it("fails a pulse on other GraphQL errors", async () => {
    const { gh } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    const fetcher = createDashboardFetcher({ searches, request: async (q, v) => {
      if (q !== PULSE_QUERY) return gh.request(q, v);
      throw Object.assign(new Error("GitHub GraphQL: Forbidden"), { errors: [{ type: "FORBIDDEN" }], data: { nodes: [null] } });
    } });
    await fetcher();
    await assert.rejects(fetcher({ pulse: true }), /Forbidden/);
  });

  it("says it can pulse only once a poll has worked", async () => {
    const { fetcher } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    assert.equal(fetcher.canPulse(), false);
    await fetcher();
    assert.equal(fetcher.canPulse(), true);
  });

  it("keeps the board moving on a pulse when the merge check times out", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1"), lite("p2")] }, { p1: heavy("p1", "t1"), p2: heavy("p2", "t1") });
    await fetcher();
    gh.state.live = { p1: lite("p1", "t1", { state: "MERGED" }), p2: lite("p2", "t1", { commits: rollup("SUCCESS") }) };
    gh.state.mergeError = new GitHubError(502, "Bad Gateway");
    const data = await fetcher({ pulse: true });
    assert.deepEqual(data.results.mine.map((p) => [p.id, p.mergeStateStatus]), [["p2", "UNKNOWN"]]);
  });

  it("polls instead of pulsing before the first poll or when a full fetch is asked", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    await fetcher({ pulse: true });
    await fetcher({ pulse: true, full: true });
    assert.deepEqual(gh.state.pulses, []);
    assert.deepEqual(gh.state.calls, [["p1"], ["p1"]]);
    assert.equal(fetcher.stats.pulse, false);
  });

  it("batches card details by 25 and merge checks by 10 by default", async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `p${i + 1}`);
    const gh = github({ mine: ids.map((id) => lite(id)) });
    gh.state.heavy = Object.fromEntries(ids.map((id) => [id, heavy(id, "t1")]));
    await createDashboardFetcher({ searches, request: gh.request })();
    assert.deepEqual(gh.state.calls.map((b) => b.length), [25, 5]);
    assert.deepEqual(gh.state.mergeCalls.map((b) => b.length), [10, 10, 10]);
  });

  it("asks GitHub nothing when a pulse has no PRs to check", async () => {
    const { gh, fetcher } = setup({}, {});
    await fetcher();
    const data = await fetcher({ pulse: true });
    assert.deepEqual(gh.state.pulses, []);
    assert.deepEqual(data.results, { mine: [], requested: [] });
  });

  it("retries the details on the next poll when they fail", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1")] }, { p1: heavy("p1", "t1") });
    const request = gh.request;
    let fail = true;
    const flaky = createDashboardFetcher({
      searches,
      now: () => 0,
      request: async (q, v) => {
        if (q === DETAILS_QUERY && fail) throw new Error("boom");
        return request(q, v);
      },
    });
    await assert.rejects(flaky(), /boom/);
    fail = false;
    const data = await flaky();
    assert.deepEqual(data.results.mine.map((p) => p.title), ["PR p1"]);
    assert.equal(flaky.stats.full, true);
    assert.equal(fetcher.stats.fetched, 0);
  });

  it("removes closed PRs even if GitHub times out computing merge state, then retries", async () => {
    const { gh, fetcher } = setup({ mine: [lite("p1"), lite("p2")] }, { p1: heavy("p1", "t1"), p2: heavy("p2", "t1") });
    await fetcher();
    gh.state.search.mine = [lite("p2")];
    gh.state.mergeError = new GitHubError(502, "Bad Gateway");
    const next = await fetcher();
    assert.deepEqual(next.results.mine.map(p => p.id), ["p2"]);
    assert.equal(next.results.mine[0].mergeStateStatus, "UNKNOWN");
    gh.state.mergeError = null;
    assert.equal((await fetcher()).results.mine[0].mergeStateStatus, "CLEAN");
    assert.equal(fetcher.stats.fetched, 0);
    gh.state.mergeError = new GitHubError(403, "Forbidden");
    await assert.rejects(fetcher(), /Forbidden/);
  });

  it("leaves merge state out of all searches and dashboard detail requests", async () => {
    const queries = [];
    const request = async (query, vars) => {
      queries.push(query);
      return Object.fromEntries(Object.keys(vars).map((key) => [key, { nodes: [] }]));
    };
    await createDashboardFetcher({ request })();
    assert.doesNotMatch(queries[0], /mergeable|mergeStateStatus/);
    assert.doesNotMatch(DETAILS_QUERY, /mergeable|mergeStateStatus/);
  });
});
