import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

async function writeAtomically(path, text) {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, text);
  await rename(`${path}.tmp`, path);
}

function parseEntries(text, parseValue) {
  return Object.entries(JSON.parse(text))
    .map(([key, value]) => [key.toLowerCase(), parseValue(value)])
    .filter(([, value]) => value !== undefined);
}

export function createKeyedFile({ path, parseValue, warn = console.warn }) {
  let entries = new Map();
  let saving = Promise.resolve();

  return {
    async load() {
      try {
        entries = new Map(parseEntries(await readFile(path, "utf8"), parseValue));
      } catch (err) {
        if (err.code !== "ENOENT") warn(`Ignoring ${path}: ${err.message}`);
        entries = new Map();
      }
    },
    get: (key) => entries.get(key.toLowerCase()),
    set: (key, value) => entries.set(key.toLowerCase(), value),
    delete: (key) => entries.delete(key.toLowerCase()),
    keepOnly(isKept) {
      for (const [key, value] of entries) if (!isKept(value)) entries.delete(key);
    },
    save() {
      const text = `${JSON.stringify(Object.fromEntries(entries), null, 2)}\n`;
      saving = saving.catch(() => {}).then(() => writeAtomically(path, text));
      return saving;
    },
  };
}
