# Changelog

## 2.0.0

- Only the adversarial review is left: the other commands, the hooks, the agent and the skills are gone.
- Each review runs a `codex app-server` of its own; the shared broker is gone, so no process outlives a review.
- A review fails with an error when its app-server exits before the turn completes.
- A review reports when the Codex CLI, this plugin or the upstream repository has moved.
- Windows is no longer supported.

## 1.0.0

- Initial version of the Codex plugin for Claude Code
