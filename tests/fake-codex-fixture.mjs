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

// The maintenance check is off in tests unless a test points it at sources of its own.
export function buildEnv(binDir) {
  return {
    ...process.env,
    PATH: `${binDir}:${process.env.PATH}`,
    CODEX_PLUGIN_MAINTENANCE: "off"
  };
}
