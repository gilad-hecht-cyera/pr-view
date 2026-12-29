import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";
import { buildModel } from "../src/model.mjs";
import { createMoves, rowsByKey, splitRows } from "../src/moves.mjs";
import { ME, pr, user, viewer } from "./fixtures.mjs";

describe("createMoves", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pr-view-moves-"));
  after(() => rm(dir, { recursive: true, force: true }));

  it("remembers where each PR was dragged, including back home, across restarts", async () => {
    const path = join(dir, "moved.json");
    const moves = createMoves({ path });
    await moves.load();
    assert.equal(await moves.move("Acme/Core#1", "QA"), "QA");
    await moves.move("acme/core#2", null);
    const reopened = createMoves({ path });
    await reopened.load();
    assert.equal(reopened.movedTo("acme/core#1"), "QA");
    assert.equal(reopened.movedTo("acme/core#2"), null);
    assert.equal(reopened.movedTo("acme/core#3"), undefined);
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { "acme/core#1": "QA", "acme/core#2": null });
  });

  it("skips entries that are not row names", async () => {
    const path = join(dir, "odd.json");
    await writeFile(path, JSON.stringify({ "o/r#1": 3, "o/r#2": "QA" }));
    const moves = createMoves({ path });
    await moves.load();
    assert.equal(moves.movedTo("o/r#1"), undefined);
    assert.equal(moves.movedTo("o/r#2"), "QA");
  });
});

describe("splitRows", () => {
  const label = (name) => ({ nodes: [{ name, color: "ffffff" }] });
  const qa = pr({ author: user(ME), labels: label("needs-qa"), updatedAt: "2026-12-01T00:00:00Z" });
  const both = pr({ author: user(ME), labels: label("needs-qa"), headRefName: "me/exp/x", updatedAt: "2026-12-05T00:00:00Z" });
  const plain = pr({ author: user(ME) });
  const bot = pr({ author: user("Dependabot"), reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] }, updatedAt: "2026-12-03T00:00:00Z" });
  const other = pr({ repository: { nameWithOwner: "acme/web", name: "web" }, reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const model = buildModel({ viewer, results: { mine: [qa, both, plain], requested: [bot, other] } });
  const rows = [{ name: "QA", label: "needs-qa" }, { name: "Exp", branch: "/exp/" }, { name: "Bots", author: "dependabot" }, { name: "Web", repo: "acme/web" }];
  const config = { rows };
  const numbers = (cards) => cards.map((c) => c.pr.number);
  const placed = (split, name) => split.rows.get(name).map((entry) => [entry.card.pr.number, entry.kind]);
  const never = () => undefined;

  it("moves each PR to the first row whose filter it matches, newest first, and keeps the rest home", () => {
    const split = splitRows(model, never, config);
    assert.deepEqual(placed(split, "QA"), [[both.number, "mine"], [qa.number, "mine"]]);
    assert.deepEqual(placed(split, "Exp"), []);
    assert.deepEqual(placed(split, "Bots"), [[bot.number, "review"]]);
    assert.deepEqual(placed(split, "Web"), [[other.number, "review"]]);
    assert.deepEqual(numbers(split.mine), [plain.number]);
    assert.deepEqual(split.reviewing, []);
    assert.equal(model.mine.length, 3);
  });

  it("puts a dragged PR where it was dragged, over the filters", () => {
    const moved = { [`o/r#${plain.number}`]: "Exp", [`o/r#${qa.number}`]: null, [`o/r#${both.number}`]: "Gone" };
    const split = splitRows(model, (key) => moved[key], config);
    assert.deepEqual(placed(split, "Exp"), [[plain.number, "mine"]]);
    assert.deepEqual(placed(split, "QA"), [[both.number, "mine"]]);
    assert.deepEqual(numbers(split.mine), [qa.number]);
  });

  it("moves nothing when Custom rows is off", () => {
    const split = splitRows(model, () => "QA", { rows, features: { customRows: false } });
    assert.equal(split.rows.size, 0);
    assert.equal(split.mine.length, 3);
    assert.equal(split.reviewing.length, 2);
  });

  it("maps each placed PR to its row", () => {
    const byKey = rowsByKey(model, never, config);
    assert.equal(byKey.get(`o/r#${qa.number}`), "QA");
    assert.equal(byKey.get(`acme/web#${other.number}`), "Web");
    assert.equal(byKey.has(`o/r#${plain.number}`), false);
  });
});
