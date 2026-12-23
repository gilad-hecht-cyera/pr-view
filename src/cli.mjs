import { parsePrRef } from "./api.mjs";
import { setPath } from "./settings.mjs";
import { parseDuration } from "./wait.mjs";

export const EXIT = { ok: 0, failed: 1, timeout: 2, error: 3 };
const OUTCOME_EXIT = { met: EXIT.ok, failed: EXIT.failed, timeout: EXIT.timeout };
export const WAIT_CHUNK_MS = 4 * 60_000;

export const COMMANDS = ["wait", "status", "comments", "events", "prs", "add", "defer", "undefer", "settings"];

export class CliError extends Error {}

function prRef(input) {
  const ref = parsePrRef(input);
  if (!ref) throw new CliError(`Give a PR as a URL or owner/repo#123, got: ${input ?? "nothing"}`);
  return ref;
}

function query(params) {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v != null && v !== "" && v !== false) q.set(k, String(v));
  const s = q.toString();
  return s ? `?${s}` : "";
}

async function getJson(fetchImpl, base, path, init) {
  let res;
  try {
    res = await fetchImpl(base + path, init);
  } catch (err) {
    throw new CliError(`pr-view server not reachable at ${base} (${err.cause?.code ?? err.message}). Start it with \`pr-view serve\`.`);
  }
  const body = await res.json().catch(() => ({ error: `HTTP ${res.status}` }));
  if (!res.ok) throw new CliError(body.error ?? `HTTP ${res.status}`);
  return body;
}

function postJson(fetchImpl, base, path, body) {
  return getJson(fetchImpl, base, path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
}

function deferDays(raw) {
  if (raw == null) return {};
  const days = Number(raw);
  if (!Number.isFinite(days)) throw new CliError(`Bad --days ${raw} (a number of days, e.g. 3)`);
  return { days };
}

function detailPath(ref) {
  return `/api/pr/${ref.owner}/${ref.repo}/${ref.number}`;
}

async function wait(fetchImpl, base, pr, opts, now) {
  const ref = prRef(pr);
  const total = opts.timeout ? parseDuration(opts.timeout) : 30 * 60_000;
  if (total == null) throw new CliError(`Bad --timeout ${opts.timeout} (e.g. 90s, 20m, 1h)`);
  const deadline = now() + total;
  let since = opts.since;
  for (;;) {
    const chunk = Math.max(1000, Math.min(WAIT_CHUNK_MS, deadline - now()));
    const result = await getJson(
      fetchImpl,
      base,
      `/api/wait${query({ pr: ref.key, until: opts.until, timeout: `${chunk}ms`, author: opts.author, head: opts.head, since })}`,
    );
    since = result.since;
    if (result.outcome !== "timeout" || now() >= deadline) return result;
  }
}

export function parseValue(raw) {
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function settingChanges(action, args) {
  if (!args.length) throw new CliError(`settings ${action} needs at least one ${action === "set" ? "key=value" : "key"}`);
  return args.map((arg) => {
    if (action === "unset") return [arg, undefined];
    const at = arg.indexOf("=");
    if (at <= 0) throw new CliError(`Give settings as key=value, got: ${arg}`);
    return [arg.slice(0, at), parseValue(arg.slice(at + 1))];
  });
}

async function settingsCommand(fetchImpl, base, [action, ...args]) {
  const current = await getJson(fetchImpl, base, "/api/settings");
  if (!action) return current;
  if (action !== "set" && action !== "unset") throw new CliError(`Unknown settings action ${action} (use set or unset)`);
  let next = current.settings;
  for (const [path, value] of settingChanges(action, args)) {
    try {
      next = setPath(next, path, value);
    } catch (err) {
      throw new CliError(err.message);
    }
  }
  const init = { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(next) };
  return getJson(fetchImpl, base, "/api/settings", init);
}

export async function runCommand(command, args, opts, { fetch: fetchImpl = fetch, out = console.log, now = Date.now } = {}) {
  const base = (opts.url ?? `http://localhost:${opts.port ?? 7878}`).replace(/\/$/, "");
  const print = (v) => out(JSON.stringify(v, null, 2));
  try {
    if (command === "prs") {
      const board = await getJson(fetchImpl, base, "/api/prs");
      print(opts.role ? { ...board, prs: board.prs.filter((p) => p.role === opts.role) } : board);
      return EXIT.ok;
    }
    if (command === "status") {
      const { threads, comments, reviews, ...rest } = await getJson(
        fetchImpl,
        base,
        detailPath(prRef(args[0])) + query({ checks: opts.checks }),
      );
      print(rest);
      return EXIT.ok;
    }
    if (command === "comments") {
      const d = await getJson(
        fetchImpl,
        base,
        detailPath(prRef(args[0])) + query({ threads: opts.all ? "all" : "open", since: opts.since, author: opts.author }),
      );
      print({ key: d.key, url: d.url, viewer: d.viewer, threads: d.threads, comments: d.comments, reviews: d.reviews });
      return EXIT.ok;
    }
    if (command === "events") {
      const pr = args[0] ? prRef(args[0]).key : undefined;
      print(await getJson(fetchImpl, base, `/api/events${query({ since: opts.since, boot: opts.boot, pr, kind: opts.kind })}`));
      return EXIT.ok;
    }
    if (command === "add") {
      print(await postJson(fetchImpl, base, "/api/review-request", { pr: prRef(args[0]).key }));
      return EXIT.ok;
    }
    if (command === "defer") {
      print(await postJson(fetchImpl, base, "/api/defer", { pr: prRef(args[0]).key, ...deferDays(opts.days) }));
      return EXIT.ok;
    }
    if (command === "undefer") {
      print(await postJson(fetchImpl, base, "/api/undefer", { pr: prRef(args[0]).key }));
      return EXIT.ok;
    }
    if (command === "settings") {
      print(await settingsCommand(fetchImpl, base, args));
      return EXIT.ok;
    }
    if (command === "wait") {
      if (!opts.until) throw new CliError("wait needs --until ready|approved|ci|comment|merged");
      const result = await wait(fetchImpl, base, args[0], opts, now);
      print(result);
      return OUTCOME_EXIT[result.outcome] ?? EXIT.error;
    }
    throw new CliError(`Unknown command ${command}`);
  } catch (err) {
    if (!(err instanceof CliError)) throw err;
    print({ error: err.message });
    return EXIT.error;
  }
}
