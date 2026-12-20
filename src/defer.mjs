import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { prKey } from "./events.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const PRESET_DAYS = [1, 3, 7, 14];
export const DEFAULT_DEFER_DAYS = 3;
export const MAX_DEFER_DAYS = 90;

export function isDeferDays(days) {
  return typeof days === "number" && days > 0 && days <= MAX_DEFER_DAYS;
}

export function deferDays(config) {
  const days = config.deferDays ?? DEFAULT_DEFER_DAYS;
  if (!isDeferDays(days)) throw new Error(`Bad config: deferDays must be a number above 0 and at most ${MAX_DEFER_DAYS}`);
  return days;
}

export function deferPresets(defaultDays) {
  return [...new Set([...PRESET_DAYS, defaultDays])].sort((a, b) => a - b);
}

function parseEntries(text) {
  return Object.entries(JSON.parse(text))
    .filter(([, until]) => typeof until === "string" && !Number.isNaN(Date.parse(until)))
    .map(([key, until]) => [key.toLowerCase(), new Date(until).toISOString()]);
}

async function writeAtomically(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}

export function createDeferrals({ path, now = Date.now, warn = console.warn }) {
  let entries = new Map();
  let saving = Promise.resolve();

  const isActive = (until) => Date.parse(until) > now();
  const prune = () => {
    for (const [key, until] of entries) if (!isActive(until)) entries.delete(key);
  };

  function save() {
    prune();
    const text = `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`;
    saving = saving.catch(() => {}).then(() => writeAtomically(path, text));
    return saving;
  }

  return {
    async load() {
      try {
        entries = new Map(parseEntries(await readFile(path, "utf8")));
      } catch (err) {
        if (err.code !== "ENOENT") warn(`Ignoring ${path}: ${err.message}`);
        entries = new Map();
      }
      prune();
    },
    until(key) {
      const until = entries.get(key.toLowerCase());
      return until && isActive(until) ? until : null;
    },
    async defer(key, days) {
      const until = new Date(now() + days * DAY_MS).toISOString();
      entries.set(key.toLowerCase(), until);
      await save();
      return until;
    },
    async undefer(key) {
      prune();
      const wasDeferred = entries.delete(key.toLowerCase());
      await save();
      return wasDeferred;
    },
  };
}

export function splitDeferred(model, untilOf) {
  const deferred = [];
  const keepActive = (kind) => (card) => {
    const until = untilOf(prKey(card.pr));
    if (until) deferred.push({ card, kind, until });
    return !until;
  };
  const mine = model.mine.filter(keepActive("mine"));
  const reviewing = model.reviewing.filter(keepActive("review"));
  deferred.sort((a, b) => a.until.localeCompare(b.until));
  return { ...model, mine, reviewing, deferred };
}
