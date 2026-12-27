import { once } from "node:events";
import test from "node:test";
import assert from "node:assert/strict";

import { fakeState, makeRepoWithChange } from "./fake-codex-fixture.mjs";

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
  "usage-read-refused",
  "account-read-refused",
  "own-provider"
]) {
  test(`a review runs when no answer about the account rules it out (${behavior})`, () => {
    const { review } = makeRepoWithChange(behavior);

    const result = review("--json");

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.verdict, "needs-attention");
    assert.equal(payload.usageLimitReached, false);
  });
}

for (const behavior of ["usage-read-hangs", "account-read-hangs"]) {
  test(`a review starts when Codex never answers a question about the account (${behavior})`, () => {
    const { review } = makeRepoWithChange(behavior);

    const started = Date.now();
    const result = review("--json");
    const elapsed = Date.now() - started;

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.result.verdict, "needs-attention");
    assert.equal(payload.usageLimitReached, false);
    assert.ok(elapsed >= 3000 && elapsed < 6000, `waited ${elapsed} ms for the answer; the wait is 3000 ms`);
  });
}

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

test("adversarial review refuses what Codex asks permission for, and Codex goes on without it", () => {
  const { review } = makeRepoWithChange("asks-approval");

  const result = review("--json");

  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).result.verdict, "needs-attention");
});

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
