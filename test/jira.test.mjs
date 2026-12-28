import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { ACLI_INSTALL, ACLI_LOGIN, acliError, acliRunner, adfToHtml, createJira, slimIssue, issueJson, issueTone, JIRA_FIELDS, JiraError, jiraIconUrl } from "../src/jira.mjs";

const text = (t, marks) => ({ type: "text", text: t, ...(marks ? { marks } : {}) });
const para = (...content) => ({ type: "paragraph", content });
const doc = (...content) => ({ type: "doc", version: 1, content });

describe("adfToHtml", () => {
  it("renders paragraphs, marks, headings and lists", () => {
    const html = adfToHtml(
      doc(
        { type: "heading", attrs: { level: 2 }, content: [text("Why")] },
        para(text("bold", [{ type: "strong" }]), text(" and "), text("x()", [{ type: "code" }])),
        { type: "bulletList", content: [{ type: "listItem", content: [para(text("one"))] }] },
        { type: "orderedList", content: [{ type: "listItem", content: [para(text("two"), { type: "hardBreak" }, text("three"))] }] },
      ),
    );
    assert.equal(
      html,
      "<h4>Why</h4><p><strong>bold</strong> and <code>x()</code></p><ul><li><p>one</p></li></ul><ol><li><p>two<br>three</p></li></ol>",
    );
  });

  it("escapes text everywhere, including code blocks, mentions and expand titles", () => {
    const html = adfToHtml(
      doc(
        para(text("<img src=x onerror=alert(1)>")),
        { type: "codeBlock", content: [text("a < b && c")] },
        para({ type: "mention", attrs: { text: '@"Eve"<b>' } }),
        { type: "expand", attrs: { title: "<script>" }, content: [para(text("hidden"))] },
      ),
    );
    assert.doesNotMatch(html, /<img|<script|<b>/);
    assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
    assert.match(html, /<pre><code>a &lt; b &amp;&amp; c<\/code><\/pre>/);
    assert.match(html, /<details><summary>&lt;script&gt;<\/summary><p>hidden<\/p><\/details>/);
  });

  it("keeps only http(s) and mailto links, opening them in a new tab", () => {
    const linked = (href) => adfToHtml(para(text("go", [{ type: "link", attrs: { href } }])));
    assert.equal(linked("https://x.io/a?b=1&c=2"), '<p><a href="https://x.io/a?b=1&amp;c=2" target="_blank" rel="noopener noreferrer">go</a></p>');
    assert.match(linked("mailto:a@b.c"), /href="mailto:a@b.c"/);
    for (const bad of ["javascript:alert(1)", "data:text/html,x", " javascript:x", undefined]) assert.equal(linked(bad), "<p>go</p>", String(bad));
    assert.equal(adfToHtml({ type: "inlineCard", attrs: { url: "javascript:x" } }), "javascript:x");
  });

  it("shows attachments, tasks, statuses and dates as text, and unknown nodes by their content", () => {
    const html = adfToHtml(
      doc(
        { type: "mediaSingle", content: [{ type: "media", attrs: { alt: "shot.png" } }] },
        { type: "taskList", content: [{ type: "taskItem", attrs: { state: "DONE" }, content: [text("done")] }] },
        para({ type: "status", attrs: { text: "BLOCKED" } }, { type: "date", attrs: { timestamp: "1767225600000" } }),
        { type: "somethingNew", content: [para(text("kept"))] },
      ),
    );
    assert.match(html, /📎 shot\.png/);
    assert.match(html, /<ul><li>☑ done<\/li><\/ul>/);
    assert.match(html, /<span class="lozenge">BLOCKED<\/span>2026-01-01/);
    assert.match(html, /<p>kept<\/p>/);
  });

  it("renders plain text descriptions and nothing for none", () => {
    assert.equal(adfToHtml("a <b>\nc\n\nd"), "<p>a &lt;b&gt;<br>c</p><p>d</p>");
    assert.equal(adfToHtml(null), "");
  });
});

describe("issueJson", () => {
  it("keeps what the popover shows and points links and icons at the Jira site", () => {
    const raw = {
      key: "DL-1",
      fields: {
        summary: "Fix it",
        issuetype: { name: "Bug", iconUrl: "https://jira-prod.internal/rest/api/2/universal_avatar/view/type/issuetype/avatar/10303?size=medium" },
        status: { name: "In Review", statusCategory: { key: "indeterminate" } },
        priority: { name: "High", iconUrl: "https://jira-prod.internal/images/icons/priorities/high_new.svg" },
        assignee: { displayName: "Gilad" },
        labels: ["agent-os-team"],
        description: doc(para(text("hi"))),
      },
    };
    assert.deepEqual(issueJson(raw, "https://acme.atlassian.net/"), {
      key: "DL-1",
      url: "https://acme.atlassian.net/browse/DL-1",
      summary: "Fix it",
      type: "Bug",
      typeIcon: "https://acme.atlassian.net/rest/api/2/universal_avatar/view/type/issuetype/avatar/10303?size=medium&format=svg",
      tone: "bug",
      status: { name: "In Review", category: "indeterminate" },
      priority: "High",
      priorityIcon: "https://acme.atlassian.net/images/icons/priorities/high_new.svg",
      assignee: "Gilad",
      labels: ["agent-os-team"],
      comments: null,
      descriptionHtml: "<p>hi</p>",
    });
    const bare = issueJson({ key: "DL-2", fields: { summary: "x", issuetype: { name: "Task", iconUrl: "https://j/x.svg" } } });
    assert.equal(bare.url, null);
    assert.equal(bare.typeIcon, null);
    assert.equal(bare.status, null);
    assert.deepEqual(bare.labels, []);
  });

  it("counts comments and links to the latest one when the Jira site is set", () => {
    const raw = { key: "DL-1", fields: { comment: { total: 6, latest: { id: "570444", at: "2026-12-22T19:03:53.109Z", by: "Jarvis" } } } };
    assert.deepEqual(issueJson(raw, "https://acme.atlassian.net").comments, {
      count: 6,
      url: "https://acme.atlassian.net/browse/DL-1?focusedCommentId=570444",
      latestAt: "2026-12-22T19:03:53.109Z",
      latestBy: "Jarvis",
    });
    assert.equal(issueJson(raw).comments.url, null);
    assert.equal(issueJson({ key: "DL-1", fields: { comment: { total: 0, latest: null } } }).comments, null);
  });

  it("gives each issue type a tone", () => {
    const tones = ["Bug", "Story", "Epic", "Task", "Sub-task", "Product Design Task", "[System] Service request", undefined].map(issueTone);
    assert.deepEqual(tones, ["bug", "story", "epic", "task", "task", "task", "other", "other"]);
  });

  it("drops icon URLs it can't read", () => {
    assert.equal(jiraIconUrl("not a url", "https://acme.atlassian.net"), null);
    assert.equal(jiraIconUrl(null, "https://acme.atlassian.net"), null);
  });
});

describe("slimIssue", () => {
  it("keeps only the comment count and who wrote the latest comment, when", () => {
    const comments = [
      { id: "1", created: "2026-12-22T18:08:56.880+0200", author: { displayName: "Ann" }, body: { type: "doc" } },
      { id: "2", created: "2026-12-22T21:03:53.109+0200", author: { displayName: "Bo" }, body: { type: "doc" } },
    ];
    const slim = slimIssue({ key: "DL-1", fields: { summary: "x", comment: { total: 2, maxResults: 2, comments } } });
    assert.deepEqual(slim, {
      key: "DL-1",
      fields: { summary: "x", comment: { total: 2, latest: { id: "2", at: "2026-12-22T19:03:53.109Z", by: "Bo" } } },
    });
    assert.deepEqual(slimIssue({ key: "DL-2", fields: { comment: { total: 0, comments: [] } } }).fields.comment, { total: 0, latest: null });
    assert.deepEqual(slimIssue({ key: "DL-3", fields: {} }), { key: "DL-3", fields: {} });
  });
});

describe("acliError", () => {
  it("turns acli's messages into statuses, with sign-in steps when it is signed out", () => {
    const fail = (stderr) => acliError(Object.assign(new Error("Command failed"), { stderr }));
    const missing = fail("✗ Error: Issue does not exist or you do not have permission to see it.\n");
    assert.equal(missing.status, 404);
    assert.equal(missing.message, "Issue does not exist or you do not have permission to see it.");
    const signedOut = fail("✗ Error: unauthorized: please log in\n");
    assert.equal(signedOut.status, 502);
    assert.deepEqual(signedOut.setup, ACLI_LOGIN);
    const other = fail("✗ Error: boom");
    assert.equal(other.status, 502);
    assert.equal(other.setup, undefined);
  });
});

describe("acliRunner", () => {
  const io = (calls, { found = "/opt/homebrew/bin/acli", view } = {}) => ({
    loginShell: () => "/bin/zsh",
    execFile: async (file, args) => {
      calls.push([file, ...args]);
      if (file === "/bin/zsh") {
        if (!found) throw new Error("exit 1");
        return { stdout: `some greeting\n${found}\n` };
      }
      return view ? view(args) : { stdout: JSON.stringify({ key: args[3] }) };
    },
  });

  it("finds acli through the login shell once and passes the key as its own argument", async () => {
    const calls = [];
    const run = acliRunner(io(calls));
    assert.deepEqual(await run("DL-1"), { key: "DL-1" });
    await run("DL-2");
    assert.deepEqual(calls, [
      ["/bin/zsh", "-ilc", "command -v acli"],
      ["/opt/homebrew/bin/acli", "jira", "workitem", "view", "DL-1", "--fields", JIRA_FIELDS, "--json"],
      ["/opt/homebrew/bin/acli", "jira", "workitem", "view", "DL-2", "--fields", JIRA_FIELDS, "--json"],
    ]);
  });

  it("asks to install acli when it is not on the PATH, and looks again next time", async () => {
    const calls = [];
    const run = acliRunner(io(calls, { found: null }));
    await assert.rejects(run("DL-1"), (err) => err.status === 503 && err.setup === ACLI_INSTALL);
    await assert.rejects(run("DL-1"));
    assert.equal(calls.length, 2);
  });

  it("looks for acli again after it disappears", async () => {
    const calls = [];
    const gone = Object.assign(new Error("spawn ENOENT"), { code: "ENOENT" });
    let first = true;
    const run = acliRunner(io(calls, { view: () => { if (first) { first = false; throw gone; } return { stdout: "{}" }; } }));
    await assert.rejects(run("DL-1"));
    await run("DL-1");
    assert.equal(calls.filter(([file]) => file === "/bin/zsh").length, 2);
  });
});

describe("createJira", () => {
  const setup = (over = {}) => {
    let t = 0;
    const asked = [];
    let updates = 0;
    const jira = createJira({
      view: async (key) => (asked.push(key), { key, n: asked.length }),
      refreshMs: 1000,
      retryMs: 100,
      concurrency: 2,
      now: () => t,
      onUpdate: () => updates++,
      log: { error: () => {} },
      ...over,
    });
    return { jira, asked, at: (ms) => (t = ms), updates: () => updates };
  };

  it("shares a request in flight and keeps the answer until it is due a refresh", async () => {
    const { jira, asked, at } = setup();
    const [a, b] = await Promise.all([jira.view("DL-1"), jira.view("DL-1")]);
    assert.equal(a, b);
    at(999);
    assert.equal((await jira.view("DL-1")).n, 1);
    assert.deepEqual(asked, ["DL-1"]);
  });

  it("answers a stale issue at once and refreshes it in the background", async () => {
    const { jira, asked, at, updates } = setup();
    await jira.view("DL-1");
    at(1000);
    assert.equal((await jira.view("DL-1")).n, 1);
    await new Promise((r) => setImmediate(r));
    assert.equal(jira.peek("DL-1").n, 2);
    assert.deepEqual(asked, ["DL-1", "DL-1"]);
    assert.equal(updates(), 1);
  });

  it("warms the board's keys, skips fresh ones, forgets keys that left the board and reports a change once", async () => {
    const { jira, asked, at, updates } = setup();
    await jira.warm(["DL-1", "DL-2", "DL-3"]);
    assert.deepEqual(asked.sort(), ["DL-1", "DL-2", "DL-3"]);
    assert.equal(updates(), 1);
    const revision = jira.revision;
    at(500);
    await jira.warm(["DL-1", "DL-2"]);
    assert.equal(asked.length, 3);
    assert.equal(jira.peek("DL-3"), null);
    assert.equal(jira.revision, revision);
    at(1500);
    await jira.warm(["DL-1", "DL-2"]);
    assert.equal(asked.length, 5);
    assert.equal(updates(), 2);
  });

  it("does not bump the revision when a refresh brings the same issue", async () => {
    const { jira, at, updates } = setup({ view: async (key) => ({ key }) });
    await jira.warm(["DL-1"]);
    const revision = jira.revision;
    at(5000);
    await jira.warm(["DL-1"]);
    assert.equal(jira.revision, revision);
    assert.equal(updates(), 1);
  });

  it("retries failures sooner than refreshes, stops a warm-up when acli needs setup and still retries on a click", async () => {
    let calls = 0;
    const missing = new JiraError(503, "No acli", ACLI_INSTALL);
    const { jira, at } = setup({ view: async () => (calls++, Promise.reject(missing)) });
    await jira.warm(["DL-1", "DL-2", "DL-3", "DL-4"]);
    assert.equal(calls, 2);
    await jira.warm(["DL-1", "DL-2", "DL-3", "DL-4"]);
    assert.equal(calls, 4);
    at(50);
    await assert.rejects(jira.view("DL-1"), /No acli/);
    assert.equal(calls, 5);
  });

  it("runs one warm-up at a time", async () => {
    const { jira } = setup();
    assert.equal(jira.warm(["DL-1"]), jira.warm(["DL-2"]));
  });
});
