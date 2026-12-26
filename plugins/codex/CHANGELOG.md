# Changelog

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
