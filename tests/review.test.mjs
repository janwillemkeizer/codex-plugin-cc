import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeGitRepo, makeTempDir, processesMentioning, run, waitFor } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");

function makeRepoWithChange(behavior) {
  const repo = makeGitRepo({ "src/app.js": "export const value = items[0];\n" });
  const binDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = items[0].id;\n");
  const env = buildEnv(binDir);
  // A review that hangs fails its test: without a limit it would hold up the whole run.
  const review = (...args) => run("node", [SCRIPT, "adversarial-review", ...args], { cwd: repo, env, timeout: 10000 });
  return { repo, binDir, env, review };
}

// What the stand-in for Codex recorded.
function fakeState(binDir) {
  return JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
}

test("adversarial review renders the structured findings", () => {
  const { review } = makeRepoWithChange();

  const result = review();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /# Codex Adversarial Review/);
  assert.match(result.stdout, /Verdict: needs-attention/);
  assert.match(result.stdout, /\[high, confidence 0\.87\] Missing empty-state guard \(src\/app\.js:4-6\)/);
  assert.match(result.stdout, /Recommendation: Handle empty collections before indexing\./);
  assert.match(result.stdout, /Add an empty-state test\./);
});

test("adversarial review --json prints the payload with the parsed result", () => {
  const { review } = makeRepoWithChange();

  const result = review("--wait", "--json", "--scope", "working-tree");

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.review, "Adversarial Review");
  assert.deepEqual(payload.target, { mode: "working-tree", label: "working tree diff", explicit: true });
  assert.equal(payload.parseError, null);
  assert.deepEqual(payload.result, {
    verdict: "needs-attention",
    summary: "One adversarial concern surfaced.",
    findings: [
      {
        severity: "high",
        title: "Missing empty-state guard",
        body: "The change assumes data is always present.",
        file: "src/app.js",
        line_start: 4,
        line_end: 6,
        confidence: 0.87,
        recommendation: "Handle empty collections before indexing."
      }
    ],
    next_steps: ["Add an empty-state test."]
  });
  assert.deepEqual(payload.maintenance, []);
});

test("adversarial review --json reports a clean approval", () => {
  const { review } = makeRepoWithChange("adversarial-clean");

  const result = review("--json");

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).result, {
    verdict: "approve",
    summary: "No material issues found.",
    findings: [],
    next_steps: []
  });
});

test("adversarial review reads its arguments from stdin, with everything a shell would act on", () => {
  const { repo, binDir, env } = makeRepoWithChange();
  const focus = "is `date` or $HOME safe, and \"$(id)\"? don't guess";

  const result = run("node", [SCRIPT, "adversarial-review", "--arguments-from-stdin"], {
    cwd: repo,
    env,
    input: `--model spark ${focus}\n`
  });

  assert.equal(result.status, 0, result.stderr);
  const { model, prompt } = fakeState(binDir).lastTurnStart;
  assert.equal(model, "spark");
  assert.ok(prompt.includes("User focus: is `date` or $HOME safe, and \"$(id)\"? don't guess\n"), prompt);
});

test("adversarial review accepts its arguments as one quoted string", () => {
  const { repo, binDir, review } = makeRepoWithChange();
  run("git", ["checkout", "-q", "-b", "feature"], { cwd: repo });
  run("git", ["commit", "-qam", "change"], { cwd: repo });

  const result = review("--base main check the retry design");

  assert.equal(result.status, 0, result.stderr);
  const state = fakeState(binDir);
  assert.match(state.lastTurnStart.prompt, /User focus: check the retry design/);
  assert.match(state.lastTurnStart.prompt, /branch diff against main/i);
});

test("adversarial review passes the change, the focus text, the model and the shape of the answer to Codex", () => {
  const { binDir, review } = makeRepoWithChange();

  const result = review("--model", "gpt-test", "look", "for", "race", "conditions");

  assert.equal(result.status, 0, result.stderr);
  const state = fakeState(binDir);
  assert.match(state.lastTurnStart.prompt, /Target: working tree diff/);
  assert.match(state.lastTurnStart.prompt, /User focus: look for race conditions/);
  assert.match(state.lastTurnStart.prompt, /primary evidence/);
  assert.match(state.lastTurnStart.prompt, /\+export const value = items\[0\]\.id;/);
  assert.equal(state.lastTurnStart.model, "gpt-test");
  const schema = path.join(ROOT, "plugins", "codex", "schemas", "review-output.schema.json");
  assert.deepEqual(state.lastTurnStart.outputSchema, JSON.parse(fs.readFileSync(schema, "utf8")));
});

test("adversarial review rejects a staged-only scope", () => {
  const { review } = makeRepoWithChange();

  const result = review("--scope", "staged");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review shows the reasoning summary Codex returns", () => {
  const { review } = makeRepoWithChange("with-reasoning");

  const result = review();

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reasoning:/);
  assert.match(result.stdout, /Inspected the prompt, gathered evidence, and checked the highest-risk paths first\./);
});

test("adversarial review reports progress on stderr, and not with --json", () => {
  const { review } = makeRepoWithChange();

  const plain = review();
  const json = review("--json");

  assert.equal(
    plain.stderr,
    "[codex] Starting Codex review thread.\n[codex] Thread ready (thr_1).\n[codex] Turn started (turn_1).\n[codex] Turn completed.\n"
  );
  assert.equal(json.stderr, "");
});

for (const [subject, behavior, lines] of [
  [
    "each tool Codex uses",
    "uses-tools",
    [
      "Running command: git diff --stat",
      `Command failed: ${"x".repeat(93)}... (exit 0)`,
      `Command declined: ${"y".repeat(96)} (exit ?)`,
      "Calling docs/search.",
      "Tool docs/search completed.",
      "Running tool: look.",
      "Tool look completed.",
      "Searching: node epipe",
      "Turn completed."
    ]
  ],
  [
    "a subagent by its name",
    "with-subagent",
    [
      "Starting subagent design-challenger via collaboration tool: wait.",
      "Turn started (turn_2).",
      "Subagent design-challenger completed.",
      "Turn completed."
    ]
  ],
  [
    "that the end of the turn is inferred",
    "with-subagent-no-main-turn-completed",
    [
      "Starting subagent design-challenger via collaboration tool: wait.",
      "Turn started (turn_2).",
      "Subagent design-challenger completed.",
      "Turn completion inferred after the main thread finished and subagent work drained."
    ]
  ]
]) {
  test(`the progress names ${subject}`, () => {
    const { review } = makeRepoWithChange(behavior);

    const { stderr } = review();

    const [, afterStart] = stderr.split("[codex] Turn started (turn_1).\n");
    assert.deepEqual(afterStart.trimEnd().split("\n"), lines.map((line) => `[codex] ${line}`));
  });
}

test("Codex may only read, asks for no permission and keeps no record of the review", () => {
  const { repo, binDir, review } = makeRepoWithChange();

  review("--json");

  assert.deepEqual(fakeState(binDir).lastThreadStart, {
    cwd: fs.realpathSync(repo),
    model: null,
    approvalPolicy: "never",
    sandbox: "read-only",
    serviceName: "claude_code_codex_plugin",
    ephemeral: true
  });
});

test("Codex gets the time to stop in good order", () => {
  const { review } = makeRepoWithChange("stops-slowly");

  const result = review("--json");

  assert.equal(JSON.parse(result.stdout).codex.stderr, "Stopped in good order.");
});

test("what Codex writes to stderr is in the payload, without its warning about the PATH", () => {
  const { review } = makeRepoWithChange("uses-tools");

  const result = review("--json");

  assert.equal(JSON.parse(result.stdout).codex.stderr, "A note of Codex.");
});

test("adversarial review fails outside a git repository", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: dir, env: buildEnv(binDir) });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /must run inside a Git repository/);
});

test("adversarial review exits 1 with Codex's error when the turn fails", () => {
  const { review } = makeRepoWithChange("turn-fails");

  const json = review("--json");
  const plain = review();

  assert.equal(json.status, 1);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.result, null);
  assert.equal(payload.parseError, "stream disconnected");
  assert.equal(payload.usageLimitReached, false);
  assert.equal(payload.codex.status, 1);
  assert.equal(plain.status, 1);
  assert.match(plain.stdout, /\n\nCodex gave no review: stream disconnected\n/);
  assert.match(plain.stderr, /\[codex\] Codex error: stream disconnected/);
  assert.match(plain.stderr, /\[codex\] Turn failed\./);
});

test("a review returns at once when Codex has no usage left, without starting a thread", () => {
  const { binDir, review } = makeRepoWithChange("usage-exhausted");

  const json = review("--json");
  const plain = review();

  const message =
    "Codex usage limit reached: the account has no usage left (5 hour window 100% used, resets 2026-12-27T00:36:35.000Z). No review was started.";
  assert.equal(json.status, 1);
  const payload = JSON.parse(json.stdout);
  assert.equal(payload.usageLimitReached, true);
  assert.equal(payload.parseError, message);
  assert.equal(payload.result, null);
  assert.equal(payload.threadId, null);
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, `# Codex Adversarial Review\n\n${message}\n`);
  assert.equal(fakeState(binDir).nextThreadId, 1, "no thread was started");
  assert.equal(fakeState(binDir).lastTurnStart, null, "no turn was started");
});

for (const behavior of [
  "usage-exhausted-with-credits",
  "usage-exhausted-unlimited-credits",
  "usage-unknown",
  "usage-read-unsupported"
]) {
  test(`a review runs when the usage answer does not rule it out (${behavior})`, () => {
    const { review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.verdict, "needs-attention");
    assert.equal(payload.usageLimitReached, false);
  });
}

test("a review starts when Codex never answers the usage question", () => {
  const { review } = makeRepoWithChange("usage-read-hangs");

  const started = Date.now();
  const result = review("--json");
  const elapsed = Date.now() - started;

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.verdict, "needs-attention");
  assert.equal(payload.usageLimitReached, false);
  assert.ok(elapsed >= 3000 && elapsed < 6000, `waited ${elapsed} ms for the usage answer; the wait is 3000 ms`);
});

for (const [title, behavior, usageLimitReached, parseError, rawOutput] of [
  ["a usage limit", "usage-limit-mid-turn", true, "You've hit your usage limit. Try again at 1:36 AM.", ""],
  ["a usage limit after a note", "usage-limit-after-commentary", true, "You've hit your usage limit. Try again at 1:36 AM.", "Reading the diff first."],
  ["a spend limit of the project", "spend-limit-mid-turn", true, "Codex usage limit reached: The project budget is spent.", ""],
  ["a spend limit of the gateway", "gateway-limit-mid-turn", true, "Codex usage limit reached: The gateway budget is spent.", ""],
  ["another error", "fatal-error-mid-turn", false, "The model was not found.", ""]
]) {
  test(`${title} that Codex will not retry ends the review without waiting for the turn to complete`, () => {
    const { review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 1, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.deepEqual(
      [payload.usageLimitReached, payload.parseError, payload.rawOutput, payload.result],
      [usageLimitReached, parseError, rawOutput, null]
    );
  });
}

for (const [title, behavior] of [
  ["adversarial review completes when Codex uses a subagent", "with-subagent"],
  ["adversarial review completes when a subagent ends after the final answer", "with-late-subagent-message"],
  ["adversarial review completes when only the subagent's turn is reported as completed", "with-subagent-no-main-turn-completed"],
  ["adversarial review waits for a subagent that is slower than the main thread", "with-slow-subagent"],
  ["adversarial review waits for a call to a subagent that is still running", "with-pending-subagent-call"],
  ["messages of another thread or an earlier turn are not taken for the review", "beside-another-turn"],
  ["adversarial review ends when Codex closes its stderr before it exits", "closes-stderr-first"],
  ["a note after the answer does not take its place", "commentary-after-answer"],
  ["an error Codex retries does not end the review", "retried-error"],
  ["an error on a subagent's thread does not end the review", "subagent-error"]
]) {
  test(title, () => {
    const { review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).result.verdict, "needs-attention");
  });
}

test("adversarial review fails with what Codex wrote last when it crashes", () => {
  const { review } = makeRepoWithChange("dies-with-a-reason");

  const result = review("--json");

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "codex app-server exited unexpectedly (exit 3).\npanicked at core.rs\n");
});

test("a process that keeps the stderr of a crashed Codex open does not hold back the review", () => {
  const { review } = makeRepoWithChange("dies-with-a-reason-too-late");

  const started = Date.now();
  const result = review("--json");
  const elapsed = Date.now() - started;

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "codex app-server exited unexpectedly (exit 3).\n");
  assert.ok(elapsed < 3500, `returned after ${elapsed} ms; the process holds on for 4000 ms`);
});

for (const [behavior, reason] of [
  ["refuses-thread", /^The model gpt-old is not available\.\n$/],
  ["refuses-client", /^This client is too old\.\n$/],
  ["speaks-no-json", /^Failed to parse codex app-server JSONL: .*Welcome to Codex.*\n$/]
]) {
  test(`adversarial review ends with the reason when Codex cannot start: ${behavior}`, () => {
    const { binDir, review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 1);
    assert.match(result.stderr, reason);
    assert.equal(result.stdout, "");
    assert.deepEqual(processesMentioning(binDir), [], "the app-server is gone");
  });
}

test("adversarial review refuses what Codex asks permission for, and Codex goes on without it", () => {
  const { review } = makeRepoWithChange("asks-approval");

  const result = review("--json");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).result.verdict, "needs-attention");
});

for (const [moment, behavior] of [
  ["when it is asked for the usage", "dies-on-usage-question"],
  ["before the turn completes", "dies-mid-turn"]
]) {
  test(`adversarial review fails when the app-server exits ${moment}`, () => {
    const { review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 1);
    assert.equal(result.stderr, "codex app-server exited unexpectedly (exit 3).\n");
    assert.equal(result.stdout, "");
  });
}

test("adversarial review says that the app-server exited when it does so while the prompt is written", () => {
  const { repo, review } = makeRepoWithChange("dies-during-prompt");
  // Larger than the buffer of a pipe, so part of the prompt is still to be written.
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n".repeat(8000));

  const result = review("--json");

  assert.equal(result.status, 1);
  assert.equal(result.stderr, "codex app-server exited unexpectedly (exit 3).\n");
});

test("adversarial review leaves no process and no state behind", async () => {
  const { repo, binDir, env } = makeRepoWithChange();
  const pluginData = makeTempDir();

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], {
    cwd: repo,
    env: { ...env, CLAUDE_PLUGIN_DATA: pluginData }
  });

  assert.equal(result.status, 0, result.stderr);
  await waitFor(() => processesMentioning(binDir).length === 0, 3000);
  assert.deepEqual(processesMentioning(binDir), [], "no Codex process is left");
  assert.deepEqual(fs.readdirSync(pluginData), [], "nothing is written to the plugin data directory");
});

test("an app-server that does not stop when asked to is ended, and the review is printed", () => {
  const { binDir, review } = makeRepoWithChange("does-not-stop");

  const result = review("--json");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).result.verdict, "needs-attention");
  assert.deepEqual(processesMentioning(binDir), [], "no Codex process is left");
});

test("a review that is terminated stops its Codex app-server", async (t) => {
  const { repo, binDir, env } = makeRepoWithChange("never-completes");

  const companion = spawn("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
  t.after(() => companion.kill());
  const started = await waitFor(() => processesMentioning(binDir).some((line) => line.includes("app-server")));
  assert.ok(started, "the app-server has started");

  companion.kill("SIGTERM");
  const [status] = await once(companion, "exit");

  assert.notEqual(status, 0);
  await waitFor(() => processesMentioning(binDir).length === 0, 3000);
  assert.deepEqual(processesMentioning(binDir), [], "the app-server is gone");
});

for (const command of ["review", "task", "task-worker", "setup", "status", "result", "cancel", "transfer"]) {
  test(`the ${command} command is gone`, () => {
    const { repo, env, review } = makeRepoWithChange();

    const result = run("node", [SCRIPT, command], { cwd: repo, env });

    assert.equal(result.status, 1);
    assert.match(result.stderr, new RegExp(`Unknown subcommand: ${command}`));
    assert.match(result.stderr, /codex-companion\.mjs adversarial-review/);
    assert.equal(result.stdout, "");
  });
}

test("a review started in a subdirectory sees a new file elsewhere in the repository", () => {
  const { repo, binDir, env } = makeRepoWithChange();
  run("git", ["checkout", "-q", "--", "."], { cwd: repo });
  fs.writeFileSync(path.join(repo, "new-in-root.js"), "export const added = true;\n");

  const result = run("node", [SCRIPT, "adversarial-review", "--json"], { cwd: path.join(repo, "src"), env });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).target.mode, "working-tree");
  assert.match(fakeState(binDir).lastTurnStart.prompt, /### new-in-root\.js\n```\nexport const added/);
});

for (const [title, args, reason] of [
  ["a clean working tree", ["--scope", "working-tree"], "the working tree diff is empty"],
  ["a branch without commits of its own", [], "the branch diff against main is empty"]
]) {
  test(`${title} is not sent to Codex`, () => {
    const { repo, binDir, review } = makeRepoWithChange();
    run("git", ["checkout", "-q", "--", "."], { cwd: repo });

    const result = review(...args);

    assert.equal(result.status, 1);
    assert.equal(result.stderr, `Nothing to review: ${reason}.\n`);
    assert.equal(result.stdout, "");
    assert.ok(!fs.existsSync(path.join(binDir, "fake-codex-state.json")), "Codex was started");
  });
}

for (const [title, name] of [
  ["does not exist", "missing"],
  ["is a file", "src/app.js"]
]) {
  test(`a --cwd that ${title} is named in the error`, () => {
    const { repo, review } = makeRepoWithChange();

    const result = review("--cwd", name);

    assert.equal(result.status, 1);
    assert.equal(result.stderr, `${path.join(fs.realpathSync(repo), name)} is not a folder.\n`);
  });
}

for (const [title, args, effort] of [
  ["the effort for this review reaches Codex", ["--effort", "high"], "high"],
  ["without --effort Codex keeps the effort of its own configuration", [], null]
]) {
  test(title, () => {
    const { binDir, review } = makeRepoWithChange();

    const result = review(...args, "look", "closely");

    assert.equal(result.status, 0, result.stderr);
    const { lastTurnStart } = fakeState(binDir);
    assert.equal(lastTurnStart.effort, effort);
    assert.match(lastTurnStart.prompt, /User focus: look closely\n/);
  });
}

for (const [title, behavior, parseError, rawOutput] of [
  ["ends with a note and no answer", "only-commentary", /^Codex ended its turn without a review\.$/, "Reading the diff first."],
  ["is broken off", "turn-interrupted", /^The token budget is spent\.$/, "Reading the diff first."],
  ["is broken off without a reason", "turn-interrupted-silently", /^Codex ended its turn without a review\.$/, ""],
  ["answers in prose", "answers-in-prose", /is not valid JSON$/, "Looks good to me."]
]) {
  test(`a turn that ${title} is no review: exit status 1`, () => {
    const { review } = makeRepoWithChange(behavior);

    const json = review("--json");
    const plain = review();

    assert.equal(json.status, 1);
    const payload = JSON.parse(json.stdout);
    assert.equal(payload.result, null);
    assert.match(payload.parseError, parseError);
    assert.equal(payload.rawOutput, rawOutput);
    assert.equal(plain.status, 1);
    assert.ok(plain.stdout.includes(rawOutput), plain.stdout);
  });
}

for (const [title, behavior, args, model, effort] of [
  ["the ones Codex is configured with", undefined, [], "gpt-default", "low"],
  ["the ones asked for", undefined, ["--model", "gpt-test", "--effort", "high"], "gpt-test", "high"],
  ["the model Codex switched to", "other-model", [], "gpt-other", "low"]
]) {
  test(`the review names its model and effort: ${title}`, () => {
    const { review } = makeRepoWithChange(behavior);

    const json = review("--json", ...args);
    const plain = review(...args);

    const { codex } = JSON.parse(json.stdout);
    assert.deepEqual([codex.model, codex.effort], [model, effort]);
    assert.ok(plain.stdout.includes(`\nTarget: working tree diff\nModel: ${model}, effort ${effort}\nVerdict: `), plain.stdout);
  });
}

for (const [title, prepare] of [
  ["is not installed", (binDir) => fs.rmSync(path.join(binDir, "codex"))],
  ["has no app-server", (binDir) => installFakeCodex(binDir, "without-app-server")]
]) {
  test(`a Codex that ${title} is named with the command that installs it`, () => {
    const { repo, binDir, env } = makeRepoWithChange();
    prepare(binDir);
    // Nothing else is on the path, so the Codex of who runs the tests is not found.
    fs.symlinkSync(process.execPath, path.join(binDir, "node"));
    fs.symlinkSync(run("which", ["git"]).stdout.trim(), path.join(binDir, "git"));

    const result = run("node", [SCRIPT, "adversarial-review"], { cwd: repo, env: { ...env, PATH: binDir } });

    assert.equal(result.status, 1);
    assert.equal(
      result.stderr,
      "Codex CLI is not installed or is missing its app-server. Install it with `npm install -g @openai/codex`.\n"
    );
  });
}

for (const args of [[], ["help"], ["--help"]]) {
  test(`the usage is shown for ${JSON.stringify(args)}`, () => {
    const result = run("node", [SCRIPT, ...args]);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage:\n {2}node scripts\/codex-companion\.mjs adversarial-review \[--json\]/);
  });
}
