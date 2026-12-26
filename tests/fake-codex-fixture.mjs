import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const FAKE_CODEX = fileURLToPath(new URL("./fake-codex.cjs", import.meta.url));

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
