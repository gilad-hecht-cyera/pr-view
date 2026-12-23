import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, before, describe, it } from "node:test";
import { loadAssets, serveAsset } from "../src/assets.mjs";

describe("loadAssets", () => {
  it("loads the scripts and styles the pages link to", () => {
    const assets = loadAssets();
    for (const path of ["/assets/board.js", "/assets/keys.js", "/assets/board.css", "/assets/settings.js", "/assets/settings.css"]) {
      assert.ok(assets.get(path)?.body.length, path);
    }
    assert.match(assets.get("/assets/board.js").type, /^text\/javascript/);
    assert.match(assets.get("/assets/board.css").type, /^text\/css/);
  });

  it("parses the page scripts as modules", () => {
    for (const name of ["board.js", "keys.js", "settings.js"]) {
      const file = fileURLToPath(new URL(`../assets/${name}`, import.meta.url));
      const check = spawnSync(process.execPath, ["--check", file], { encoding: "utf8" });
      assert.equal(check.status, 0, `${name}: ${check.stderr}`);
    }
  });
});

describe("serveAsset", () => {
  let dir;
  let server;
  let base;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pr-view-assets-"));
    await writeFile(join(dir, "app.js"), "console.log(1);\n");
    await writeFile(join(dir, "notes.txt"), "secret");
    const assets = loadAssets(dir);
    server = createServer((req, res) => {
      if (!serveAsset(assets, req, res, new URL(req.url, "http://x").pathname)) res.writeHead(404).end();
    });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    server.close();
    await rm(dir, { recursive: true, force: true });
  });

  it("serves known files with their type and an ETag, revalidated on each load", async () => {
    const res = await fetch(`${base}/assets/app.js`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), "console.log(1);\n");
    assert.match(res.headers.get("content-type"), /^text\/javascript/);
    assert.equal(res.headers.get("cache-control"), "no-cache");
    const again = await fetch(`${base}/assets/app.js`, { headers: { "if-none-match": res.headers.get("etag") } });
    assert.equal(again.status, 304);
  });

  it("serves nothing else: other types, other paths, other methods", async () => {
    for (const path of ["/assets/notes.txt", "/assets/../package.json", "/assets/%2e%2e/package.json", "/assets/missing.js", "/app.js"]) {
      assert.equal((await fetch(base + path)).status, 404, path);
    }
    assert.equal((await fetch(`${base}/assets/app.js`, { method: "POST" })).status, 404);
  });
});
