import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { buildModel } from "../src/model.mjs";
import { CONTENT_SECURITY_POLICY, render } from "../src/render.mjs";
import { ME, pr, user, viewer } from "./fixtures.mjs";

describe("CONTENT_SECURITY_POLICY", () => {
  const html = render(buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } }));

  it("allows the page's only script by its hash", () => {
    assert.equal(html.match(/<script\b/g).length, 1);
    const script = html.match(/<script type="module">([\s\S]*?)<\/script>/)[1];
    const hash = createHash("sha256").update(script).digest("base64");
    assert.ok(CONTENT_SECURITY_POLICY.includes(`script-src 'sha256-${hash}'`), CONTENT_SECURITY_POLICY);
  });

  it("blocks everything else by default and forbids framing", () => {
    const directives = CONTENT_SECURITY_POLICY.split("; ");
    assert.ok(directives.includes("default-src 'none'"));
    assert.ok(directives.includes("frame-ancestors 'none'"));
    assert.ok(directives.includes("connect-src 'self'"));
  });
});
