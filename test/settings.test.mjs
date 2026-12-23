import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  activeLanes,
  boardRows,
  customRows,
  enabled,
  FEATURES,
  featureList,
  moveRow,
  openSettings,
  parseSettings,
  SettingsError,
  setPath,
  unknownKeys,
  validateSettings,
} from "../src/settings.mjs";

const paths = (errors) => errors.map((e) => e.path);
const quiet = { log: () => {}, error: () => {} };
const until = async (check, ms = 2000) => {
  const end = Date.now() + ms;
  while (!check()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("enabled", () => {
  it("uses the default unless the config sets the feature", () => {
    for (const f of FEATURES) assert.equal(enabled({}, f.key), f.default, f.key);
    assert.equal(enabled({ features: { teamQueue: false } }, "teamQueue"), false);
    assert.equal(enabled({ features: { teamQueue: true } }, "teamQueue"), true);
  });

  it("throws on a feature that is not in FEATURES, so typos in code fail fast", () => {
    assert.throws(() => enabled({}, "teamQeue"), /Unknown feature teamQeue/);
  });

  it("lists every feature with its current state", () => {
    const list = featureList({ features: { jira: false } });
    assert.deepEqual(list.map((f) => f.key), FEATURES.map((f) => f.key));
    assert.equal(list.find((f) => f.key === "jira").enabled, false);
    assert.ok(list.every((f) => f.label && f.description));
  });
});

describe("activeLanes", () => {
  it("drops lanes that are turned off and keeps their order", () => {
    const lanes = [{ name: "a" }, { name: "b", enabled: false }, { name: "c", enabled: true }];
    assert.deepEqual(activeLanes({ lanes }).map((l) => l.name), ["a", "c"]);
    assert.deepEqual(activeLanes({}), []);
  });
});

describe("boardRows", () => {
  it("lists the built-in rows first when the config leaves them out, then the config's rows in order", () => {
    assert.deepEqual(boardRows({}), ["mine", "reviewing", "deferred", "team"]);
    assert.deepEqual(boardRows({ rows: [{ name: "QA" }, "mine"] }), ["reviewing", "deferred", "team", { name: "QA" }, "mine"]);
    assert.deepEqual(customRows({ rows: ["team", { name: "QA" }, { name: "Bots" }] }).map((row) => row.name), ["QA", "Bots"]);
  });

  it("moves a row before another one, or to the bottom", () => {
    const rows = ["mine", "reviewing", { name: "QA" }, "team"];
    assert.deepEqual(moveRow(rows, "QA", "mine"), [{ name: "QA" }, "mine", "reviewing", "team"]);
    assert.deepEqual(moveRow(rows, "mine", null), ["reviewing", { name: "QA" }, "team", "mine"]);
    assert.deepEqual(moveRow(rows, "team", "reviewing"), ["mine", "team", "reviewing", { name: "QA" }]);
  });
});

describe("validateSettings", () => {
  it("accepts an empty config and a full valid one", () => {
    assert.deepEqual(validateSettings({}), []);
    const full = {
      defaultLane: "Mine",
      lanes: [{ name: "auto-improve", branch: "/auto-improve/", color: "#ffcb6b", enabled: false }, { name: "rel", base: "release/" }],
      hideLabels: ["agent"],
      jiraBaseUrl: "https://acme.atlassian.net",
      extraQualifiers: "org:acme",
      pollSeconds: 30,
      pulseSeconds: 10,
      fullRefreshMinutes: 5,
      notify: { mine: ["ready"], reviewing: [], team: ["review_requested"] },
      features: { teamQueue: false, jira: true },
      agentRepos: { "acme/core": "~/core" },
    };
    assert.deepEqual(validateSettings(full), []);
  });

  it("checks pulseSeconds: 0 turns pulses off, otherwise at least 5 whole seconds", () => {
    for (const ok of [0, 5, 120]) assert.deepEqual(validateSettings({ pulseSeconds: ok }), [], String(ok));
    for (const bad of [-1, 1, 4, 7.5, "15"]) {
      assert.deepEqual(paths(validateSettings({ pulseSeconds: bad })), ["pulseSeconds"], String(bad));
    }
  });

  it("checks deferDays", () => {
    assert.deepEqual(validateSettings({ deferDays: 0.5 }), []);
    for (const bad of [0, -1, 91, "3", false]) {
      assert.deepEqual(validateSettings({ deferDays: bad }).map((e) => e.path), ["deferDays"], String(bad));
    }
  });

  it("checks the Send to agent settings", () => {
    const errors = validateSettings({ agentRepos: { "a/b": 1 }, agents: { gemini: {}, codex: { model: 5 } }, agentTerminal: 3 });
    assert.deepEqual(errors.map((e) => e.path), ["agentTerminal", "agentRepos", "agents.gemini", "agents.codex"]);
  });

  it("names the path of every bad value", () => {
    const errors = validateSettings({
      defaultLane: 3,
      lanes: [{ name: "" }, { name: "x", color: "red", enabled: "no", regex: ".*" }, { name: "x" }],
      hideLabels: "agent",
      jiraBaseUrl: "acme.atlassian.net",
      pollSeconds: 5,
      fullRefreshMinutes: 0,
      notify: { mine: ["readyy"], boss: [], team: "ready" },
      features: { teamQueue: "off", darkMode: true },
    });
    assert.deepEqual(paths(errors).sort(), [
      "defaultLane",
      "features.darkMode",
      "features.teamQueue",
      "fullRefreshMinutes",
      "hideLabels",
      "jiraBaseUrl",
      "lanes[0].name",
      "lanes[1].color",
      "lanes[1].enabled",
      "lanes[1].regex",
      "lanes[2].name",
      "notify.boss",
      "notify.mine",
      "notify.team",
      "pollSeconds",
    ]);
    assert.match(errors.find((e) => e.path === "lanes[2].name").message, /used twice/);
    assert.match(errors.find((e) => e.path === "features.darkMode").message, /teamQueue/);
  });

  it("checks rows", () => {
    assert.deepEqual(validateSettings({ rows: ["team", { name: "QA", label: "needs-qa", author: "bot", repo: "a/b", branch: "x", base: "y" }] }), []);
    const errors = validateSettings({
      rows: ["mine", "mine", "boss", { name: "QA" }, { name: "QA" }, { name: "team" }, { label: "x" }, 3, { name: "X", color: "#fff", author: 5 }],
    });
    assert.deepEqual(paths(errors), ["rows[1]", "rows[2]", "rows[4].name", "rows[5].name", "rows[6].name", "rows[7]", "rows[8].author", "rows[8].color"]);
    assert.match(errors[0].message, /listed twice/);
    assert.match(errors[3].message, /built-in row/);
    assert.deepEqual(paths(validateSettings({ rows: "mine" })), ["rows"]);
  });

  it("refuses a config that is not an object", () => {
    for (const bad of [null, [], "x", 3]) assert.equal(validateSettings(bad).length, 1);
  });

  it("allows an empty Jira URL and float poll seconds only when whole", () => {
    assert.deepEqual(validateSettings({ jiraBaseUrl: "" }), []);
    assert.deepEqual(paths(validateSettings({ pollSeconds: 10.5 })), ["pollSeconds"]);
  });
});

describe("parseSettings", () => {
  it("reports bad JSON and invalid values as a SettingsError", () => {
    assert.throws(() => parseSettings("{nope", "c.json"), (err) => err instanceof SettingsError && /c\.json is not valid JSON/.test(err.message));
    assert.throws(() => parseSettings('{"pollSeconds": 1}'), (err) => err.status === 400 && err.errors[0].path === "pollSeconds");
    assert.deepEqual(parseSettings('{"pollSeconds": 20}'), { pollSeconds: 20 });
  });
});

describe("setPath", () => {
  it("sets nested keys and list items without touching the input", () => {
    const input = { lanes: [{ name: "a" }, { name: "b" }] };
    const next = setPath(setPath(input, "features.jira", false), "lanes[1].enabled", false);
    assert.deepEqual(next, { lanes: [{ name: "a" }, { name: "b", enabled: false }], features: { jira: false } });
    assert.deepEqual(input, { lanes: [{ name: "a" }, { name: "b" }] });
    assert.deepEqual(setPath({}, "lanes.0.name", "x"), { lanes: [{ name: "x" }] });
  });

  it("removes keys and list items when the value is undefined", () => {
    assert.deepEqual(setPath({ features: { jira: false, addPr: true } }, "features.jira", undefined), { features: { addPr: true } });
    assert.deepEqual(setPath({ lanes: [{ name: "a" }, { name: "b" }] }, "lanes[0]", undefined), { lanes: [{ name: "b" }] });
  });

  it("refuses empty segments and prototype keys", () => {
    for (const bad of ["", "a..b", "__proto__.x", "a.constructor", "features.prototype"]) {
      assert.throws(() => setPath({}, bad, 1), /Bad setting path/, bad);
    }
  });
});

describe("unknownKeys", () => {
  it("lists top-level keys that no setting uses", () => {
    assert.deepEqual(unknownKeys({ pollSeconds: 60, features: {}, "lanes[0]": "x", retiredSetting: {} }), ["lanes[0]", "retiredSetting"]);
    assert.deepEqual(unknownKeys({ agentRepos: {}, agents: {}, agentTerminal: "iTerm", deferDays: 5 }), []);
  });
});

describe("openSettings", () => {
  let dir;
  before(async () => {
    dir = await mkdtemp(join(tmpdir(), "pr-view-settings-"));
  });
  after(() => rm(dir, { recursive: true, force: true }));

  it("starts empty without a file and creates it on save", async () => {
    const path = join(dir, "new.json");
    const settings = await openSettings(path, { log: quiet });
    assert.deepEqual(settings.current, {});
    await settings.save({ features: { jira: false } });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { features: { jira: false } });
    assert.equal((await stat(path)).mode & 0o777, 0o600);
  });

  it("refuses to open a broken file", async () => {
    const path = join(dir, "broken.json");
    await writeFile(path, '{"pollSeconds": "fast"}');
    await assert.rejects(openSettings(path, { log: quiet }), /pollSeconds: must be a whole number/);
  });

  it("saves valid settings atomically, keeps unknown keys and tells listeners", async () => {
    const path = join(dir, "save.json");
    await writeFile(path, JSON.stringify({ pollSeconds: 60, agentRepos: { "a/b": "~/b" } }));
    const settings = await openSettings(path, { log: quiet });
    const seen = [];
    settings.onChange((next, prev) => seen.push([prev.pollSeconds, next.pollSeconds]));
    const revision = settings.revision;
    await settings.save({ ...settings.current, pollSeconds: 30 });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { pollSeconds: 30, agentRepos: { "a/b": "~/b" } });
    assert.deepEqual(seen, [[60, 30]]);
    assert.equal(settings.revision, revision + 1);
    assert.deepEqual((await readdir(dir)).filter((f) => f.endsWith(".tmp")), []);
  });

  it("leaves the file alone when the new settings are invalid", async () => {
    const path = join(dir, "invalid.json");
    await writeFile(path, '{"pollSeconds": 60}');
    const settings = await openSettings(path, { log: quiet });
    await assert.rejects(settings.save({ pollSeconds: 1, features: { nope: true } }), (err) => {
      assert.deepEqual(paths(err.errors), ["pollSeconds", "features.nope"]);
      return true;
    });
    assert.equal(await readFile(path, "utf8"), '{"pollSeconds": 60}');
    assert.deepEqual(settings.current, { pollSeconds: 60 });
  });

  it("picks up edits to the file, ignores broken ones and its own writes", async () => {
    const path = join(dir, "watched.json");
    await writeFile(path, '{"pollSeconds": 60}');
    const errors = [];
    const settings = await openSettings(path, { log: { log: () => {}, error: (m) => errors.push(m) }, debounceMs: 10 });
    const seen = [];
    settings.onChange((next) => seen.push(next.pollSeconds));
    settings.watch();
    try {
      await settings.save({ pollSeconds: 30 });
      await new Promise((r) => setTimeout(r, 100));
      assert.deepEqual(seen, [30]);

      await writeFile(path, '{"pollSeconds": 45}');
      await until(() => seen.length === 2);
      assert.deepEqual(settings.current, { pollSeconds: 45 });

      await writeFile(path, "{broken");
      await until(() => errors.length === 1);
      assert.match(errors[0], /ignoring the change/);
      assert.deepEqual(settings.current, { pollSeconds: 45 });

      await rm(path);
      await until(() => seen.length === 3);
      assert.deepEqual(settings.current, {});
    } finally {
      settings.close();
    }
  });
});
