#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createApi } from "../src/api.mjs";
import { createEventLog, createTracker, DEFAULT_NOTIFY, describe, shouldNotify } from "../src/events.mjs";
import { fetchDashboardData, fetchPr, resolveToken } from "../src/github.mjs";
import { buildModel } from "../src/model.mjs";
import { render } from "../src/render.mjs";
import { createStore } from "../src/store.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", short: "c", default: resolve(ROOT, "config.json") },
    port: { type: "string", short: "p", default: "7878" },
    help: { type: "boolean", short: "h" },
  },
});

const USAGE = `pr-view [serve] [-p 7878] [-c config.json]

Serves the board at http://localhost:<port>. GitHub is polled in the background,
so page loads are instant and open tabs update live.

Token: $GITHUB_TOKEN, $GH_TOKEN, or \`gh auth token\`.`;

async function loadConfig(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Bad config ${path}: ${err.message}`);
  }
}

async function serve() {
  const token = resolveToken();
  const config = await loadConfig(values.config);
  const clients = new Set();
  const tracker = createTracker();
  const events = createEventLog();
  const boot = randomUUID().slice(0, 8);
  const notify = config.notify ?? DEFAULT_NOTIFY;
  const notifications = (after) =>
    events.since(after).filter((e) => shouldNotify(e, notify)).map((e) => ({ boot, ...e, ...describe(e) }));
  const sendNotification = (res, n) => res.write(`event: notify\ndata: ${JSON.stringify(n)}\n\n`);
  let model = null;
  let modelVersion = null;
  let trackedVersion = null;

  const currentModel = () => {
    if (store.state.data && modelVersion !== store.state.version) {
      model = buildModel(store.state.data, config);
      modelVersion = store.state.version;
    }
    return model;
  };

  const track = (snap) => {
    if (snap.refreshing || snap.error || !snap.version || snap.version === trackedVersion) return;
    trackedVersion = snap.version;
    const before = events.cursor;
    for (const e of events.push(tracker.update(currentModel()))) {
      console.log(`event ${e.id} ${e.kind} ${e.pr.key}${e.author ? ` by ${e.author}` : ""}`);
    }
    for (const n of notifications(before)) {
      for (const res of clients) sendNotification(res, n);
    }
  };

  const broadcast = (snap) => {
    const msg = `event: state\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const res of clients) res.write(msg);
  };

  const store = createStore({
    intervalMs: (config.pollSeconds ?? 60) * 1000,
    fetchData: () => fetchDashboardData({ token, extraQualifiers: config.extraQualifiers }),
    onChange: (snap) => {
      if (snap.error) console.error(`refresh failed: ${snap.error}`);
      track(snap);
      broadcast(snap);
    },
  });
  store.start();

  const api = createApi({
    store,
    events,
    boot,
    currentModel,
    fetchPr: (ref) => fetchPr({ token, ...ref }),
  });

  setInterval(() => {
    for (const res of clients) res.write(": ping\n\n");
  }, 25_000).unref();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    try {
      if (await api(req, res, url)) return;
      if (req.method === "GET" && url.pathname === "/") {
        if (!(await store.ready())) throw new Error(store.state.error ?? "no data yet");
        const html = render(currentModel(), config, {
          generatedAt: new Date(store.state.fetchedAt),
          version: store.state.version,
        });
        res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(html);
        return;
      }
      if (req.method === "GET" && url.pathname === "/events") {
        res.writeHead(200, {
          "content-type": "text/event-stream",
          "cache-control": "no-store",
          connection: "keep-alive",
        });
        res.write(`retry: 3000\nevent: state\ndata: ${JSON.stringify(store.snapshot())}\n\n`);
        res.write(`event: hello\ndata: ${JSON.stringify({ boot, cursor: events.cursor })}\n\n`);
        if (url.searchParams.has("since")) {
          const since = url.searchParams.get("boot") === boot ? Number(url.searchParams.get("since")) || 0 : 0;
          for (const n of notifications(since)) sendNotification(res, n);
        }
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      if (req.method === "POST" && url.pathname === "/refresh") {
        store.refresh();
        res.writeHead(202).end();
        return;
      }
      res.writeHead(404).end();
    } catch (err) {
      console.error(err);
      res.writeHead(502, { "content-type": "text/plain" }).end(String(err.message ?? err));
    }
  });
  server.listen(Number(values.port), "127.0.0.1", () => console.log(`http://localhost:${values.port}`));
}

const command = positionals[0] ?? "serve";
if (values.help || command !== "serve") {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}
await serve().catch((err) => {
  console.error(err.message ?? err);
  process.exit(1);
});
