# Codex adversarial review for Claude Code

A fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), cut down to one thing:
asking Codex for an adversarial review from Claude Code.

It runs on macOS and Linux and needs Node.js 20.3 or later, the Codex CLI
(`npm install -g @openai/codex`, then `codex login`) and git.

## What it does

`/codex:adversarial-review` asks Codex to protect against serious mistakes in the current change. It
reports what a user meets in normal use, what damages stored data and what gives someone access they
should not have, each with the steps that lead to it. Rare cases and small flaws are left out, and no
findings is a good outcome. It is read-only.

```bash
/codex:adversarial-review
/codex:adversarial-review --base main
/codex:adversarial-review --scope working-tree look for race conditions
/codex:adversarial-review --effort high --background
```

A script or hook calls the companion directly:

```bash
node plugins/codex/scripts/codex-companion.mjs adversarial-review --json --base origin/main "focus text"
```

| Option | Meaning |
|---|---|
| `--base <ref>` | Review the branch against this ref. Without it that is the default branch of `origin` as last fetched, or the local one when `origin` has none. |
| `--scope auto\|working-tree\|branch` | What to review. `auto` takes the working tree when it has changes and the branch otherwise. A review of the branch leaves out uncommitted files, and `auto` on a working tree leaves out the commits of the branch: the review says how many. |
| `--model <model>` | The Codex model for this review. |
| `--effort <effort>` | The reasoning effort for this review, such as `low`, `medium` or `high`; the model decides which it knows. Without it Codex uses `model_reasoning_effort` of its own configuration. |
| `--cwd <dir>` | The repository to review. |
| `--json` | Print the payload as JSON. `result` holds `verdict` (`approve` or `needs-attention`), `summary`, `findings` and `next_steps`; `usageLimitReached` tells whether Codex had no usage left; `codex.model` and `codex.effort` name what did the review. |

An unknown option before the focus text is refused; among its words it is part of the text. A focus text
that starts with a dash goes after `--`.

With `--arguments-from-stdin` as its only argument the companion reads the options and the focus text
from stdin. The slash command uses it, so a backtick, a `$` or a quote in the focus text reaches Codex
and not the shell.

`--wait` and `--background` are accepted and change nothing in the companion: the review runs in
the process that was started.

The exit status is 0 when there is a review, whatever its verdict, and 1 when there is none: nothing to
review, no usage left, an answer that is no review, or an error. When the review could not start, or
Codex itself stopped halfway, the reason stands on stderr and there is no output. Otherwise it stands in
the output, with `--json` as `parseError`.

## What Codex gets

- **The diff:** in the prompt when at most two files changed and it is at most 256 KiB. Otherwise Codex
  gets the list of files and the exact `git diff` command, and reads the diff itself.
- **New files that are not staged:** their content, up to 24 KiB per file and 256 KiB in total. Codex is
  told to read the rest itself. A symlink is sent as the path it points to and a binary file only by name.
- **Not part of the change:** what git ignores, and another repository or worktree inside this one.

## How it runs

Each review starts a `codex app-server` of its own as a child process and stops it when the review
ends. Nothing runs between reviews: no broker, no background jobs, no hooks. No review is stored; the
maintenance check below keeps its last answers in `~/.cache/codex-plugin-cc/maintenance.json`.

Codex uses your own settings, such as the model and the reasoning effort, but without MCP servers, apps
and plugins. Their tools run outside the read-only sandbox, and a tool that your settings approve
beforehand could change something during a review.

The review runs with permissions of its own: commands can read and not write, also when a Codex rule
allows them (`~/.codex/rules`, or `.codex/rules` in a repository you trust), and they cannot read
`auth.json`, the login of Codex. A Codex that does not take over these permissions gets no review to do.

The review prompt is `plugins/codex/prompts/adversarial-review.md`; the shape of the answer is
`plugins/codex/schemas/review-output.schema.json`.

## Usage limit

Before a review starts, the companion asks Codex whether the account has usage left. When Codex
answers that it has none and there are no credits to fall back on, the companion exits 1 without
starting a thread; with the real CLI that answer is there in about a second. An answer that is
unknown or cannot be read, or that is not there within three seconds, lets the review start, unless
Codex is not logged in: then the companion exits 1 and says to run `codex login`.

A limit that is reached during the review ends it at once as well, like any other error Codex does
not retry. In both cases `usageLimitReached` is `true` in the JSON payload, `parseError` holds a
message with the words "usage limit" and the maintenance lookups are not waited for. What Codex
wrote before the error stands in `rawOutput` and is not read as the review.

## Maintenance

The plugin depends on three things outside this repository. A review looks them up at most once
per seven days and compares them with what is installed at every review:

| What | Compared | When it is behind |
|---|---|---|
| Codex CLI | the installed version against the newest on npm | the review runs `codexCli.update` and reads the version again |
| This plugin | the installed version against the one on this fork's `main` | the review runs `plugin.update`; an open Claude Code session loads the new version after a restart |
| Upstream | the newest commit of `openai/codex-plugin-cc` against `upstream.reviewedSha` | the review gives the order to carry out "When upstream moves" below |

The review prints its result first and then carries out the updates. With `--json` it carries them
out first, because the payload holds their notices. Each update ends in a notice under the result
(in the `maintenance` field with `--json`): what was updated, which command failed with which exit
status, or what is left to do. A failed update never changes the review's result or
exit status. It is not run again until the next lookup, so a command that cannot succeed on this
machine runs once per seven days and not at every review.

An update starts only within `updateWithinSeconds` (300) after the review started. A review that
took longer names the command and leaves the update to the next review, so the caller's time limit
for the review is not spent on an install. An update gets 120 seconds; one that runs out of time is
stopped together with the programs it started. One review at a time runs updates, also over several
repositories: one that ends in the meantime says that another review is running them. A review that
ends on a usage limit runs none.

`plugins/codex/maintenance.json` holds the sources, the commands, the interval and
`upstream.reviewedSha`. `CODEX_PLUGIN_MAINTENANCE=notify` reports without running a command and
`CODEX_PLUGIN_MAINTENANCE=off` switches the check off. A source that cannot be reached is read
again at the next review.

The workflow in `.github/workflows/ci.yml` runs on every push to `main`, on every pull request and
once a week. It installs the newest Codex CLI, runs the tests and type-checks the app-server requests
the plugin sends against the protocol types that CLI generates, so a breaking change in the CLI turns
the weekly run red.
Dependabot proposes updates for the two development dependencies and the workflow's actions; an
update whose pull request passes that workflow is merged by it.

### When upstream moves

In a clone of this fork, with `upstream` pointing at `openai/codex-plugin-cc`:

1. `git fetch upstream` and read `git log <upstream.reviewedSha>..upstream/main`. The files this
   fork still shares with upstream are `plugins/codex/scripts/codex-companion.mjs`, the modules in
   `plugins/codex/scripts/lib/`, `plugins/codex/prompts/adversarial-review.md` and
   `plugins/codex/schemas/review-output.schema.json`; a change elsewhere matters only when it
   fixes the protocol or a security problem.
2. Port what applies, test first, and run `npm test` and `npm run build`.
3. Set `upstream.reviewedSha` in `plugins/codex/maintenance.json` to the upstream commit that was
   read, also when nothing was ported, add a line to `plugins/codex/CHANGELOG.md` and run
   `npm run bump-version -- <next version>`.
4. Push to `main`. The next review installs the new version.

## Install

```bash
claude plugin marketplace add janwillemkeizer/codex-plugin-cc
claude plugin install codex@openai-codex
```

The marketplace keeps the name `openai-codex` and the plugin the name `codex`, so scripts that look
for `~/.claude/plugins/cache/openai-codex/codex/<version>/scripts/codex-companion.mjs` keep working.

## Development

```bash
npm ci
npm test          # node --test, with a fake Codex CLI and with the installed one, its model in the test
npm run build     # type-check against the installed Codex CLI
npm run bump-version -- <version>
```

## License

Apache-2.0, as upstream. This fork removes the rescue, task, transfer, status, result, cancel and
setup commands, the plain review, the shared broker, the hooks and Windows support, and adds the
maintenance check.
