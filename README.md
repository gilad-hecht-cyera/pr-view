# PReView

A live board of the GitHub PRs you author and the ones you review.

## How it works

A small Node server (no dependencies) polls GitHub's GraphQL API in the background, every 60 seconds by default. Page loads render from the cached data, so they are instant. Open tabs subscribe to `/events` (server-sent events) and swap in new content when the data changes, without a full reload.

## Usage

Needs Node 20+ and a token from `$GITHUB_TOKEN`, `$GH_TOKEN`, or `gh auth token`.

```sh
npm start                      # http://localhost:7878
scripts/launchd.sh install     # keep it running in the background (PR_VIEW_PORT=7878)
scripts/launchd.sh restart     # after pulling changes
scripts/launchd.sh uninstall
```

Logs go to `~/Library/Logs/pr-view.log` when run by launchd. Press `r` or the ↻ button to refresh now.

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

**Team queue** (collapsed) lists PRs requested from one of your teams but not from you.

On each card:

- Avatars are ringed by review state: green ✓ approved, red ± changes, grey … commented, dashed amber ? requested. Bots are small and grey.
- Hover an avatar to see who it is and when they reviewed.
- A coloured dot shows CI state. Stacked PRs show `⤷ on #N`.
- Click the PR number or the Jira key to copy it (dashed outline and ⧉ on hover, a toast when copied). The `#` is not copied. Clicking anywhere else on the card opens the PR (↗ on hover).
- Each PR opens in a tab named after it, so clicking the same PR again switches to that tab instead of opening a new one. This only works for tabs opened from the board: browsers do not let pages see other tabs.

## Config

`config.json`:

| Key              | Meaning                                                        |
|------------------|----------------------------------------------------------------|
| `lanes`          | `{ name, color?, branch?, label?, base? }`, first match wins  |
| `defaultLane`    | Lane for PRs that match nothing                                |
| `hideLabels`     | Label names to leave off cards                                 |
| `jiraBaseUrl`    | e.g. `https://acme.atlassian.net`, adds a ↗ link next to keys  |
| `extraQualifiers`| Appended to every search, e.g. `org:acme`                      |
| `pollSeconds`    | How often the server polls GitHub                              |

`branch`, `label` and `base` are substring matches against the head branch, an exact label name, and the base branch.

## Tests

```sh
npm test
```
