import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import { GROUPS } from "../assets/keys.js";
import { splitDeferred } from "../src/defer.mjs";
import { buildModel } from "../src/model.mjs";
import { splitRows } from "../src/moves.mjs";
import { CONTENT_SECURITY_POLICY, favicon, render } from "../src/render.mjs";
import { FEATURES } from "../src/settings.mjs";
import { renderSettings } from "../src/settings-page.mjs";
import { ME, pr, rollup, user, viewer } from "./fixtures.mjs";

const scripts = (html) => [...html.matchAll(/<script\b[^>]*>/g)].map((m) => m[0]);
const styles = (html) => [...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);

describe("CONTENT_SECURITY_POLICY", () => {
  const html = render(buildModel({ viewer, results: { mine: [pr({ author: user(ME) })] } }));

  it("loads its script and styles from the server's own files, with nothing inline", () => {
    assert.deepEqual(scripts(html), ['<script type="module" src="/assets/board.js">']);
    assert.deepEqual(styles(html), ["/assets/board.css"]);
    assert.doesNotMatch(html, /<style\b/);
  });

  it("allows only the server's own scripts, blocks everything else by default and forbids framing", () => {
    const directives = CONTENT_SECURITY_POLICY.split("; ");
    assert.ok(directives.includes("script-src 'self'"));
    assert.ok(directives.includes("default-src 'none'"));
    assert.ok(directives.includes("frame-ancestors 'none'"));
    assert.ok(directives.includes("connect-src 'self'"));
  });

  it("allows images from the server itself, for the shared favicon", () => {
    const img = CONTENT_SECURITY_POLICY.split("; ").find((d) => d.startsWith("img-src "));
    assert.ok(img.split(" ").includes("'self'"));
  });
});

describe("favicon asset", () => {
  it("is the board's favicon without a badge", () => {
    const file = readFileSync(new URL("../assets/favicon.svg", import.meta.url), "utf8").trim();
    assert.equal(file, favicon(0));
  });
});

describe("render with features", () => {
  const mine = pr({ title: "[ABC-9] Fix", author: user(ME) });
  const board = (config) => render(buildModel({ viewer, results: { mine: [mine], team: [pr()] } }, config), config);

  it("shows every feature and a settings link by default", () => {
    const html = board({});
    assert.match(html, /id="add-pr"/);
    assert.match(html, /id="notify"/);
    assert.match(html, /class="copy jira" data-copy="ABC-9"/);
    assert.match(html, /details class="group team"/);
    assert.match(html, /href="\/settings"/);
  });

  it("adds the keyboard help and hint, listing only the keys of features that are on", () => {
    const html = board({});
    assert.match(html, /<dialog id="keys-dialog"/);
    assert.match(html, /id="keys-hint"/);
    assert.match(html, /<kbd>\?<\/kbd> keyboard/);
    for (const key of ["Y", "s", "d", "u", "D", "a", "t"]) assert.match(html, new RegExp(`<dt><kbd>${key}</kbd></dt>`), key);
    const fewer = board({ features: { jira: false, sendToAgent: false, defer: false, addPr: false, teamQueue: false } });
    for (const key of ["Y", "s", "d", "u", "D", "a", "t"]) assert.doesNotMatch(fewer, new RegExp(`<dt><kbd>${key}</kbd></dt>`), key);
    assert.match(fewer, /<dt><kbd>j<\/kbd> <kbd>↓<\/kbd><\/dt>/);
  });

  it("leaves out the keyboard help and hint when the keyboard is off", () => {
    const html = board({ features: { keyboard: false } });
    assert.doesNotMatch(html, /keys-dialog|keys-hint|<kbd>\?<\/kbd>/);
    assert.match(html, /<kbd>r<\/kbd> refresh/);
  });

  it("shows each card's branch as a copy button, escaped", () => {
    const branchy = pr({ author: user(ME), headRefName: `me/ABC-1/"x"<y>` });
    const html = render(buildModel({ viewer, results: { mine: [branchy] } }, {}), {});
    assert.match(html, /class="copy branch" data-copy="me\/ABC-1\/&quot;x&quot;&lt;y&gt;" title="Copy branch me\/ABC-1\/&quot;x&quot;&lt;y&gt;">me\/ABC-1\/&quot;x&quot;&lt;y&gt;<\/button>/);
    assert.match(html, /<dt><kbd>b<\/kbd><\/dt><dd>Copy the branch name<\/dd>/);
  });

  it("marks team rows with their PR so the keyboard can reach them", () => {
    assert.match(board({}), /<li class="row" data-pr="o\/r#\d+">/);
  });

  it("leaves out what is turned off, with the same script", () => {
    const features = { addPr: false, notifications: false, jira: false, teamQueue: false };
    const html = board({ features });
    assert.doesNotMatch(html, /id="add-pr"|id="notify"|class="copy jira"|details class="group team"/);
    assert.match(html, /href="\/settings"/);
    assert.deepEqual(scripts(html), scripts(board({})));
  });

  it("keeps Jira keys as copy buttons until the Jira preview is turned on", () => {
    const html = board({});
    assert.doesNotMatch(html, /data-jira=|id="jira-pop"/);
    assert.match(html, /Click a PR number, Jira key or branch to copy it/);
  });

  it("makes Jira keys open the preview panel when it is on", () => {
    const html = board({ features: { jiraPreview: true } });
    assert.match(html, /class="copy jira peek" data-jira="ABC-9"/);
    assert.doesNotMatch(html, /class="copy jira" data-copy="ABC-9"/);
    assert.match(html, /<div id="jira-pop" class="jira-pop"[^>]*hidden>/);
    assert.match(html, /a Jira key to preview it \(⌥ copies\)/);
  });

  it("leaves out the preview when Jira keys are off", () => {
    const html = board({ features: { jira: false, jiraPreview: true } });
    assert.doesNotMatch(html, /data-jira=|id="jira-pop"|preview it/);
  });

  it("colours a loaded Jira key by issue type, with its icon and a flag for high priority", () => {
    const issues = {
      "ABC-9": { key: "ABC-9", summary: "Crash <on> save", type: "Bug", tone: "bug", typeIcon: "https://j/bug.svg", priority: "Highest", priorityIcon: "https://j/highest.svg", status: { name: "To Do" } },
    };
    const config = { features: { jiraPreview: true } };
    const html = render(buildModel({ viewer, results: { mine: [mine] } }, config), config, { jiraIssue: (key) => issues[key] ?? null });
    assert.match(html, /class="copy jira peek tone-bug" data-jira="ABC-9" title="Bug · To Do: Crash &lt;on&gt; save \(⌥-click copies\)"><img class="jira-icon" src="https:\/\/j\/bug.svg"[^>]*>ABC-9<img class="jira-icon" src="https:\/\/j\/highest.svg" alt="Highest priority"/);
    issues["ABC-9"] = { ...issues["ABC-9"], priority: "Medium", typeIcon: null };
    const calm = render(buildModel({ viewer, results: { mine: [mine] } }, config), config, { jiraIssue: (key) => issues[key] ?? null });
    assert.match(calm, /data-jira="ABC-9" title="[^"]*"><i class="jira-dot" aria-hidden="true"><\/i>ABC-9<\/button>/);
    assert.doesNotMatch(calm, /<a class="jira-comments"|<span class="jira-comments"/);
  });

  it("links a loaded Jira key's comment count to the latest comment", () => {
    const comments = { count: 2, url: "https://j/browse/ABC-9?focusedCommentId=7", latestAt: "2026-12-22T19:00:00.000Z", latestBy: "Bo <x>" };
    const config = { features: { jiraPreview: true } };
    const issue = { key: "ABC-9", summary: "s", type: "Task", tone: "task", comments };
    const html = render(buildModel({ viewer, results: { mine: [mine] } }, config), config, {
      jiraIssue: () => issue,
      now: Date.parse("2026-12-22T21:00:00.000Z"),
    });
    assert.match(html, /<a class="jira-comments" href="https:\/\/j\/browse\/ABC-9\?focusedCommentId=7" target="jira:ABC-9" title="2 comments, latest by Bo &lt;x&gt; 2h ago. Open in Jira"><svg class="comment-icon"[^>]*>.*?<\/svg>2<\/a>/);
    const bare = render(buildModel({ viewer, results: { mine: [mine] } }, config), config, { jiraIssue: () => ({ ...issue, comments: { ...comments, url: null } }) });
    assert.match(bare, /<span class="jira-comments" title="2 comments, latest by Bo &lt;x&gt; [^"]*">/);
  });
});

describe("renderSettings", () => {
  const config = {
    defaultLane: "Mine",
    lanes: [{ name: "auto-improve", branch: "/auto-improve/", color: "#ffcb6b", enabled: false }, { name: "<b>x</b>" }],
    hideLabels: ["agent", "wip"],
    features: { teamQueue: false },
    notify: { team: ["review_requested"] },
  };
  const html = renderSettings(config, { path: "/home/me/config.json" });

  it("loads its script and the shared styles from files, besides the settings as data", () => {
    assert.deepEqual(scripts(html), [
      '<script type="application/json" id="settings-data">',
      '<script type="module" src="/assets/settings.js">',
    ]);
    assert.deepEqual(styles(html), ["/assets/board.css", "/assets/settings.css"]);
    assert.doesNotMatch(html, /<style\b/);
  });

  it("links the shared favicon", () => {
    assert.match(html, /<link rel="icon" type="image\/svg\+xml" href="\/assets\/favicon\.svg">/);
  });

  it("shows a switch per feature in its current state", () => {
    for (const f of FEATURES) assert.match(html, new RegExp(`data-feature="${f.key}" data-default="${f.default}"`));
    assert.match(html, /data-feature="teamQueue" data-default="true" >/);
    assert.match(html, /data-feature="jira" data-default="true" checked>/);
    assert.match(html, /data-feature="jiraPreview" data-default="false" >/);
    assert.match(html, /brew install acli/);
  });

  it("fills lanes, labels and notify from the config, escaped", () => {
    assert.match(html, /<input data-lane="enabled" type="checkbox" title="Lane on" >/);
    assert.match(html, /value="\/auto-improve\/"/);
    assert.match(html, /value="&lt;b&gt;x&lt;\/b&gt;"/);
    assert.doesNotMatch(html, /<b>x<\/b>/);
    assert.match(html, /data-path="hideLabels" name="hideLabels" type="text" value="agent, wip"/);
    assert.match(html, /data-notify-role="team" data-notify-kind="review_requested" [^>]*checked>/);
    assert.doesNotMatch(html, /data-notify-role="mine" data-notify-kind="ready" [^>]*checked>/);
    assert.match(html, /\/home\/me\/config\.json/);
  });

  it("embeds the settings as JSON that can't close its script tag", () => {
    const tricky = renderSettings({ defaultLane: "</script><script>alert(1)</script>" });
    const data = tricky.match(/<script type="application\/json" id="settings-data">([\s\S]*?)<\/script>/)[1];
    assert.doesNotMatch(data, /<\/script>/);
    assert.equal(JSON.parse(data).settings.defaultLane, "</script><script>alert(1)</script>");
  });

  it("works with an empty config", () => {
    const empty = renderSettings({});
    assert.match(empty, /data-path="defaultLane"[^>]*value=""/);
    assert.match(empty, /data-notify-role="mine" data-notify-kind="ready" [^>]*checked>/);
  });
});

describe("send to agent", () => {
  const mine = (overrides) => pr({ author: user(ME), ...overrides });
  const cards = {
    green: mine(),
    changesRequested: mine({ reviewDecision: "CHANGES_REQUESTED" }),
    failing: mine({ commits: rollup("FAILURE") }),
    conflicting: mine({ mergeable: "CONFLICTING" }),
    draftFailing: mine({ isDraft: true, commits: rollup("FAILURE") }),
  };
  const reviewing = pr({ commits: rollup("FAILURE"), reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const results = { mine: Object.values(cards), requested: [reviewing] };
  const html = render(buildModel({ viewer, results }), { agents: { codex: { model: "gpt-x" } } });
  const hasButton = (p) => html.includes(`data-agent-pr="o/r#${p.number}"`);

  it("puts the agent icon only on my cards with something to fix", () => {
    assert.equal(hasButton(cards.green), false);
    assert.equal(hasButton(cards.changesRequested), true);
    assert.equal(hasButton(cards.failing), true);
    assert.equal(hasButton(cards.conflicting), true);
    assert.equal(hasButton(cards.draftFailing), true);
    assert.equal(hasButton(reviewing), false);
  });

  it("offers Copy prompt next to Send, for people without either CLI", () => {
    assert.match(html, /<button type="button" id="agent-copy">Copy prompt<\/button><button type="button" id="agent-send" class="primary">Send<\/button>/);
  });

  it("offers Claude and Codex in the header with their models", () => {
    assert.match(html, /data-agent-choice="claude" data-model="opus"/);
    assert.match(html, /data-agent-choice="codex" data-model="gpt-x"/);
    const defaults = render(buildModel({ viewer, results }));
    assert.match(defaults, /data-agent-choice="codex" data-model="Codex default"/);
  });

  it("leaves out ✦, the agent switch and the dialog when sendToAgent is off", () => {
    const off = render(buildModel({ viewer, results }), { features: { sendToAgent: false } });
    assert.doesNotMatch(off, /data-agent-pr=|data-agent-choice=|id="agent-dialog"|sends the PR's issues to an agent/);
    assert.match(html, /id="agent-dialog"/);
  });
});

describe("defer", () => {
  const mine = [pr({ author: user(ME) }), pr({ author: user(ME) })];
  const review = pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const model = buildModel({ viewer, results: { mine, requested: [review] } });
  const now = Date.parse("2026-12-20T12:00:00Z");
  const until = {
    [`o/r#${mine[1].number}`]: "2026-12-23T12:00:00.000Z",
    [`o/r#${review.number}`]: "2026-12-21T12:00:00.000Z",
  };
  const plain = render(model, {}, { now });
  const html = render(splitDeferred(model, (key) => until[key] ?? null), {}, { now });
  const section = html.match(/<details class="group deferred"[\s\S]*?<\/details>/)[0];
  const boards = html.slice(0, html.indexOf(section));

  it("leaves out the timers, the menu and the Deferred section when Defer PRs is off", () => {
    const off = render(model, { features: { defer: false } }, { now });
    assert.doesNotMatch(off, /data-defer-pr=|id="defer-menu"|class="group deferred"| defers it/);
    assert.match(plain, /id="defer-menu"/);
  });

  it("puts the timer button on every card in Mine and Reviewing", () => {
    for (const p of [...mine, review]) assert.match(plain, new RegExp(`data-defer-pr="o/r#${p.number}"`));
  });

  it("moves deferred PRs to a collapsed Deferred section that says when each comes back", () => {
    assert.doesNotMatch(section, /<details[^>]*\bopen\b/);
    assert.match(section, /Deferred <span>2<\/span>/);
    for (const p of [mine[1], review]) {
      assert.match(section, new RegExp(`data-undefer-pr="o/r#${p.number}"`));
      assert.doesNotMatch(boards, new RegExp(`data-defer-pr="o/r#${p.number}"`));
    }
    assert.match(section, /back in 3d/);
    assert.match(section, /back in 24h/);
    assert.match(section, /data-wake="2026-12-21T12:00:00.000Z"/);
  });

  it("leaves deferred PRs out of the counts", () => {
    assert.match(plain, /<title>PReView · 1 to review<\/title>/);
    assert.match(html, /<title>PReView · 0 to review<\/title>/);
    assert.match(html, /Mine <span>1<\/span>/);
  });

  it("shows no Deferred section when nothing is deferred", () => {
    assert.doesNotMatch(plain, /class="group deferred"/);
  });

  it("says so when all my PRs are deferred", () => {
    const allMine = render(splitDeferred(model, (key) => (key.startsWith("o/r#") && key !== `o/r#${review.number}` ? "2026-12-23T12:00:00.000Z" : null)), {}, { now });
    assert.match(allMine, /All your open PRs are deferred/);
  });

  it("offers durations with the configured default marked", () => {
    const menu = (config) => render(model, config).match(/<div id="defer-menu"[\s\S]*?<\/div>/)[0];
    assert.deepEqual([...menu({}).matchAll(/data-defer-days="([\d.]+)"/g)].map((m) => m[1]), ["1", "3", "7", "14"]);
    assert.match(menu({}), /data-defer-days="3" class="default">3 days</);
    assert.match(menu({}), />1 week</);
    assert.match(menu({ deferDays: 5 }), /data-defer-days="5" class="default">5 days</);
  });
});

describe("stacks", () => {
  const mine = (head, base, day, overrides = {}) =>
    pr({ author: user(ME), headRefName: head, baseRefName: base, updatedAt: `2026-12-0${day}T00:00:00Z`, ...overrides });
  const page = (prs) => render(buildModel({ viewer, results: { mine: prs } }));
  const column = (html, id) => html.match(new RegExp(`<section class="col col-${id}[\\s\\S]*?</section>`))[0];
  const order = (html, id) => [...column(html, id).matchAll(/<article [^>]*data-pr="o\/r#(\d+)"/g)].map((match) => Number(match[1]));
  const underBase = (html) => [...html.matchAll(/<article class="card under-base" data-pr="o\/r#(\d+)"/g)].map((match) => Number(match[1]));

  it("keeps a stack together, base on top, where its most recent PR would be", () => {
    const base = mine("s/1", "main", 1);
    const middle = mine("s/2", "s/1", 2);
    const tip = mine("s/3", "s/2", 5);
    const loner = mine("l/1", "main", 4);
    const older = mine("l/2", "main", 3);
    const html = page([base, middle, tip, loner, older]);
    assert.deepEqual(order(html, "review"), [base, middle, tip, loner, older].map((pull) => pull.number));
    assert.deepEqual(underBase(html), [middle.number, tip.number]);
  });

  it("lists each branch of a forked stack under its own base", () => {
    const root = mine("f/root", "main", 1);
    const left = mine("f/left", "f/root", 6);
    const right = mine("f/right", "f/root", 7);
    const leftTop = mine("f/left-top", "f/left", 2);
    const html = page([root, left, right, leftTop]);
    assert.deepEqual(order(html, "review"), [root, right, left, leftTop].map((pull) => pull.number));
    assert.deepEqual(underBase(html), [right.number, leftTop.number]);
  });

  it("marks each card with its key and its base's key", () => {
    const base = mine("k/1", "main", 1, { isDraft: true });
    const stacked = mine("k/2", "k/1", 2);
    const html = page([base, stacked]);
    assert.match(html, new RegExp(`<article class="card" data-pr="o/r#${stacked.number}" data-stacked-on="o/r#${base.number}"[ >]`));
    assert.match(html, new RegExp(`<article class="card" data-pr="o/r#${base.number}"[ >]`));
    assert.deepEqual(underBase(html), []);
  });

  it("draws the arrow layer in Mine only when a PR is stacked", () => {
    const stackedPage = page([mine("d/1", "main", 1), mine("d/2", "d/1", 2)]);
    assert.match(stackedPage, /<section class="group mine"[^>]*>\s*<svg class="stack-links"[^>]*>.*<marker id="stack-head"/);
    assert.equal(stackedPage.match(/class="stack-links"/g).length, 1);
    assert.doesNotMatch(page([mine("d/3", "main", 1)]), /class="stack-links"/);
  });

  it("keeps newest-first order and draws nothing when Stack arrows is off", () => {
    const base = mine("o/1", "main", 1);
    const tip = mine("o/2", "o/1", 2);
    const off = render(buildModel({ viewer, results: { mine: [base, tip] } }), { features: { stackArrows: false } });
    assert.deepEqual(order(off, "review"), [tip.number, base.number]);
    assert.doesNotMatch(off, /class="stack-links"|under-base/);
    assert.match(off, /⤷ on #/);
  });

  it("survives two PRs that are each based on the other", () => {
    const a = mine("c/a", "c/b", 1);
    const b = mine("c/b", "c/a", 2);
    assert.deepEqual(order(page([a, b]), "review").sort(), [a.number, b.number].sort());
  });
});

describe("custom rows", () => {
  const attention = pr({ author: user(ME), reviewDecision: "CHANGES_REQUESTED", labels: { nodes: [{ name: "needs-qa", color: "ffffff" }] } });
  const home = pr({ author: user(ME) });
  const review = pr({ reviewRequests: { nodes: [{ requestedReviewer: user(ME) }] } });
  const model = buildModel({ viewer, results: { mine: [attention, home], requested: [review], team: [pr()] } });
  const config = { rows: ["reviewing", { name: "QA <b>", label: "needs-qa" }, "mine", { name: "Later" }, "team"] };
  const page = (cfg, moved = () => undefined) => render(splitRows(model, moved, cfg), cfg);
  const rowOrder = (html) => [...html.matchAll(/<(?:section|details) class="group[^"]*" data-row="([^"]+)"/g)].map((m) => m[1]);
  const group = (html, row) => html.match(new RegExp(`<details class="group custom" data-row="${row}"[\\s\\S]*?</details>`))[0];

  it("shows the rows in the configured order, with draggable titles", () => {
    const html = page(config);
    assert.deepEqual(rowOrder(html), ["reviewing", "QA &lt;b&gt;", "mine", "Later", "team"]);
    for (const row of ["mine", "reviewing", "team", "QA &lt;b&gt;", "Later"]) assert.match(html, new RegExp(`<h2 class="group-title" draggable="true" data-drag-row="${row}"`));
    assert.doesNotMatch(html, /QA <b>/);
  });

  it("shows a custom row's cards with their column, its filter, and a hint when it is empty", () => {
    const html = page(config, (key) => (key === `o/r#${review.number}` ? "Later" : undefined));
    const qa = group(html, "QA &lt;b&gt;");
    assert.match(qa, /open>/);
    assert.match(qa, /Filter: label needs-qa/);
    assert.match(qa, new RegExp(`<article class="card col-attention" data-pr="o/r#${attention.number}" draggable="true" data-home="mine">`));
    assert.match(qa, /<span class="col-chip">Needs you<\/span>/);
    assert.match(qa, /data-agent-pr=/);
    assert.match(group(html, "Later"), /You haven't reviewed/);
    assert.match(group(page(config), "Later"), /Drag cards here/);
  });

  it("makes each custom row its own group for the keyboard", () => {
    assert.match(group(page(config), "QA &lt;b&gt;"), /<div class="row-cards">/);
    assert.ok(GROUPS.split(", ").includes(".row-cards"));
  });

  it("still counts PRs in custom rows in the header and the tab title", () => {
    const html = page(config, (key) => (key === `o/r#${review.number}` ? "Later" : undefined));
    assert.match(html, /<title>PReView · 1 to review<\/title>/);
    assert.match(html, /stat stat-attention"><b>1<\/b>/);
    assert.match(html, /Reviewing <span>0<\/span>/);
  });

  it("says where my PRs went when none are left in Mine", () => {
    const html = page(config, (key) => (key === `o/r#${home.number}` ? "Later" : undefined));
    assert.match(html, /All your open PRs are in other rows\./);
  });

  it("leaves out custom rows and dragging when Custom rows is off, but keeps the order", () => {
    const off = { ...config, features: { customRows: false } };
    const html = page(off);
    assert.deepEqual(rowOrder(html), ["reviewing", "mine", "team"]);
    assert.doesNotMatch(html, /draggable="true"|data-home=|class="group custom"|drag a card/);
    assert.match(html, new RegExp(`data-pr="o/r#${attention.number}"`));
  });

  it("keeps deferred cards out of dragging", () => {
    const html = render({ ...splitRows(model, () => undefined, {}), deferred: [{ card: model.mine[1], kind: "mine", until: "2026-12-23T00:00:00.000Z" }] }, {});
    const deferred = html.match(/<details class="group deferred"[\s\S]*?<\/details>/)[0];
    assert.doesNotMatch(deferred, /<article[^>]*draggable/);
  });
});

describe("renderSettings rows", () => {
  it("lists every row in board order, with fields for custom rows", () => {
    const html = renderSettings({ rows: [{ name: "QA", label: "needs-qa" }, "team"] });
    const table = html.match(/<tbody id="rows">[\s\S]*?<\/tbody>/)[0];
    const entries = [...table.matchAll(/<tr class="board-row(?: custom)?"(?: data-builtin="(\w+)")?>/g)].map((m) => m[1] ?? "custom");
    assert.deepEqual(entries, ["mine", "reviewing", "deferred", "custom", "team"]);
    assert.match(html, /data-row-field="name" type="text" value="QA"/);
    assert.match(html, /data-row-field="label" type="text" value="needs-qa"/);
    assert.match(html, /<template id="row-template"><tr class="board-row custom">/);
    const data = JSON.parse(html.match(/id="settings-data">([\s\S]*?)<\/script>/)[1]);
    assert.deepEqual(data.defaultRows, ["mine", "reviewing", "deferred", "team"]);
  });
});
