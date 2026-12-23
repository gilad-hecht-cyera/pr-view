import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { createKeyedFile } from "../src/keyed-file.mjs";

describe("createKeyedFile", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pr-view-keyed-"));
  after(() => rm(dir, { recursive: true, force: true }));
  const parseValue = (value) => (typeof value === "string" ? value.toUpperCase() : undefined);

  it("keeps values by key whatever its case, in a file that survives a reload", async () => {
    const path = join(dir, "a", "values.json");
    const first = createKeyedFile({ path, parseValue });
    await first.load();
    first.set("Acme/Core#1", "X");
    await first.save();
    const second = createKeyedFile({ path, parseValue });
    await second.load();
    assert.equal(second.get("acme/core#1"), "X");
    assert.equal(second.get("acme/core#2"), undefined);
    assert.deepEqual(await readdir(join(dir, "a")), ["values.json"]);
  });

  it("parses each value on load and drops the ones it refuses", async () => {
    const path = join(dir, "parsed.json");
    await writeFile(path, JSON.stringify({ "O/R#1": "x", "o/r#2": 5 }));
    const file = createKeyedFile({ path, parseValue });
    await file.load();
    assert.equal(file.get("o/r#1"), "X");
    assert.equal(file.get("o/r#2"), undefined);
  });

  it("drops entries on keepOnly and delete, and saves what is left", async () => {
    const path = join(dir, "kept.json");
    const file = createKeyedFile({ path, parseValue });
    await file.load();
    for (const [key, value] of [["o/r#1", "keep"], ["o/r#2", "drop"], ["o/r#3", "keep"]]) file.set(key, value);
    file.keepOnly((value) => value === "keep");
    assert.equal(file.delete("O/R#3"), true);
    await file.save();
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "o/r#1": "keep" });
  });
});
