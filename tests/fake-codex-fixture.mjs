import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { makeGitRepo, makeTempDir, run } from "./helpers.mjs";

const FAKE_CODEX = fileURLToPath(new URL("./fake-codex.cjs", import.meta.url));
export const ROOT = fileURLToPath(new URL("..", import.meta.url));
export const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");
export const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "codex-companion.mjs");

export function installFakeCodex(binDir, behavior = "review-ok") {
  fs.copyFileSync(FAKE_CODEX, path.join(binDir, "codex"));
  fs.chmodSync(path.join(binDir, "codex"), 0o755);
  fs.writeFileSync(path.join(binDir, "fake-codex-config.json"), JSON.stringify({ behavior }));
}

export const REVIEWED_SHA = `aaaaaaa${"1".repeat(33)}`;

// A config with its sources at `base` and update commands that do not exist: a test that runs one by
// mistake changes nothing on this machine.
export function maintenanceConfig(base) {
  return {
    intervalDays: 7,
    updateWithinSeconds: 300,
    codexCli: { latestUrl: `${base}/codex`, update: "update-codex-cli" },
    plugin: { manifestUrl: `${base}/plugin`, update: "update-plugin" },
    upstream: { repo: "openai/codex-plugin-cc", commitUrl: `${base}/upstream`, reviewedSha: REVIEWED_SHA }
  };
}

// The maintenance check is off in tests unless a test points it at sources of its own, and the
// sources of this config do not answer.
export function buildEnv(binDir) {
  const configPath = path.join(binDir, "inert-maintenance.json");
  fs.writeFileSync(configPath, JSON.stringify(maintenanceConfig("http://127.0.0.1:9")));
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    CODEX_PLUGIN_MAINTENANCE: "off",
    CODEX_PLUGIN_MAINTENANCE_CONFIG: configPath,
    CODEX_PLUGIN_MAINTENANCE_STATE: path.join(binDir, "inert-maintenance-state.json")
  };
}

/** A repository with a change to review, and `review(...args)` that reviews it with the fake Codex. */
export function makeRepoWithChange(behavior) {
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
export function fakeState(binDir) {
  return JSON.parse(fs.readFileSync(path.join(binDir, "fake-codex-state.json"), "utf8"));
}
