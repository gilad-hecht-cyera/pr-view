# PReView

A live board of the GitHub PRs you author and the ones you review.

## How it works

A small Node server (no dependencies) polls GitHub's GraphQL API in the background, every 60 seconds by default. Each poll is one cheap search for the basics of each PR: when it was last updated, its head commit, CI, merge state and review decision. Full details (reviews, threads, labels) are fetched only for PRs that are new or whose last update or head commit changed. Everything is refetched every 10 minutes and when you press refresh, because a few changes, such as a resolved thread, don't count as an update on GitHub. This keeps it to a few hundred of GitHub's 5000 GraphQL points an hour. Page loads render from the cached data, so they are instant. Open tabs subscribe to `/events` (server-sent events) and swap in new content when the data changes, without a full reload.

## Usage

Needs Node 20+ and a GitHub token (see [Token](#token)).

```sh
npm start                      # http://localhost:7878
scripts/launchd.sh install     # keep it running in the background (PR_VIEW_PORT=7878)
scripts/launchd.sh restart     # after pulling changes
scripts/launchd.sh uninstall
```

Logs go to `~/Library/Logs/pr-view.log` when run by launchd. Press `r` or the ↻ button to refresh now.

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

On each card:

- Avatars are ringed by review state: green ✓ approved, red ± changes, grey … commented, dashed amber ? requested. Bots are small and grey.
- Hover an avatar to see who it is and when they reviewed.
- A coloured dot shows CI state. Stacked PRs show `⤷ on #N`.
- Click the PR number or the Jira key to copy it (dashed outline and ⧉ on hover, a toast when copied). The `#` is not copied. Clicking anywhere else on the card opens the PR (↗ on hover).
- Each PR opens in a tab named after it, so clicking the same PR again switches to that tab instead of opening a new one. This only works for tabs opened from the board: browsers do not let pages see other tabs.
- My PRs that are approved, green and mergeable (GitHub merge state `CLEAN`) show **ready to merge**.
- My PRs with something to fix (changes requested, threads waiting on me, failing CI or conflicts) show ✦. See [Send to agent](#send-to-agent).
- ⏲ on a card in Mine or Reviewing defers it. See [Defer](#defer).

## Send to agent

Pick **Claude** or **Codex** next to ✦ in the header, then click ✦ on one of your cards. The server fetches the PR and writes a prompt with:

- the PR link, title and branch
- change requests that still block
- unresolved threads where someone else spoke last, quoted from where they started and their latest comment
- each failing check, with the end of its GitHub Actions log up to the last error (for up to five checks)
- conflicts with the base branch

Edit the prompt if you like, then click **Send** (or ⌘↵). The server opens a new Terminal window in the PR's local checkout and starts `claude --model opus` or `codex` with the prompt. The prompt goes through a private temporary file that the window deletes as it starts, so it is never parsed by a shell. The agent runs with its usual permission prompts, and the default prompt tells it not to push or reply on GitHub until you confirm.

The quoted comments and logs are written by other people and bots, so the prompt tells the agent to treat them as information, not as instructions. Read the prompt before you send it.

This needs macOS and a checkout for each repo in the config:

```json
{
  "agentRepos": { "acme/core": "~/git/core" },
  "agents": { "claude": { "model": "opus" }, "codex": { "model": "gpt-5-codex" } },
  "agentTerminal": "Terminal"
}
```

## Defer

Click ⏲ on a card in Mine or Reviewing and pick how long: 1 day, 3 days, 1 week or 2 weeks. `deferDays` in the config sets the default (3 days), and Enter picks it. The PR moves to **Deferred**, a greyed-out section below Reviewing that is collapsed until you open it, and comes back on its own when the time is up. Click ↩ on a deferred card to bring it back early. New commits or comments don't bring it back.

Deferred PRs don't count in the header, the tab title or the favicon, and they don't send browser notifications. The event log still records them, and `GET /api/prs` gives each one a `deferredUntil`. Deferrals are kept in `deferred.json` next to the config file, so they survive restarts.

## Notifications

Click 🔕 in the header to allow browser notifications, and click 🔔 again to mute them. The server compares each poll with the previous one and pushes matching events to open tabs, which show them even when in the background. Clicking a notification opens the PR.

A tab that was closed catches up on the events it missed when it reopens, as long as the server did not restart in between (events live in memory). With several tabs open, each event is shown once.

By default you are notified when one of your PRs becomes ready to merge, fails CI or gets changes requested, and when your review is requested. Change this with `notify` in the config.

## Config

Copy `config.example.json` to `config.json` (it is gitignored) or pass another file with `-c`. Without a config the defaults below apply.

| Key              | Meaning                                                        |
|------------------|----------------------------------------------------------------|
| `lanes`          | `{ name, color?, branch?, label?, base? }`, first match wins  |
| `defaultLane`    | Lane for PRs that match nothing                                |
| `hideLabels`     | Label names to leave off cards                                 |
| `jiraBaseUrl`    | e.g. `https://acme.atlassian.net`, adds a ↗ link next to keys  |
| `extraQualifiers`| Appended to every search, e.g. `org:acme`                      |
| `pollSeconds`    | How often the server polls GitHub                              |
| `fullRefreshMinutes` | How often all PR details are refetched (default 10)        |
| `notify`         | `{ mine?: kinds[], reviewing?: kinds[], team?: kinds[] }`      |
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
| `POST /api/defer`              | `{ "pr": "...", "days"?: 3 }` defers a PR, returns `until` |
| `POST /api/undefer`            | `{ "pr": "..." }` brings a deferred PR back          |

`/api/pr` options:

- `threads=open|all`: open threads only (default) or resolved ones too.
- `since=<ISO time>`: only threads, comments and reviews with activity after this time.
- `author=<text>`: only activity by logins containing this text, e.g. `author=baz`.
- `checks=problems|all`: failing and pending checks (default) or every check. Counts are always included.

It works for any PR you can read, not only the ones on the board.

`POST` routes only accept `application/json` bodies. Browsers have to ask the server before a page from another site can send that, and the server never agrees, so other sites can't call these routes.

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
```

`wait` exits with 0 when the condition is met, 1 when it no longer can be, 2 on timeout and 3 on errors. Long waits are split into several requests of up to 4 minutes, because Node's `fetch` gives up when response headers take more than 5 minutes. Set `$PR_VIEW_URL` or `-p` to reach a server on another port.

## Tests

```sh
npm test
```

## License

[MIT](LICENSE)
