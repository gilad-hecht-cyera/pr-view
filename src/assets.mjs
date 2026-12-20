import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ASSETS_DIR = fileURLToPath(new URL("../assets/", import.meta.url));
const TYPES = {
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
};

export function loadAssets(dir = ASSETS_DIR) {
  const assets = new Map();
  for (const name of readdirSync(dir)) {
    const type = TYPES[extname(name)];
    if (!type) continue;
    const body = readFileSync(join(dir, name));
    const etag = `"${createHash("sha1").update(body).digest("base64url").slice(0, 16)}"`;
    assets.set(`/assets/${name}`, { type, body, etag });
  }
  return assets;
}

export function serveAsset(assets, req, res, pathname) {
  const asset = assets.get(pathname);
  if (!asset || req.method !== "GET") return false;
  const headers = { "content-type": asset.type, "cache-control": "no-cache", etag: asset.etag };
  if (req.headers["if-none-match"] === asset.etag) res.writeHead(304, headers).end();
  else res.writeHead(200, headers).end(asset.body);
  return true;
}
