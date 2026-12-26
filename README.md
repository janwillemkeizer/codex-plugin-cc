# Codex adversarial review for Claude Code

A fork of [openai/codex-plugin-cc](https://github.com/openai/codex-plugin-cc), cut down to one thing:
asking Codex for an adversarial review from Claude Code.

It runs on macOS and Linux and needs Node.js 18.18 or later, the Codex CLI
(`npm install -g @openai/codex`, then `codex login`) and git.

## What it does

`/codex:adversarial-review` asks Codex to challenge the current change: the chosen design, the
assumptions it rests on and the ways it can fail. It is read-only.

```bash
/codex:adversarial-review
/codex:adversarial-review --base main
/codex:adversarial-review --scope working-tree look for race conditions
/codex:adversarial-review --background
```

A script or hook calls the companion directly:

```bash
node plugins/codex/scripts/codex-companion.mjs adversarial-review --json --base origin/main "focus text"
```

| Option | Meaning |
|---|---|
| `--base <ref>` | Review the branch against this ref. |
| `--scope auto\|working-tree\|branch` | What to review. `auto` takes the working tree when it has changes and the branch otherwise. |
| `--model <model>` | The Codex model for this review. |
| `--cwd <dir>` | The repository to review. |
| `--json` | Print the payload as JSON. `result` holds `verdict` (`approve` or `needs-attention`), `summary`, `findings` and `next_steps`; `usageLimitReached` tells whether Codex had no usage left. |

`--wait` and `--background` are accepted and change nothing in the companion: the review runs in
the process that was started.

## How it runs

Each review starts a `codex app-server` of its own as a child process and stops it when the review
ends. Nothing runs between reviews and nothing is stored: no broker, no background jobs, no hooks.

The review prompt is `plugins/codex/prompts/adversarial-review.md`; the shape of the answer is
`plugins/codex/schemas/review-output.schema.json`.

## Usage limit

Before a review starts, the companion asks Codex whether the account has usage left. When Codex
answers that it has none and there are no credits to fall back on, the companion exits 1 without
starting a thread; with the real CLI that answer is there in about a second. An answer that is
unknown or cannot be read lets the review start.

A limit that is reached during the review ends it at once as well, like any other error Codex does
not retry. In both cases `usageLimitReached` is `true` in the JSON payload, `parseError` holds a
message with the words "usage limit" and the maintenance lookups are not waited for.

## Maintenance

The plugin depends on three things outside this repository. A review reads them at most once per
seven days and prints a notice under its result (in the `maintenance` field with `--json`) while
one of them is ahead:

- the Codex CLI: the installed version against the newest on npm;
- this plugin: the installed version against the one on this fork's `main`;
- upstream: the newest commit of `openai/codex-plugin-cc` against the one this fork last reviewed.

`plugins/codex/maintenance.json` holds the sources, the interval and `upstream.reviewedSha`. After
reading what upstream changed, set that field to the new commit. `CODEX_PLUGIN_MAINTENANCE=off`
switches the check off. A source that cannot be reached is read again at the next review and never
fails the review.

The workflow in `.github/workflows/ci.yml` runs on every push and once a week. It installs the
newest Codex CLI, runs the tests and type-checks the three app-server requests the plugin sends
against the protocol types that CLI generates, so a breaking change in the CLI turns the weekly run
red. Dependabot proposes updates for the two development dependencies and the workflow's actions.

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
npm test          # node --test, with a fake Codex CLI
npm run build     # type-check against the installed Codex CLI
npm run bump-version -- <version>
```

## License

Apache-2.0, as upstream. This fork removes the rescue, task, transfer, status, result, cancel and
setup commands, the plain review, the shared broker, the hooks and Windows support, and adds the
maintenance check.
