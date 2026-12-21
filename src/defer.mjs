import { prKey } from "./events.mjs";
import { createKeyedFile } from "./keyed-file.mjs";

const DAY_MS = 24 * 60 * 60 * 1000;
const PRESET_DAYS = [1, 3, 7, 14];
export const DEFAULT_DEFER_DAYS = 3;
export const MAX_DEFER_DAYS = 90;

export function isDeferDays(days) {
  return typeof days === "number" && days > 0 && days <= MAX_DEFER_DAYS;
}

export function deferPresets(defaultDays) {
  return [...new Set([...PRESET_DAYS, defaultDays])].sort((a, b) => a - b);
}

function parseUntil(until) {
  return typeof until === "string" && !Number.isNaN(Date.parse(until)) ? new Date(until).toISOString() : undefined;
}

export function createDeferrals({ path, now = Date.now, warn = console.warn }) {
  const file = createKeyedFile({ path, parseValue: parseUntil, warn });
  const isActive = (until) => Date.parse(until) > now();

  function save() {
    file.keepOnly(isActive);
    return file.save();
  }

  return {
    async load() {
      await file.load();
      file.keepOnly(isActive);
    },
    until(key) {
      const until = file.get(key);
      return until && isActive(until) ? until : null;
    },
    async defer(key, days) {
      const until = new Date(now() + days * DAY_MS).toISOString();
      file.set(key, until);
      await save();
      return until;
    },
    async undefer(key) {
      file.keepOnly(isActive);
      const wasDeferred = file.delete(key);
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
