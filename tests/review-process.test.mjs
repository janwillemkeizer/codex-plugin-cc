import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { SCRIPT, fakeState, installFakeCodex, makeRepoWithChange } from "./fake-codex-fixture.mjs";
import { makeTempDir, processesMentioning, run, waitFor } from "./helpers.mjs";

test("Codex may only read, has no servers, apps or plugins of the user, asks for no permission and keeps no record of the review", () => {
  const { repo, binDir, review } = makeRepoWithChange();

  review("--json");

  assert.deepEqual(fakeState(binDir).lastThreadStart, {
    cwd: fs.realpathSync(repo),
    model: null,
    config: {
      "features.apps": false,
      "features.plugins": false,
      mcp_servers: { docs: { enabled: false } },
      default_permissions: "read-only-review",
      permissions: { "read-only-review": { extends: ":read-only", filesystem: { "/home/user/.codex/auth.json": "deny" } } }
    },
    approvalPolicy: "never",
    serviceName: "claude_code_codex_plugin",
    ephemeral: true
  });
});

test("a Codex that does not take over the read-only permissions gets no review to do", () => {
  const { binDir, review } = makeRepoWithChange("ignores-permissions");

  const result = review();

  assert.equal(result.status, 1);
  assert.match(result.stderr, /Codex did not take over the read-only permissions of the review\. Update the Codex CLI\.\n$/);
  assert.equal(fakeState(binDir).lastTurnStart, null);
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
  ["logged-out", /^Codex is not logged in\. Run `codex login`\.\n$/],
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
