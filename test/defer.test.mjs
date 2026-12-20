import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { createDeferrals, deferDays, deferPresets, splitDeferred } from "../src/defer.mjs";
import { buildModel } from "../src/model.mjs";
import { ME, pr, user, viewer } from "./fixtures.mjs";

const DAY = 24 * 60 * 60 * 1000;
const START = Date.parse("2026-12-20T12:00:00Z");

describe("createDeferrals", async () => {
  const dir = await mkdtemp(join(tmpdir(), "pr-view-defer-"));
  after(() => rm(dir, { recursive: true, force: true }));
  let fileCount = 0;
  const setup = () => {
    const clock = { now: START };
    const path = join(dir, `nested-${++fileCount}`, "deferred.json");
    const open = (warnings = []) => createDeferrals({ path, now: () => clock.now, warn: (text) => warnings.push(text) });
    return { clock, path, open };
  };

  it("defers a PR until now plus the days, whatever the key's case", async () => {
    const { open } = setup();
    const deferrals = open();
    await deferrals.load();
    assert.equal(await deferrals.defer("Acme/Core#7", 3), "2026-12-23T12:00:00.000Z");
    assert.equal(deferrals.until("acme/core#7"), "2026-12-23T12:00:00.000Z");
    assert.equal(deferrals.until("acme/core#8"), null);
  });

  it("keeps deferrals in the file across restarts, without leaving a temporary file", async () => {
    const { path, open } = setup();
    const first = open();
    await first.load();
    await first.defer("o/r#1", 1);
    await first.defer("o/r#2", 0.5);
    const second = open();
    await second.load();
    assert.equal(second.until("o/r#1"), "2026-12-21T12:00:00.000Z");
    assert.equal(second.until("o/r#2"), "2026-12-21T00:00:00.000Z");
    assert.deepEqual(await readdir(join(path, "..")), ["deferred.json"]);
  });

  it("brings a PR back when its time is up and drops it from the file", async () => {
    const { clock, path, open } = setup();
    const deferrals = open();
    await deferrals.load();
    await deferrals.defer("o/r#1", 1);
    await deferrals.defer("o/r#2", 3);
    clock.now = START + DAY;
    assert.equal(deferrals.until("o/r#1"), null);
    await deferrals.defer("o/r#3", 1);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path, "utf8"))), ["o/r#2", "o/r#3"]);
  });

  it("brings a PR back early and says whether it was deferred", async () => {
    const { open } = setup();
    const deferrals = open();
    await deferrals.load();
    await deferrals.defer("o/r#1", 3);
    assert.equal(await deferrals.undefer("O/R#1"), true);
    assert.equal(deferrals.until("o/r#1"), null);
    assert.equal(await deferrals.undefer("o/r#1"), false);
  });

  it("starts empty when the file is missing, and warns when it is broken", async () => {
    const { path, open } = setup();
    const quiet = [];
    const missing = open(quiet);
    await missing.load();
    assert.deepEqual(quiet, []);

    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, "{ not json");
    const warnings = [];
    const broken = open(warnings);
    await broken.load();
    assert.equal(broken.until("o/r#1"), null);
    assert.match(warnings[0], /Ignoring .*deferred\.json/);
    await broken.defer("o/r#1", 1);
    assert.deepEqual(Object.keys(JSON.parse(await readFile(path, "utf8"))), ["o/r#1"]);
  });

  it("skips entries that are not dates", async () => {
    const { path, open } = setup();
    const deferrals = open();
    await deferrals.load();
    await deferrals.defer("o/r#1", 1);
    await writeFile(path, JSON.stringify({ "o/r#1": "2026-12-25T00:00:00Z", "o/r#2": 5, "o/r#3": "soon" }));
    await deferrals.load();
    assert.equal(deferrals.until("o/r#1"), "2026-12-25T00:00:00.000Z");
    assert.equal(deferrals.until("o/r#2"), null);
    assert.equal(deferrals.until("o/r#3"), null);
  });
});

describe("deferDays", () => {
  it("defaults to 3 days and accepts a configured number of days", () => {
    assert.equal(deferDays({}), 3);
    assert.equal(deferDays({ deferDays: 7 }), 7);
    assert.equal(deferDays({ deferDays: 0.5 }), 0.5);
  });

  it("rejects days that are not a number above 0 and at most 90", () => {
    for (const bad of [0, -1, 91, "3", false]) assert.throws(() => deferDays({ deferDays: bad }), /deferDays/, String(bad));
  });
});

describe("deferPresets", () => {
  it("offers 1 day to 2 weeks plus the configured default, in order", () => {
    assert.deepEqual(deferPresets(3), [1, 3, 7, 14]);
    assert.deepEqual(deferPresets(5), [1, 3, 5, 7, 14]);
    assert.deepEqual(deferPresets(30), [1, 3, 7, 14, 30]);
  });
});

describe("splitDeferred", () => {
  const mine = [pr({ author: user(ME) }), pr({ author: user(ME) })];
  const reviewing = [pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } })];
  const team = [pr()];
  const model = buildModel({ viewer, results: { mine, requested: reviewing, team } });
  const until = {
    [`o/r#${mine[1].number}`]: "2026-12-23T00:00:00.000Z",
    [`o/r#${reviewing[0].number}`]: "2026-12-21T00:00:00.000Z",
    [`o/r#${team[0].number}`]: "2026-12-22T00:00:00.000Z",
  };
  const split = splitDeferred(model, (key) => until[key] ?? null);

  it("moves deferred cards out of Mine and Reviewing, soonest return first", () => {
    assert.deepEqual(split.mine.map((c) => c.pr.number), [mine[0].number]);
    assert.deepEqual(split.reviewing, []);
    assert.deepEqual(
      split.deferred.map((d) => [d.card.pr.number, d.kind, d.until]),
      [
        [reviewing[0].number, "review", "2026-12-21T00:00:00.000Z"],
        [mine[1].number, "mine", "2026-12-23T00:00:00.000Z"],
      ],
    );
  });

  it("leaves the team queue and the original model alone", () => {
    assert.equal(split.team.length, 1);
    assert.equal(model.mine.length, 2);
    assert.equal(model.reviewing.length, 1);
  });
});
