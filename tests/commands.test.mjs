import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "codex");

function listFiles(dir, base = dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    return entry.isDirectory() ? listFiles(full, base) : [path.relative(base, full)];
  });
}

test("the plugin ships the adversarial review and nothing else", () => {
  const files = listFiles(PLUGIN_ROOT)
    .filter((file) => !file.startsWith(".generated"))
    .sort();

  assert.deepEqual(files, [
    ".claude-plugin/plugin.json",
    "CHANGELOG.md",
    "LICENSE",
    "NOTICE",
    "commands/adversarial-review.md",
    "maintenance.json",
    "prompts/adversarial-review.md",
    "schemas/review-output.schema.json",
    "scripts/codex-companion.mjs",
    "scripts/lib/app-server-protocol.d.ts",
    "scripts/lib/app-server.mjs",
    "scripts/lib/args.mjs",
    "scripts/lib/codex.mjs",
    "scripts/lib/fs.mjs",
    "scripts/lib/git.mjs",
    "scripts/lib/maintenance.mjs",
    "scripts/lib/process.mjs",
    "scripts/lib/prompts.mjs",
    "scripts/lib/render.mjs"
  ]);
});

test("the adversarial review command runs the companion with the raw arguments and stays review-only", () => {
  const source = fs.readFileSync(path.join(PLUGIN_ROOT, "commands", "adversarial-review.md"), "utf8");

  assert.match(source, /disable-model-invocation: true/);
  assert.match(source, /allowed-tools: Bash\(node:\*\)/);
  // A quoted heredoc: the shell leaves the arguments as they are.
  assert.ok(
    source.includes(
      `node "\${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --arguments-from-stdin <<'CODEX_ARGUMENTS'\n$ARGUMENTS\nCODEX_ARGUMENTS\n`
    )
  );
  assert.match(source, /This command is review-only\./);
  assert.match(source, /Return the command stdout verbatim/);
  assert.match(source, /run_in_background: true/);
  assert.doesNotMatch(source, /\/codex:(status|result|cancel|review|rescue|setup|transfer)\b/);
});

test("the review prompt keeps every placeholder the companion fills", () => {
  const prompt = fs.readFileSync(path.join(PLUGIN_ROOT, "prompts", "adversarial-review.md"), "utf8");

  for (const name of ["TARGET_LABEL", "USER_FOCUS", "REVIEW_COLLECTION_GUIDANCE", "REVIEW_INPUT"]) {
    assert.ok(prompt.includes(`{{${name}}}`), name);
  }
});
