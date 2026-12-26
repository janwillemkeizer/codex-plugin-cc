# Changelog

## 2.3.0

- The shell no longer runs what stands in the focus text: `/codex:adversarial-review` passes it through stdin (`--arguments-from-stdin`).
- An apostrophe in the focus text no longer hides the options after it, and `--base=a=b` keeps its whole value.
- A new symlink is sent to Codex as the path it points to, not as the content of that file.
- New files with an accent or a quote in their name are part of the review.
- The content of new files is sent along up to 256 KiB in total; Codex reads the rest itself.
- A Codex that stops while it is asked for the usage fails the review; it ended with status 0 and no output.
- A Codex that stops while it gets the prompt gives its exit as the reason, and one that ignores the stop signal is killed after two seconds.
- A spend limit of the gateway counts as a usage limit.
- Two reviews at once, in two repositories, no longer both update the Codex CLI, and the one beside a running update no longer names the command to run.
- The text of a crash is no longer read as the version of the Codex CLI.

## 2.2.1

- An update that failed is not run again until the next lookup.
- Updates start only within `updateWithinSeconds` after the review started; a longer review names the command.
- An update that runs out of time is stopped together with the programs it started.
- A review starts when Codex does not answer the usage question within three seconds.
- A usage limit after Codex wrote a note gives the usage-limit message, not a JSON parse error.
- A Codex CLI whose version cannot be read after its update is reported and the other updates go on.
- Node.js 20.3 or later is needed.

## 2.2.0

- A review carries out the maintenance it finds: it updates the Codex CLI and this plugin and reports what it did.
- `CODEX_PLUGIN_MAINTENANCE=notify` reports without running a command.

## 2.1.0

- A review returns at once when Codex has no usage left: it asks Codex before it starts a thread.
- An error Codex does not retry ends the review without waiting for the turn to complete.
- The JSON payload has `usageLimitReached`.

## 2.0.0

- Only the adversarial review is left: the other commands, the hooks, the agent and the skills are gone.
- Each review runs a `codex app-server` of its own; the shared broker is gone, so no process outlives a review.
- A review fails with an error when its app-server exits before the turn completes.
- A review reports when the Codex CLI, this plugin or the upstream repository has moved.
- Windows is no longer supported.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
