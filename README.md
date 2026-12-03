# pr-dash

A single-page board of the GitHub PRs you author and the ones you review. The page has no JavaScript: it is plain HTML and CSS, so you can keep it open from disk.

## Why there is a generator

A page with no JavaScript cannot call the GitHub API, and it should not hold your token anyway. So a small Node script (no dependencies) queries GitHub's GraphQL API and writes `dist/index.html`. The page reloads itself every 5 minutes with `<meta http-equiv="refresh">`. If something rebuilds the file in the background, the open tab stays current.

## Usage

Needs Node 20+ and a token from `$GITHUB_TOKEN`, `$GH_TOKEN`, or `gh auth token`.

```sh
npm run build                  # writes dist/index.html
open dist/index.html

npm run serve                  # or: live at http://localhost:7878, ?fresh skips the 30s cache

scripts/launchd.sh install     # rebuild every 5 min in the background (PR_DASH_INTERVAL=seconds)
scripts/launchd.sh uninstall
```

## What you see

**Mine** is split into lanes, each with four columns:

| Column    | Rule                                                          |
|-----------|---------------------------------------------------------------|
| Draft     | The PR is a draft                                             |
| Needs you | Changes requested, or unresolved review threads               |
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
- Click the PR number or the Jira key once to select all of it, then press ⌘C. The `#` is not copied. Clicking anywhere else on the card opens the PR.

## Config

`config.json`:

| Key              | Meaning                                                        |
|------------------|----------------------------------------------------------------|
| `lanes`          | `{ name, color?, branch?, label?, base? }`, first match wins  |
| `defaultLane`    | Lane for PRs that match nothing                                |
| `hideLabels`     | Label names to leave off cards                                 |
| `jiraBaseUrl`    | e.g. `https://acme.atlassian.net`, adds a ↗ link next to keys  |
| `extraQualifiers`| Appended to every search, e.g. `org:acme`                      |
| `refreshSeconds` | Meta refresh interval, `0` turns it off                        |

`branch`, `label` and `base` are substring matches against the head branch, an exact label name, and the base branch.

## Tests

```sh
npm test
```
