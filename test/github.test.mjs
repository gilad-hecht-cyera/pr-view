import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createDashboardFetcher, DETAILS_QUERY, requestReview, resolveToken } from "../src/github.mjs";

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

describe("createDashboardFetcher", () => {
  const searches = { mine: "author:@me", requested: "user-review-requested:@me" };
  const lite = (id, updatedAt = "t1", extra = {}) => ({ id, number: Number(id.slice(1)), updatedAt, headRefOid: "h1", ...extra });
  const heavy = (id, updatedAt, extra = {}) => ({ id, number: Number(id.slice(1)), updatedAt, headRefOid: "h1", title: `PR ${id}`, ...extra });

  function github(initial) {
    const state = { search: initial, heavy: {}, calls: [] };
    const request = async (query, vars) => {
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
    const fetcher = createDashboardFetcher({ searches, request: gh.request, now: () => t, fullEveryMs: 1000, batchSize: 2, ...opts });
    return { gh, fetcher, advance: (ms) => (t += ms) };
  }

  it("fetches details for every PR first, in batches, and merges lite fields on top", async () => {
    const { gh, fetcher } = setup(
      { mine: [lite("p1", "t1", { mergeStateStatus: "CLEAN" })], requested: [lite("p2"), lite("p3"), lite("p1")] },
      { p1: heavy("p1", "t1", { mergeStateStatus: "BLOCKED" }), p2: heavy("p2", "t1"), p3: heavy("p3", "t1") },
    );
    const data = await fetcher();
    assert.deepEqual(gh.state.calls, [["p1", "p2"], ["p3"]]);
    assert.deepEqual(data.viewer, { login: "me" });
    assert.deepEqual(data.results.mine.map((p) => [p.id, p.title, p.mergeStateStatus]), [["p1", "PR p1", "CLEAN"]]);
    assert.deepEqual(data.results.requested.map((p) => p.id), ["p2", "p3", "p1"]);
    assert.deepEqual(fetcher.stats, { rateLimit: { remaining: 4000 }, fetched: 3, full: true });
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

  it("leaves merge state out of the team search, which GitHub times out computing", async () => {
    const queries = [];
    const request = async (query, vars) => {
      queries.push(query);
      return Object.fromEntries(Object.keys(vars).map((key) => [key, { nodes: [] }]));
    };
    await createDashboardFetcher({ request })();
    const selection = (key) => queries[0].match(new RegExp(`${key}: search\\([^)]*\\) \\{ nodes \\{ ([^}]*)`))[1];
    for (const key of ["mine", "requested", "reviewed"]) assert.match(selection(key), /mergeable mergeStateStatus/, key);
    assert.doesNotMatch(selection("team"), /merge/);
    assert.doesNotMatch(queries[0].match(/fragment lite[\s\S]*/)[0], /merge/);
  });
});
