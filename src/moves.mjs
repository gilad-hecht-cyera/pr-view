import { prKey } from "./events.mjs";
import { createKeyedFile } from "./keyed-file.mjs";
import { matchesRule } from "./model.mjs";
import { customRows, enabled } from "./settings.mjs";

const parseRow = (row) => (row === null || typeof row === "string" ? row : undefined);

export function createMoves({ path, warn = console.warn }) {
  const file = createKeyedFile({ path, parseValue: parseRow, warn });
  return {
    load: () => file.load(),
    movedTo: (key) => file.get(key),
    async move(key, row) {
      file.set(key, row);
      await file.save();
      return row;
    },
  };
}

function rowFor(card, rows, movedTo) {
  const moved = movedTo(prKey(card.pr));
  if (moved === null || rows.some((row) => row.name === moved)) return moved;
  return rows.find((row) => matchesRule(card.pr, row))?.name ?? null;
}

function byUpdated(a, b) {
  return b.card.pr.updatedAt.localeCompare(a.card.pr.updatedAt);
}

export function splitRows(model, movedTo, config) {
  const rows = enabled(config, "customRows") ? customRows(config) : [];
  const placed = new Map(rows.map((row) => [row.name, []]));
  const keepOnBoard = (kind) => (card) => {
    const name = rowFor(card, rows, movedTo);
    if (name) placed.get(name).push({ card, kind });
    return !name;
  };
  const mine = model.mine.filter(keepOnBoard("mine"));
  const reviewing = model.reviewing.filter(keepOnBoard("review"));
  for (const entries of placed.values()) entries.sort(byUpdated);
  return { ...model, mine, reviewing, rows: placed };
}

export function rowsByKey(model, movedTo, config) {
  const { rows } = splitRows(model, movedTo, config);
  return new Map([...rows].flatMap(([name, entries]) => entries.map(({ card }) => [prKey(card.pr), name])));
}
