import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { PLUGIN_ROOT, SCRIPT, buildEnv, fakeState, installFakeCodex, makeRepoWithChange } from "./fake-codex-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";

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
  const schema = path.join(PLUGIN_ROOT, "schemas", "review-output.schema.json");
  assert.deepEqual(state.lastTurnStart.outputSchema, JSON.parse(fs.readFileSync(schema, "utf8")));
});

test("adversarial review rejects a staged-only scope", () => {
  const { review } = makeRepoWithChange();

  const result = review("--scope", "staged");

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Unsupported review scope "staged"/i);
  assert.match(result.stderr, /Use one of: auto, working-tree, branch, or pass --base <ref>/i);
});

test("adversarial review fails outside a git repository", () => {
  const dir = makeTempDir();
  const binDir = makeTempDir();
  installFakeCodex(binDir);

  const result = run("node", [SCRIPT, "adversarial-review"], { cwd: dir, env: buildEnv(binDir) });

  assert.equal(result.status, 1);
  assert.match(result.stderr, /must run inside a Git repository/);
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

test("a branch without commits names the uncommitted files that are not reviewed", () => {
  const { review } = makeRepoWithChange();

  const result = review("--base", "main");

  assert.equal(result.stderr, "Nothing to review: the branch diff against main (without 1 uncommitted file) is empty.\n");
});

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

for (const args of [[], ["help"], ["--help"]]) {
  test(`the usage is shown for ${JSON.stringify(args)}`, () => {
    const result = run("node", [SCRIPT, ...args]);

    assert.equal(result.status, 0);
    assert.match(result.stdout, /^Usage:\n {2}node scripts\/codex-companion\.mjs adversarial-review \[--json\]/);
  });
}
