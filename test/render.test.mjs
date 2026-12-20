import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { splitDeferred } from "../src/defer.mjs";
import { buildModel } from "../src/model.mjs";
import { CONTENT_SECURITY_POLICY, render } from "../src/render.mjs";
import { ME, pr, rollup, user, viewer } from "./fixtures.mjs";

describe("CONTENT_SECURITY_POLICY", () => {
  const html = render(buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } }));

  it("allows the page's only script by its hash", () => {
    assert.equal(html.match(/<script\b/g).length, 1);
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
    const hash = createHash("sha256").update(script).digest("base64");
    assert.ok(CONTENT_SECURITY_POLICY.includes(`script-src 'sha256-${hash}'`), CONTENT_SECURITY_POLICY);
  });

  it("still allows the script once the agent UI is on the page", () => {
    assert.match(html, /<dialog id="agent-dialog"/);
  });

  it("blocks everything else by default and forbids framing", () => {
    const directives = CONTENT_SECURITY_POLICY.split("; ");
    assert.ok(directives.includes("default-src 'none'"));
    assert.ok(directives.includes("frame-ancestors 'none'"));
    assert.ok(directives.includes("connect-src 'self'"));
  });
});

describe("send to agent", () => {
  const mine = (overrides) => pr({ author: user(ME), ...overrides });
  const cards = {
    green: mine(),
    changesRequested: mine({ reviewDecision: "CHANGES_REQUESTED" }),
    failing: mine({ commits: rollup("FAILURE") }),
    conflicting: mine({ mergeable: "CONFLICTING" }),
    draftFailing: mine({ isDraft: true, commits: rollup("FAILURE") }),
  };
  const reviewing = pr({ commits: rollup("FAILURE"), reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const results = { mine: Object.values(cards), requested: [reviewing] };
  const html = render(buildModel({ viewer, results }), { agents: { codex: { model: "gpt-x" } } });
  const hasButton = (p) => html.includes(`data-agent-pr="o/r#${p.number}"`);

  it("puts the agent icon only on my cards with something to fix", () => {
    assert.equal(hasButton(cards.green), false);
    assert.equal(hasButton(cards.changesRequested), true);
    assert.equal(hasButton(cards.failing), true);
    assert.equal(hasButton(cards.conflicting), true);
    assert.equal(hasButton(cards.draftFailing), true);
    assert.equal(hasButton(reviewing), false);
  });

  it("offers Claude and Codex in the header with their models", () => {
    assert.match(html, /data-agent-choice="claude" data-model="opus"/);
    assert.match(html, /data-agent-choice="codex" data-model="gpt-x"/);
    const defaults = render(buildModel({ viewer, results }));
    assert.match(defaults, /data-agent-choice="codex" data-model="Codex default"/);
  });
});

describe("defer", () => {
  const mine = [pr({ author: user(ME) }), pr({ author: user(ME) })];
  const review = pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const model = buildModel({ viewer, results: { mine, requested: [review] } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  const until = {
    [`o/r#${mine[1].number}`]: "2026-12-23T12:00:00.000Z",
    [`o/r#${review.number}`]: "2026-12-21T12:00:00.000Z",
  };
  const plain = render(model, {}, { now });
  const html = render(splitDeferred(model, (key) => until[key] ?? null), {}, { now });
  const section = html.match(/<details class="group deferred"[\s\S]*?<\/details>/)[0];
  const boards = html.slice(0, html.indexOf(section));

  it("puts the timer button on every card in Mine and Reviewing", () => {
    for (const p of [...mine, review]) assert.match(plain, new RegExp(`data-defer-pr="o/r#${p.number}"`));
  });

  it("moves deferred PRs to a collapsed Deferred section that says when each comes back", () => {
    assert.doesNotMatch(section, /<details[^>]*\bopen\b/);
    assert.match(section, /Deferred <span>2<\/span>/);
    for (const p of [mine[1], review]) {
      assert.match(section, new RegExp(`data-undefer-pr="o/r#${p.number}"`));
      assert.doesNotMatch(boards, new RegExp(`data-defer-pr="o/r#${p.number}"`));
    }
    assert.match(section, /back in 3d/);
    assert.match(section, /back in 24h/);
    assert.match(section, /data-wake="2026-12-21T12:00:00.000Z"/);
  });

  it("leaves deferred PRs out of the counts", () => {
    assert.match(plain, /<title>PReView · 1 to review<\/title>/);
    assert.match(html, /<title>PReView · 0 to review<\/title>/);
    assert.match(html, /Mine <span>1<\/span>/);
  });

  it("shows no Deferred section when nothing is deferred", () => {
    assert.doesNotMatch(plain, /class="group deferred"/);
  });

  it("says so when all my PRs are deferred", () => {
    const allMine = render(splitDeferred(model, (key) => (key.startsWith("o/r#") && key !== `o/r#${review.number}` ? "2026-12-23T12:00:00.000Z" : null)), {}, { now });
    assert.match(allMine, /All your open PRs are deferred/);
  });

  it("offers durations with the configured default marked", () => {
    const menu = (config) => render(model, config).match(/<div id="defer-menu"[\s\S]*?<\/div>/)[0];
    assert.deepEqual([...menu({}).matchAll(/data-defer-days="([\d.]+)"/g)].map((m) => m[1]), ["1", "3", "7", "14"]);
    assert.match(menu({}), /data-defer-days="3" class="default">3 days</);
    assert.match(menu({}), />1 week</);
    assert.match(menu({ deferDays: 5 }), /data-defer-days="5" class="default">5 days</);
  });
});
