#!/usr/bin/env node
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { fetchDashboardData, resolveToken } from "../src/github.mjs";
import { buildModel } from "../src/model.mjs";
import { render } from "../src/render.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: "string", short: "o", default: resolve(ROOT, "dist/index.html") },
    config: { type: "string", short: "c", default: resolve(ROOT, "config.json") },
    port: { type: "string", short: "p", default: "7878" },
    help: { type: "boolean", short: "h" },
  },
});

const USAGE = `pr-view <command>

  build [-o dist/index.html]   fetch from GitHub and write a static, zero-JS HTML file
  serve [-p 7878]              serve the same page, re-rendered on each load (30s cache)

  -c, --config <file>          config file (default: ./config.json)
Token: $GITHUB_TOKEN, $GH_TOKEN, or \`gh auth token\`.`;

async function loadConfig(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Bad config ${path}: ${err.message}`);
  }
}

async function generate(config, token) {
  const data = await fetchDashboardData({ token, extraQualifiers: config.extraQualifiers });
  return render(buildModel(data, config), config);
}

async function build() {
  const config = await loadConfig(values.config);
  const html = await generate(config, resolveToken());
  await mkdir(dirname(values.out), { recursive: true });
  const tmp = `${values.out}.tmp`;
  await writeFile(tmp, html);
  await rename(tmp, values.out);
  console.log(`wrote ${values.out}`);
}

async function serve() {
  const token = resolveToken();
  let cache = { at: 0, html: "" };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname !== "/") {
      res.writeHead(404).end();
      return;
    }
    try {
      if (Date.now() - cache.at > 30_000 || url.searchParams.has("fresh")) {
        const config = await loadConfig(values.config);
        cache = { at: Date.now(), html: await generate(config, token) };
      }
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(cache.html);
    } catch (err) {
      console.error(err);
      res.writeHead(502, { "content-type": "text/plain" }).end(String(err.message ?? err));
    }
  });
  server.listen(Number(values.port), "127.0.0.1", () => console.log(`http://localhost:${values.port}`));
}

const command = positionals[0] ?? "build";
if (values.help || !["build", "serve"].includes(command)) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}
await (command === "serve" ? serve() : build()).catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
