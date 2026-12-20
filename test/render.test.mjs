import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { buildModel } from "../src/model.mjs";
import { CONTENT_SECURITY_POLICY, render } from "../src/render.mjs";
import { FEATURES } from "../src/settings.mjs";
import { renderSettings, SETTINGS_CSP } from "../src/settings-page.mjs";
import { ME, pr, user, viewer } from "./fixtures.mjs";

const scriptHash = (html) => {
  const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
  return createHash("sha256").update(script).digest("base64");
};

describe("CONTENT_SECURITY_POLICY", () => {
  const html = render(buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } }));

  it("allows the page's only script by its hash", () => {
    assert.equal(html.match(/<script\b/g).length, 1);
    assert.ok(CONTENT_SECURITY_POLICY.includes(`script-src 'sha256-${scriptHash(html)}'`), CONTENT_SECURITY_POLICY);
  });

  it("blocks everything else by default and forbids framing", () => {
    const directives = CONTENT_SECURITY_POLICY.split("; ");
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
    assert.equal(scriptHash(html), scriptHash(board({})));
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

  it("allows its only script by its own hash", () => {
    assert.equal(html.match(/<script type="module"/g).length, 1);
    assert.ok(SETTINGS_CSP.includes(`script-src 'sha256-${scriptHash(html)}'`));
    assert.ok(SETTINGS_CSP.split("; ").includes("frame-ancestors 'none'"));
    assert.notEqual(SETTINGS_CSP, CONTENT_SECURITY_POLICY);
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
