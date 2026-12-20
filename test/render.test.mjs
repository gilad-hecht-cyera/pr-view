import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { buildModel } from "../src/model.mjs";
import { CONTENT_SECURITY_POLICY, render } from "../src/render.mjs";
import { FEATURES } from "../src/settings.mjs";
import { renderSettings } from "../src/settings-page.mjs";
import { ME, pr, rollup, user, viewer } from "./fixtures.mjs";

const scripts = (html) => [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
const styles = (html) => [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);

describe("CONTENT_SECURITY_POLICY", () => {
  const html = render(buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } }));

  it("loads its script and styles from the server's own files, with nothing inline", () => {
    assert.deepEqual(scripts(html), ['<script type="module" src="/assets/board.js">']);
    assert.deepEqual(styles(html), ["/assets/board.css"]);
    assert.doesNotMatch(html, /<style\b/);
  });

  it("allows only the server's own scripts, blocks everything else by default and forbids framing", () => {
    const directives = CONTENT_SECURITY_POLICY.split("; ");
    assert.ok(directives.includes("script-src 'self'"));
    assert.ok(directives.includes("default-src 'none'"));
    assert.ok(directives.includes("frame-ancestors 'none'"));
    assert.ok(directives.includes("connect-src 'self'"));
  });
});

describe("render with features", () => {
  const mine = pr({ title: "[ABC-9] Fix", author: user(ME) });
  const board = (config) => render(buildModel({ viewer, results: { mine: [mine], team: [pr()] } }, config), config);

  it("shows every feature and a settings link by default", () => {
    const html = board({});
    assert.match(html, /id="add-pr"/);
    assert.match(html, /id="notify"/);
    assert.match(html, /class="copy jira" data-copy="ABC-9"/);
    assert.match(html, /details class="group team"/);
    assert.match(html, /href="\/settings"/);
  });

  it("leaves out what is turned off, with the same script", () => {
    const features = { addPr: false, notifications: false, jira: false, teamQueue: false };
    const html = board({ features });
    assert.doesNotMatch(html, /id="add-pr"|id="notify"|class="copy jira"|details class="group team"/);
    assert.match(html, /href="\/settings"/);
    assert.deepEqual(scripts(html), scripts(board({})));
  });
});

describe("renderSettings", () => {
  const config = {
    defaultLane: "Mine",
    lanes: [{ name: "auto-improve", branch: "/auto-improve/", color: "#ffcb6b", enabled: false }, { name: "<b>x</b>" }],
    hideLabels: ["agent", "wip"],
    features: { teamQueue: false },
    notify: { team: ["review_requested"] },
  };
  const html = renderSettings(config, { path: "/home/me/config.json" });

  it("loads its script and the shared styles from files, besides the settings as data", () => {
    assert.deepEqual(scripts(html), [
      '<script type="application/json" id="settings-data">',
      '<script type="module" src="/assets/settings.js">',
    ]);
    assert.deepEqual(styles(html), ["/assets/board.css", "/assets/settings.css"]);
    assert.doesNotMatch(html, /<style\b/);
  });

  it("shows a switch per feature in its current state", () => {
    for (const f of FEATURES) assert.match(html, new RegExp(`data-feature="${f.key}" data-default="${f.default}"`));
    assert.match(html, /data-feature="teamQueue" data-default="true" >/);
    assert.match(html, /data-feature="jira" data-default="true" checked>/);
  });

  it("fills lanes, labels and notify from the config, escaped", () => {
    assert.match(html, /<input data-lane="enabled" type="checkbox" title="Lane on" >/);
    assert.match(html, /value="\/auto-improve\/"/);
    assert.match(html, /value="&lt;b&gt;x&lt;\/b&gt;"/);
    assert.doesNotMatch(html, /<b>x<\/b>/);
    assert.match(html, /data-path="hideLabels" name="hideLabels" type="text" value="agent, wip"/);
    assert.match(html, /data-notify-role="team" data-notify-kind="review_requested" [^>]*checked>/);
    assert.doesNotMatch(html, /data-notify-role="mine" data-notify-kind="ready" [^>]*checked>/);
    assert.match(html, /\/home\/me\/config\.json/);
  });

  it("embeds the settings as JSON that can't close its script tag", () => {
    const tricky = renderSettings({ defaultLane: "</script><script>alert(1)</script>" });
    const data = tricky.match(/<script type="application\/json" id="settings-data">([\s\S]*?)<\/script>/)[1];
    assert.doesNotMatch(data, /<\/script>/);
    assert.equal(JSON.parse(data).settings.defaultLane, "</script><script>alert(1)</script>");
  });

  it("works with an empty config", () => {
    const empty = renderSettings({});
    assert.match(empty, /data-path="defaultLane"[^>]*value=""/);
    assert.match(empty, /data-notify-role="mine" data-notify-kind="ready" [^>]*checked>/);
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

  it("leaves out ✦, the agent switch and the dialog when sendToAgent is off", () => {
    const off = render(buildModel({ viewer, results }), { features: { sendToAgent: false } });
    assert.doesNotMatch(off, /data-agent-pr=|data-agent-choice=|id="agent-dialog"|sends the PR's issues to an agent/);
    assert.match(html, /id="agent-dialog"/);
  });
});
