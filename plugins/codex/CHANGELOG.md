# Changelog

## 2.9.0

- The review looks for serious mistakes: what a user meets in normal use, what damages stored data and what gives someone access they should not have. Each finding starts with the steps that lead to it.
- Rare cases, two people acting at the same moment, small flaws and missing tests or logging are left out; no findings is a good outcome.
- Codex goes through every behavior the change alters before it answers, and reports every finding that meets the bar. It was told to prefer one strong finding over several weak ones.

## 2.8.1

- A command that a Codex rule allows cannot write during a review any more; 2.8.0 named this as the way that was left.
- Commands of a review cannot read `auth.json`, the login of Codex.
- A Codex that does not take over the read-only permissions of the review ends it before it starts.

## 2.8.0

- A review runs without the MCP servers, apps and plugins in the settings of Codex, also in its subagents. A tool that those settings approve beforehand, such as one that commits to GitHub, could write during a review.
- No review starts those servers any more. With one set of settings that saves 6 processes and 564 MB per review.
- The README names what can still run outside the sandbox: a command that a Codex rule allows.

## 2.7.0

- The target of a review names what it leaves out: `branch diff against main (without 2 uncommitted files)`, or `working tree diff (without 3 commits since origin/main)` when no scope was given.
- In a review of a branch, Codex is told that files on disk hold uncommitted changes, and how to read the committed ones.

## 2.6.2

- An answer in JSON that is no review ends with exit status 1, as the README says; with `--json` its `result` is null and `parseError` names the missing part.
- A subagent that Codex gives another model does not change the model the review names.

## 2.6.1

- A question that Codex asks without waiting for the answer does not end the review; it was taken for the review, which then failed.

## 2.6.0

- A Codex that is not logged in ends the review before it starts, with the command that logs in.
- A `--base` that git does not know is named with git's own reason, without the options the plugin passes.

## 2.5.1

- A Codex that cannot start ends the review at once; its process stayed, and the review waited for it.
- A turn that is broken off gives the reason Codex names, and a failed review reads "Codex gave no review" with that reason.
- A commit made while Codex reads a large branch is no part of the review.
- An unknown option before the focus text is refused; it went to Codex as text. A focus text that starts with a dash goes after `--`.
- A new file with code blocks of its own stays within its block in the prompt.
- Reviews in several repositories at once never read a half-written maintenance state.
- A change of many files is collected faster: 150 ms instead of 240 ms for 400 files.

## 2.5.0

- `--effort` sets the reasoning effort for one review; it ended up in the focus text.
- The review names the model and the effort it was done with, also as `codex.model` and `codex.effort` with `--json`.
- An answer that is no review gives exit status 1; it gave 0.
- A note of Codex after its answer no longer takes the place of that answer.
- The progress lines stay out of the review that Claude Code shows.
- A maintenance check with a date in the future, from a clock that was wrong, no longer holds updates back.

## 2.4.0

- Without `--base` the branch is reviewed against the default branch of `origin`, not the local one, so commits on `main` that are not pushed are reviewed.
- An empty change is refused with exit status 1; it went to Codex and could come back as an approval.
- Each finding shows how sure Codex is of it.
- A change that is too large to send along comes with the exact `git diff` command; Codex could read another range.
- A worktree or another repository inside this one no longer hides the branch.
- A review started in a subdirectory sees new files in the whole repository.
- Codex is told to read a new file that is too large to send along.
- A changed image is named in the prompt; its bytes no longer fill it.
- Thousands of changed files no longer make the prompt longer than Codex accepts.
- The colours of git stay out of the prompt.
- Codex gets half a second to stop, and what it writes last is in the error or the payload.
- The progress names a subagent whose thread starts right after the turn.
- A review that cannot start ends at once, also when the maintenance sources are slow.
- A `--cwd` that is no folder and a base without a commit in common, as in a shallow clone, get an error that says so.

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
