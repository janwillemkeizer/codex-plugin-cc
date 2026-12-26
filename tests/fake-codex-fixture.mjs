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

// A config whose sources do not answer and whose commands do not exist: a test that reaches the
// maintenance check by mistake installs nothing on this machine.
const INERT_MAINTENANCE = {
  intervalDays: 7,
  updateWithinSeconds: 300,
  codexCli: { latestUrl: "http://127.0.0.1:9/codex", update: "update-codex-cli" },
  plugin: { manifestUrl: "http://127.0.0.1:9/plugin", update: "update-plugin" },
  upstream: { repo: "openai/codex-plugin-cc", commitUrl: "http://127.0.0.1:9/upstream", reviewedSha: "a".repeat(40) }
};

// The maintenance check is off in tests unless a test points it at sources of its own.
export function buildEnv(binDir) {
  const configPath = path.join(binDir, "inert-maintenance.json");
  fs.writeFileSync(configPath, JSON.stringify(INERT_MAINTENANCE));
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    CODEX_PLUGIN_MAINTENANCE: "off",
    CODEX_PLUGIN_MAINTENANCE_CONFIG: configPath,
    CODEX_PLUGIN_MAINTENANCE_STATE: path.join(binDir, "inert-maintenance-state.json")
  };
}
