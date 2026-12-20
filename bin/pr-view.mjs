#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { buildAgentPrompt, collectFailures, launchAgentSession, repoDir } from "../src/agent.mjs";
import { createApi, refusalReason } from "../src/api.mjs";
import { COMMANDS, runCommand } from "../src/cli.mjs";
import { createDeferrals, deferDays, splitDeferred } from "../src/defer.mjs";
import { createEventLog, createTracker, DEFAULT_NOTIFY, describe, shouldNotify } from "../src/events.mjs";
import { createDashboardFetcher, fetchJobLog, fetchPr, requestReview, resolveToken } from "../src/github.mjs";
import { buildModel } from "../src/model.mjs";
import { CONTENT_SECURITY_POLICY, render } from "../src/render.mjs";
import { createStore } from "../src/store.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    config: { type: "string", short: "c", default: resolve(ROOT, "config.json") },
    port: { type: "string", short: "p", default: process.env.PR_VIEW_PORT ?? "7878" },
    url: { type: "string", default: process.env.PR_VIEW_URL },
    until: { type: "string", short: "u" },
    timeout: { type: "string", short: "t" },
    author: { type: "string", short: "a" },
    since: { type: "string", short: "s" },
    head: { type: "string" },
    checks: { type: "string" },
    all: { type: "boolean" },
    kind: { type: "string", short: "k" },
    boot: { type: "string" },
    role: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

const USAGE = `pr-view [serve] [-p 7878] [-c config.json]
pr-view wait <pr> --until ready|approved|ci|comment|merged [--timeout 30m] [--author baz] [--since <iso>] [--head <sha>]
pr-view status <pr> [--checks all]
pr-view comments <pr> [--since <iso>] [--author baz] [--all]
pr-view events [<pr>] [--since <cursor> --boot <id>] [--kind ready,ci_failed]
pr-view prs [--role mine|reviewing|team]
pr-view add <pr>                     request your own review so the PR shows up on the board

serve: serves the board at http://localhost:<port>. GitHub is polled in the background,
so page loads are instant and open tabs update live.

The other commands talk to a running server ($PR_VIEW_URL or -p) and print JSON.
<pr> is a URL or owner/repo#123.
wait exits 0 when the condition is met, 1 when it can no longer be met
(CI failed, changes requested, conflicts, closed), 2 on timeout, 3 on errors.

Token: $GITHUB_TOKEN, $GH_TOKEN, the pr-view Keychain item, or \`gh auth token\`.`;

async function loadConfig(path) {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (err) {
    if (err.code === "ENOENT") return {};
    throw new Error(`Bad config ${path}: ${err.message}`);
  }
}

function agentDeps(token, config) {
  return {
    agentPrompt: async (detail) => {
      const [owner, repo] = detail.repo.split("/");
      const failures = await collectFailures(detail, (jobId) => fetchJobLog({ token, owner, repo, jobId }));
      return buildAgentPrompt(detail, failures);
    },
    launchAgent: ({ ref, agent, prompt }) =>
      launchAgentSession({
        agent,
        prompt,
        cwd: repoDir(config.agentRepos, `${ref.owner}/${ref.repo}`),
        model: config.agents?.[agent]?.model,
        sessionName: `PR ${ref.repo}#${ref.number}`,
        terminal: config.agentTerminal,
      }),
  };
}

async function serve() {
  const token = resolveToken();
  const config = await loadConfig(values.config);
  const defaultDeferDays = deferDays(config);
  const deferrals = createDeferrals({ path: resolve(dirname(values.config), "deferred.json") });
  await deferrals.load();
  const clients = new Set();
  const tracker = createTracker();
  const events = createEventLog();
  const boot = randomUUID().slice(0, 8);
  const notify = config.notify ?? DEFAULT_NOTIFY;
  const notifications = (after) =>
    events
      .since(after)
      .filter((e) => shouldNotify(e, notify, deferrals.until))
      .map((e) => ({ boot, ...e, ...describe(e) }));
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

  const pollWaiters = new Set();
  const nextPoll = () => new Promise((resolve) => pollWaiters.add(resolve));
  const wakeWaiters = (snap) => {
    if (snap.refreshing) return;
    for (const resolve of pollWaiters) resolve();
    pollWaiters.clear();
  };

  const broadcast = (snap) => {
    const msg = `event: state\ndata: ${JSON.stringify(snap)}\n\n`;
    for (const res of clients) res.write(msg);
  };

  const fetchDashboard = createDashboardFetcher({
    token,
    extraQualifiers: config.extraQualifiers,
    fullEveryMs: (config.fullRefreshMinutes ?? 10) * 60_000,
  });

  const store = createStore({
    intervalMs: (config.pollSeconds ?? 60) * 1000,
    fetchData: async (opts) => {
      const data = await fetchDashboard(opts);
      const { rateLimit, fetched, full } = fetchDashboard.stats;
      if (full || fetched) console.log(`fetched details for ${fetched} PRs${full ? " (full)" : ""}, ${rateLimit?.remaining ?? "?"} points left`);
      if (rateLimit && rateLimit.remaining < 500) console.warn(`GitHub rate limit low: ${rateLimit.remaining} left until ${rateLimit.resetAt}`);
      return data;
    },
    onChange: (snap) => {
      if (snap.error) console.error(`refresh failed: ${snap.error}`);
      track(snap);
      broadcast(snap);
      wakeWaiters(snap);
    },
  });
  store.start();

  const api = createApi({
    store,
    events,
    boot,
    currentModel,
    fetchPr: (ref) => fetchPr({ token, ...ref }),
    requestReview: (ref) => requestReview({ token, ...ref }),
    ...agentDeps(token, config),
    deferrals,
    deferDays: defaultDeferDays,
    refreshSoon: () => {
      store.refresh();
      for (const ms of [15_000, 45_000]) setTimeout(() => store.refresh(), ms).unref();
    },
    nextPoll,
  });

  setInterval(() => {
    for (const res of clients) res.write(": ping\n\n");
  }, 25_000).unref();

  const server = createServer(async (req, res) => {
    const refused = refusalReason(req);
    if (refused) {
      res.writeHead(403, { "content-type": "text/plain" }).end(`${refused}\n`);
      return;
    }
    const url = new URL(req.url, "http://localhost");
    try {
      if (await api(req, res, url)) return;
      if (req.method === "GET" && url.pathname === "/") {
        if (!(await store.ready())) throw new Error(store.state.error ?? "no data yet");
        const html = render(splitDeferred(currentModel(), deferrals.until), config, {
          generatedAt: new Date(store.state.fetchedAt),
          version: store.state.version,
        });
        res
          .writeHead(200, {
            "content-type": "text/html; charset=utf-8",
            "cache-control": "no-store",
            "content-security-policy": CONTENT_SECURITY_POLICY,
          })
          .end(html);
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
        store.refresh({ full: true });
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
if (values.help || (command !== "serve" && !COMMANDS.includes(command))) {
  console.log(USAGE);
  process.exit(values.help ? 0 : 1);
}
if (command === "serve") {
  await serve().catch((err) => {
    console.error(err.message ?? err);
    process.exit(1);
  });
} else {
  process.exitCode = await runCommand(command, positionals.slice(1), values);
}
