import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { requestReview } from "../src/github.mjs";

const reply = (status, body) => async (url, init) => ({ ok: status < 400, status, json: async () => body, url, init });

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
