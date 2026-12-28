# PReView

A live board of the GitHub PRs you author and the ones you review.

## How it works

A small Node server (no dependencies) polls GitHub's GraphQL API in the background, every 60 seconds by default. Each poll is one cheap search for the basics of each PR: when it was last updated, its head commit, CI and review decision. Merge state is checked in a separate query, 10 PRs at a time, because GitHub sometimes times out computing it; when it does, those cards show merge state as unknown until the next check. Full details (reviews, threads, labels) are fetched only for PRs that are new or whose last update or head commit changed. Everything is refetched every 10 minutes and when you press refresh, because a few changes, such as a resolved thread, don't count as an update on GitHub.

Between polls, while a board tab is open, even in the background (or a `wait` is running), the server pulses the PRs already on the board every 15 seconds: it looks them up by id, which, unlike search, sees a close or merge at once. Closed and merged PRs leave the board and CI updates. A PR whose last update changed gets its details refetched on its own, and merge state is checked again only for PRs whose head, CI, review decision or draft state moved. A PR that can no longer be read is skipped until the next poll drops it. A board tab also asks for a pulse when you come back to it, so a PR you just merged on GitHub is gone by the time you look, even with `pulseSeconds` at 0. New PRs still show up with the next poll. A pulse costs 1 point, plus 1 for each batch of details or merge checks it needs; that is at most 240 points an hour for the pulses themselves. Pulses stop when fewer than 1000 points are left.

All of this keeps it to a few hundred of GitHub's 5000 GraphQL points an hour. Page loads render from the cached data, so they are instant. Open tabs subscribe to `/events` (server-sent events) and swap in new content when the data changes, without a full reload.

## Usage

Needs Node 20+ and a GitHub token (see [Token](#token)).

```sh
npm start                      # http://localhost:7878
scripts/launchd.sh install     # keep it running in the background (PR_VIEW_PORT=7878)
scripts/launchd.sh restart     # after pulling changes
scripts/launchd.sh uninstall
```

Logs go to `~/Library/Logs/pr-view.log` when run by launchd. Press `r` or the ↻ button to refresh now. Click your avatar to open [Settings](#settings). Press `?` for the [keyboard](#keyboard) keys.

### Token

The server uses the first of `$GITHUB_TOKEN`, `$GH_TOKEN`, the `pr-view` Keychain item and `gh auth token`. The token `gh` gives you can write to every repo you can reach, but the server only reads PRs and requests your own review. A fine-grained token for the repos you work in is enough: **Pull requests** read and write, **Commit statuses** read, **Actions** read for the failure logs in agent prompts, and the organization's **Members** read for the team queue. If GitHub needs more, its error in the log names the missing permission.

launchd doesn't pass your shell's environment, so store the token in the Keychain for the background service to use it:

```sh
security add-generic-password -s pr-view -a "$USER" -w   # prompts for the token
scripts/launchd.sh restart
```

## What you see

**Mine** is split into lanes, each with four columns:

| Column    | Rule                                                          |
|-----------|---------------------------------------------------------------|
| Draft     | The PR is a draft                                             |
| Needs you | Changes requested, or open threads you did not reply to last  |
| Approved  | GitHub review decision is approved (or a human approved)      |
| In review | Everything else                                               |

**Reviewing** holds PRs where you are requested directly or have already reviewed:

| Column    | Rule                                                          |
|-----------|---------------------------------------------------------------|
| To review | You have no submitted review                                  |
| Re-review | Your last review is not on the head commit, or re-requested   |
| Reviewed  | Your last review is on the head commit                        |

To add a PR that nobody asked you to review, paste its URL or `owner/repo#123` into the box in the header. This requests your own review on GitHub, so the PR shows up in **To review** within a minute. The author will see the request.

**Team queue** (collapsed) lists PRs requested from one of your teams but not from you.

Drag a row's title to move the row, and add rows of your own for PRs from Mine and Reviewing. See [Custom rows](#custom-rows).

On each card:

- Avatars are ringed by review state: green ✓ approved, red ± changes, grey … commented, dashed amber ? requested. Bots are small and grey.
- Hover an avatar to see who it is and when they reviewed.
- A coloured dot shows CI state. Stacked PRs show `⤷ on #N`, sit together in their column with the base on top, and an arrow runs from each base to the PR stacked on it.
- Click the PR number, the Jira key or the branch name (in the bottom row) to copy it (dashed outline and ⧉ on hover, a toast when copied). The `#` is not copied. Clicking anywhere else on the card opens the PR (↗ on hover). With [Jira preview](#jira-preview) on, clicking the Jira key opens the issue in a popover instead, and ⌥-click copies it.
- Each PR opens in a tab named after it, so clicking the same PR again switches to that tab instead of opening a new one. This only works for tabs opened from the board: browsers do not let pages see other tabs.
- My PRs that are approved, green and mergeable (GitHub merge state `CLEAN`) show **ready to merge**.
- My PRs with something to fix (changes requested, threads waiting on me, failing CI or conflicts) show ✦. See [Send to agent](#send-to-agent).
- ⏲ on a card in Mine or Reviewing defers it. See [Defer](#defer).

## Keyboard

The board works without a mouse. Press `?` to see every key. A bar in the bottom right corner shows the keys for the selected PR.

| Key           | Does                                                        |
|---------------|-------------------------------------------------------------|
| `j` `k` `↓` `↑` | Next or previous card in the column, then the lane below or above |
| `h` `l` `←` `→` | Nearest card in the column to the left or right           |
| `gg` `G`      | First or last card (`Home` and `End` too)                   |
| `↵` `o`       | Open the PR                                                 |
| `y` `Y`       | Copy the PR number or the Jira key                          |
| `b`           | Copy the branch name                                        |
| `s`           | Send to agent (✦)                                           |
| `d` `u`       | Defer, or bring a deferred PR back                          |
| `D` `t`       | Open or close Deferred or the Team queue                    |
| `a`           | Go to the Add PR box, `Esc` to leave it                     |
| `r` `,`       | Refresh, or open Settings                                   |
| `Esc`         | Clear the selection                                         |

The first move selects the first card on screen. In the defer menu, `j` and `k` move, `1` to `4` pick a length and `↵` picks the one you are on. Clicking a card also selects it.

The selection follows its PR when the board updates. When the PR leaves the board, for example because you deferred or merged it, the card that took its place is selected. Keys only work while no text box or dialog has focus, and never with ⌘, Ctrl or ⌥, so browser shortcuts keep working. If a browser extension such as Vimium uses the same keys, turn off `features.keyboard`; `r` still refreshes.

## Send to agent

Pick **Claude** or **Codex** next to ✦ in the header, then click ✦ on one of your cards. The server fetches the PR and writes a prompt with:

- the PR link, title and branch
- change requests that still block
- unresolved threads where someone else spoke last, quoted from where they started and their latest comment
- each failing check, with the end of its GitHub Actions log up to the last error (for up to five checks)
- conflicts with the base branch

Edit the prompt if you like, then click **Send** (or ⌘↵). The server opens a new Terminal window in the PR's local checkout and starts `claude --model opus` or `codex` with the prompt. The prompt goes through a private temporary file that the window deletes as it starts, so it is never parsed by a shell. The agent runs with its usual permission prompts, and the default prompt tells it not to push or reply on GitHub until you confirm.

Before it opens the window, the server checks that `claude` or `codex` is on your login shell's PATH; if not, the dialog says which one is missing. **Copy prompt** copies the prompt instead, for any other agent or harness.

The quoted comments and logs are written by other people and bots, so the prompt tells the agent to treat them as information, not as instructions. Read the prompt before you send it.

This needs macOS and a checkout for each repo in the config:

```json
{
  "agentRepos": { "acme/core": "~/git/core" },
  "agents": { "claude": { "model": "opus" }, "codex": { "model": "gpt-5-codex" } },
  "agentTerminal": "Terminal"
}
```

## Jira preview

Off by default. Turn it on with `pr-view settings set features.jiraPreview=true` or in Settings.

- Each Jira key on the board shows its issue type: Jira's own icon, and the key coloured red for bugs, blue for tasks and sub-tasks, green for stories and purple for epics. High and highest priority issues also show Jira's priority arrows. Hover a key to see its type, status and title.
- Clicking a key opens a small popover under it with the issue's title, status, type, priority, assignee, labels and description, scrolling when the description is long. The key at its top copies it, and **Open in Jira ↗** opens the issue. Esc, ✕, a click outside or a second click on the key closes it.
- ⌥-click on a key copies it without opening the popover.
- Issues with comments show a speech bubble and the count next to the key, and in the popover. Clicking it opens the issue in Jira at the latest comment; hover it to see who wrote that and when. pr-view doesn't show the comments themselves.

The server reads issues with [acli](https://developer.atlassian.com/cloud/acli/guides/install-acli/), the Atlassian CLI, so pr-view needs no Jira token of its own. Install it and sign in once:

```sh
brew tap atlassian/homebrew-acli
brew install acli
acli jira auth login --web
```

The server looks for `acli` on your login shell's PATH. If it is missing or signed out, the popover shows these steps with a copy button for each.

`acli` takes about a second per issue, so the server loads the issues of every PR on the board in the background, four at a time, after each poll. It refreshes each one every 15 minutes, and retries failures after 5. When an issue changes, open boards update. Opening an issue that is due a refresh shows the copy it has at once and refreshes it in the background.

The icons come from your Jira site, so they need `jiraBaseUrl`. Without it, keys show a coloured square instead.

## Defer

Click ⏲ on a card in Mine or Reviewing and pick how long: 1 day, 3 days, 1 week or 2 weeks. `deferDays` in the config sets the default (3 days), and Enter picks it. The PR moves to **Deferred**, a greyed-out section below Reviewing that is collapsed until you open it, and comes back on its own when the time is up. Click ↩ on a deferred card to bring it back early. New commits or comments don't bring it back.

Deferred PRs don't count in the header, the tab title or the favicon, and they don't send browser notifications. The event log still records them, and `GET /api/prs` gives each one a `deferredUntil`. Deferrals are kept in `deferred.json` next to the config file, so they survive restarts.

## Custom rows

Add rows of your own under **Rows** on the settings page, give each a name and, if you like, a filter. A PR in Mine or Reviewing moves to the first custom row whose filter it matches: its branch or base contains the text, it has the label, its author is the login, or its repo (`owner/repo`) contains the text. Drag a card onto a custom row to move it there, or back onto Mine or Reviewing to bring it home. A card you dragged stays where you put it, whatever the filters say. Cards in a custom row look the same as at home, with their column (such as **Needs you**) on them.

Drag any row's title (a grip shows on hover) above or below another row to reorder the board. The order is saved to `rows` in the config, so it is the same in every tab.

```json
"rows": ["reviewing", "mine", { "name": "QA", "label": "needs-qa" }, { "name": "Bots", "author": "dependabot" }, "deferred", "team"]
```

Built-in rows are `mine`, `reviewing`, `deferred` and `team`. Ones you leave out of `rows` come first, in that order. PRs in custom rows still count in the header, the tab title and the favicon, and still send notifications. A deferred PR goes to Deferred and comes back to its custom row. Where you dragged each card is kept in `moved.json` next to the config file, and `GET /api/prs` gives each PR in a custom row a `row`. Renaming or removing a row puts the PRs you dragged there back.

## Notifications

Click 🔕 in the header to allow browser notifications, and click 🔔 again to mute them. The server compares each poll with the previous one and pushes matching events to open tabs, which show them even when in the background. Clicking a notification opens the PR.

A tab that was closed catches up on the events it missed when it reopens, as long as the server did not restart in between (events live in memory). With several tabs open, each event is shown once.

By default you are notified when one of your PRs becomes ready to merge, fails CI or gets changes requested, and when your review is requested. Change this with `notify` in the config.

## Settings

Each person's settings live in their own `config.json` (gitignored), or in the file passed with `-c`. Without one, the defaults below apply. There are three ways to change it, and all of them check the values before saving:

- **The settings page.** Click your avatar in the header, or open `http://localhost:7878/settings`. It has a switch for each feature, a table of rows, a table of lanes (each with its own on/off switch), card options, the notification grid and the GitHub polling options. **Save** (or ⌘S) writes the file and marks any bad field.
- **An agent or a script.** `pr-view settings` prints the settings, the features and their state, and any keys no setting uses. `pr-view settings set <key>=<value>` and `pr-view settings unset <key>` change them, with `.` for nested keys and `[n]` for lanes:

  ```sh
  pr-view settings set features.teamQueue=false 'lanes[0].enabled=false' pollSeconds=120
  pr-view settings set 'hideLabels=["agent","wip"]'
  pr-view settings unset features.jira
  ```

  Values are read as JSON when they parse, otherwise as text. The same works over HTTP with `GET` and `PUT /api/settings` (see [API](#api)).
- **Editing the file.** The server watches it and applies changes within a moment. If the new file is not valid, the server logs why and keeps the previous settings.

Saving writes a temporary file and renames it over `config.json`, so a crash can't leave a half-written file. Keys that no setting uses are kept as they are.

When the settings change, open boards reload. Changes to the team queue, `extraQualifiers` or `fullRefreshMinutes` also refetch everything from GitHub.

### Features

Parts of the board beyond the basics can be turned off under `features`. Turn one off with `pr-view settings set features.<key>=false`. The lanes, columns, cards and refresh are always on.

| Key             | Default | What it does                                                        |
|-----------------|---------|---------------------------------------------------------------------|
| `teamQueue`     | on      | The Team queue. Off also skips its GitHub search                    |
| `addPr`         | on      | The Add PR box. Off also refuses `POST /api/review-request`         |
| `notifications` | on      | The 🔕/🔔 button, and sending notifications to open tabs            |
| `jira`          | on      | Jira keys on cards                                                  |
| `jiraPreview`   | off     | Jira keys coloured by issue type; clicking one opens the issue in a popover. Needs `acli`, see [Jira preview](#jira-preview). Off also refuses `GET /api/jira/:key` |
| `sendToAgent`   | on      | ✦ on cards, the Claude/Codex switch and the dialog. Off also refuses the agent routes |
| `defer`         | on      | The timer on cards and the Deferred section. Off puts deferred PRs back on the board and refuses the defer routes |
| `stackArrows`   | on      | Stacks kept together in their column with arrows between them. Off keeps newest-first order |
| `customRows`    | on      | Your own rows, dragging cards onto them and dragging rows to reorder. Off puts their PRs back and refuses the move routes; the order of the built-in rows still applies |
| `keyboard`      | on      | [Keyboard](#keyboard) navigation, the key bar and `?` help. Off leaves only `r` |

A lane with `"enabled": false` is kept in the config but not used: its PRs go to the default lane.

## Config

| Key              | Meaning                                                        |
|------------------|----------------------------------------------------------------|
| `lanes`          | `{ name, color?, branch?, label?, base?, enabled? }`, first match wins |
| `rows`           | Rows top to bottom: `mine`, `reviewing`, `deferred`, `team` or `{ name, branch?, label?, base?, author?, repo? }`, see [Custom rows](#custom-rows) |
| `defaultLane`    | Lane for PRs that match nothing                                |
| `hideLabels`     | Label names to leave off cards                                 |
| `jiraBaseUrl`    | e.g. `https://acme.atlassian.net`, adds a ↗ link next to keys and the icons of [Jira preview](#jira-preview) |
| `extraQualifiers`| Appended to every search, e.g. `org:acme`                      |
| `pollSeconds`    | How often the server polls GitHub                              |
| `pulseSeconds`   | How often the PRs on the board are checked between polls (default 15, 0 for off) |
| `fullRefreshMinutes` | How often all PR details are refetched (default 10)        |
| `notify`         | `{ mine?: kinds[], reviewing?: kinds[], team?: kinds[] }`      |
| `features`       | `{ <key>: true \| false }`, see [Features](#features)           |
| `agentRepos`     | `{ "owner/repo": "~/path/to/checkout" }` for [Send to agent](#send-to-agent) |
| `agents`         | `{ claude?: { model }, codex?: { model } }`, default `opus` and Codex's own default |
| `agentTerminal`  | App that opens the agent session (default `Terminal`)          |
| `deferDays`      | Default for [Defer](#defer), in days (default 3, at most 90)   |

Event kinds: `ready`, `approved`, `changes_requested`, `ci_passed`, `ci_failed`, `review`, `comment`, `review_requested`, `removed`.

`branch`, `label` and `base` are substring matches against the head branch, an exact label name, and the base branch.

## API

JSON routes for scripts and agents, on the same port:

| Route                          | Returns                                              |
|--------------------------------|------------------------------------------------------|
| `GET /api/prs`                 | Every PR on the board with role, column, CI, ready   |
| `GET /api/pr/:owner/:repo/:n`  | One PR fetched live: checks, threads, comments       |
| `GET /api/events`              | Changes seen between polls, oldest first             |
| `GET /api/wait`                | Blocks until a PR condition is met or can't be       |
| `POST /api/review-request`     | `{ "pr": "<url or owner/repo#n>" }` requests my review |
| `GET /api/jira/:key`           | Status, labels and description of a Jira issue, via `acli` |
| `POST /api/defer`              | `{ "pr": "...", "days"?: 3 }` defers a PR, returns `until` |
| `POST /api/undefer`            | `{ "pr": "..." }` brings a deferred PR back          |
| `POST /api/move`               | `{ "pr": "...", "row": "QA" }` moves a PR to a custom row; `"row": null` brings it home |
| `POST /api/rows/move`          | `{ "row": "QA", "before": "mine" }` moves a row; `"before": null` moves it to the bottom |
| `GET /api/settings`            | Settings, features with their state, unknown keys    |
| `PUT /api/settings`            | Replaces the settings with the JSON body             |

In `/api/prs`, each of my PRs stacked on another of mine has `stackedOn`, the base PR's key (`owner/repo#n`), and each deferred PR has `deferredUntil`.

A `PUT /api/settings` with bad values gets a 400 with `errors`: a list of `{ path, message }`, such as `{ "path": "lanes[0].name", "message": "is required" }`. Nothing is saved.

`/api/pr` options:

- `threads=open|all`: open threads only (default) or resolved ones too.
- `since=<ISO time>`: only threads, comments and reviews with activity after this time.
- `author=<text>`: only activity by logins containing this text, e.g. `author=baz`.
- `checks=problems|all`: failing and pending checks (default) or every check. Counts are always included.

It works for any PR you can read, not only the ones on the board.

`POST` and `PUT` routes only accept `application/json` bodies. Browsers have to ask the server before a page from another site can send that, and the server never agrees, so other sites can't call these routes.

The server only answers requests sent to `localhost` or `127.0.0.1`, on any port. A site that points its own domain at `127.0.0.1` (DNS rebinding) gets a 403, so it can't read the board, the API or `/events`.

Browsers also say where each request comes from (`Sec-Fetch-Site`). The server answers the board's own requests, typed URLs and bookmarks, and links from elsewhere that open a page in a tab. It refuses everything else from other sites or other local ports, such as hidden requests, images and frames, which could otherwise use up your GitHub rate limit. The CLI, `curl` and agents don't send that header and are answered as before. The board's page allows only its own script and can't be framed by other sites.

`/api/events` options: `since=<cursor>`, `boot=<id>`, `pr=<url or owner/repo#n>`, `kind=ready,ci_failed`. Each response has `cursor` and `boot`: pass them back to get only newer events. When the server restarts it gets a new `boot` and the cursor starts over.

`/api/wait` options:

- `pr`: the PR to watch.
- `until`: `ready`, `approved`, `ci`, `comment` or `merged`.
- `timeout`: defaults to `10m`, at most `1h`.
- `author`, `since`: narrow `comment` waits.
- `head`: keep waiting until GitHub reports this commit.

It re-fetches the PR after every poll and returns `outcome` `met`, `failed` (with a `reason` such as `ci_failed`, `changes_requested`, `conflicts` or `closed`), `timeout` or `error`.

## CLI for agents

The same binary talks to a running server and prints JSON:

```sh
pr-view wait <pr> --until ready|approved|ci|comment|merged [--timeout 30m] [--author baz] [--since <iso>] [--head <sha>]
pr-view status <pr> [--checks all]
pr-view comments <pr> [--since <iso>] [--author baz] [--all]
pr-view events [<pr>] [--since <cursor> --boot <id>] [--kind ready,ci_failed]
pr-view prs [--role mine|reviewing|team]
pr-view add <pr>
pr-view defer <pr> [--days 3]
pr-view undefer <pr>
pr-view settings [set <key>=<value>... | unset <key>...]
```

`wait` exits with 0 when the condition is met, 1 when it no longer can be, 2 on timeout and 3 on errors. Long waits are split into several requests of up to 4 minutes, because Node's `fetch` gives up when response headers take more than 5 minutes. Set `$PR_VIEW_URL` or `-p` to reach a server on another port.

## Tests

```sh
npm test
```

## Adding a feature

Put any new feature that is more than the basic board behind a feature flag, so each person can turn it off in their settings. That includes features that:

- add buttons, panels or columns
- write to GitHub or anywhere else
- start processes
- need extra setup, such as a CLI, a token permission or a local path

Fixes and small changes to how cards look don't need one.

1. Add an entry to `FEATURES` in `src/settings.mjs`: `key`, `label`, a one-line `description` and a `default`. The default is `false` when the feature writes to GitHub, starts processes or needs setup that not everyone has. The settings page and `pr-view settings` list it automatically.
2. Check `enabled(config, "<key>")` wherever the feature appears: when rendering, in its API routes (refuse with a 403 that names the flag) and in any background work. `enabled` throws on a key that is not in `FEATURES`, so a typo fails at once.
3. If the feature has its own settings, add their keys to `KNOWN_KEYS` and check them in `validateSettings`. Add fields for them on the settings page (`src/settings-page.mjs`) when people will want to change them by hand.
4. Add a row to the [Features](#features) table and a test that the feature disappears when it is off.

When the feature is off, it must not show and must not fail. If it is on but something it needs is missing, such as a CLI that is not installed, only the feature's own button should report that.

## License

[MIT](LICENSE)
