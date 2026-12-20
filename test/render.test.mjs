import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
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

  it("offers Copy prompt next to Send, for people without either CLI", () => {
    assert.match(html, /<button type="button" id="agent-copy">Copy prompt<\/button><button type="button" id="agent-send" class="primary">Send<\/button>/);
  });

  it("offers Claude and Codex in the header with their models", () => {
    assert.match(html, /data-agent-choice="claude" data-model="opus"/);
    assert.match(html, /data-agent-choice="codex" data-model="gpt-x"/);
    const defaults = render(buildModel({ viewer, results }));
    assert.match(defaults, /data-agent-choice="codex" data-model="Codex default"/);
  });
});
