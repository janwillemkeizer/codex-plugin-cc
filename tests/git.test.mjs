import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { commitFiles, initGitRepo, makeGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  commitFiles(cwd, { "app.js": "console.log('v2');\n" }, "change");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const branchName = "main&branch-helper&x";
  const cwd = makeGitRepo({ "app.js": "console.log('base');\n" });
  run("git", ["branch", "-m", branchName], { cwd });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  commitFiles(cwd, { "app.js": "console.log('feature');\n" }, "feature");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  commitFiles(cwd, { "app.js": "console.log('v2');\n" }, "change");

  const target = resolveReviewTarget(cwd, { base: "main" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
});

test("resolveReviewTarget requires an explicit base when no default branch can be inferred", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["branch", "-m", "feature-only"], { cwd });

  assert.throws(
    () => resolveReviewTarget(cwd, {}),
    /Unable to detect the repository default branch\. Pass --base <ref> or use --scope working-tree\./
  );
});

test("collectReviewContext keeps inline diffs for tiny adversarial reviews", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('INLINE_MARKER');\n");

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.match(context.collectionGuidance, /primary evidence/i);
  assert.match(context.content, /INLINE_MARKER/);
});

test("collectReviewContext skips untracked directories in working tree review", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });

  const nestedRepoDir = path.join(cwd, ".claude", "worktrees", "agent-test");
  fs.mkdirSync(nestedRepoDir, { recursive: true });
  initGitRepo(nestedRepoDir);

  const target = resolveReviewTarget(cwd, { scope: "working-tree" });
  const context = collectReviewContext(cwd, target);

  assert.match(context.content, /### \.claude\/worktrees\/agent-test\/\n\(skipped: directory\)/);
});

test("an untracked symlink is shown as the path it points to, never as what stands there", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  const outside = path.join(makeTempDir(), "private.txt");
  fs.writeFileSync(outside, "not part of the repository\n");
  fs.symlinkSync(outside, path.join(cwd, "link"));
  fs.symlinkSync("missing-target", path.join(cwd, "broken-link"));

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(content.includes(`### link\n(symlink to ${outside})`), content);
  assert.ok(content.includes("### broken-link\n(symlink to missing-target)"), content);
  assert.doesNotMatch(content, /not part of the repository/);
});

test("an untracked file that cannot be read does not stop the review", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  fs.writeFileSync(path.join(cwd, "locked.js"), "secret\n", { mode: 0o000 });

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.match(content, /### locked\.js\n\(skipped: unreadable file\)/);
});

test("collectReviewContext falls back to lightweight context for larger adversarial reviews", () => {
  const cwd = makeGitRepo({
    "a.js": 'export const value = "a.js-v1";\n',
    "b.js": 'export const value = "b.js-v1";\n',
    "c.js": 'export const value = "c.js-v1";\n'
  });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "SELF_COLLECT_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "SELF_COLLECT_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "c.js"), 'export const value = "SELF_COLLECT_MARKER_C";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.match(context.collectionGuidance, /read-only git commands/i);
  assert.doesNotMatch(context.content, /SELF_COLLECT_MARKER_[ABC]/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext falls back to lightweight context for oversized single-file diffs", () => {
  const cwd = makeGitRepo({ "app.js": "export const value = 'v1';\n" });
  fs.writeFileSync(path.join(cwd, "app.js"), `export const value = '${"x".repeat(256 * 1024)}';\n`);

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.doesNotMatch(context.content, /xxx/);
  assert.match(context.content, /## Changed Files/);
});

test("collectReviewContext keeps untracked file content in lightweight working tree context", () => {
  const cwd = makeGitRepo({
    "a.js": 'export const value = "a.js-v1";\n',
    "b.js": 'export const value = "b.js-v1";\n'
  });
  fs.writeFileSync(path.join(cwd, "a.js"), 'export const value = "TRACKED_MARKER_A";\n');
  fs.writeFileSync(path.join(cwd, "b.js"), 'export const value = "TRACKED_MARKER_B";\n');
  fs.writeFileSync(path.join(cwd, "new-risk.js"), 'export const value = "UNTRACKED_RISK_MARKER";\n');

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.match(context.collectionGuidance, /lightweight summary/i);
  assert.doesNotMatch(context.content, /TRACKED_MARKER_[AB]/);
  assert.match(context.content, /## Untracked Files/);
  assert.match(context.content, /UNTRACKED_RISK_MARKER/);
});

test("an untracked file with an accent, a quote or a space in its name is read like any other", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  for (const name of ["naïef.js", 'say "hi".js', " leading.js"]) {
    fs.writeFileSync(path.join(cwd, name), `content of ${name}\n`);
  }

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.match(content, /### naïef\.js\n```\ncontent of naïef\.js\n```/);
  assert.match(content, /### say "hi"\.js\n```\ncontent of say "hi"\.js\n```/);
  assert.match(content, /### {2}leading\.js\n```\ncontent of {2}leading\.js\n```/);
});

test("the status of the first file keeps the column that tells staged from unstaged", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(content.startsWith("## Git Status\n\n M app.js\n"), content);
});

test("untracked files are sent along up to a total, and named beyond it", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  for (let index = 10; index < 40; index += 1) {
    fs.writeFileSync(path.join(cwd, `new-${index}.txt`), `${index}`.repeat(10 * 1024));
  }

  const { content, collectionGuidance } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(content.length < 300 * 1024, `the context is ${content.length} characters`);
  assert.match(content, /### new-10\.txt\n```\n1010/);
  assert.match(content, /### new-39\.txt\n\(not included: read this file yourself\)/);
  assert.match(collectionGuidance, /lightweight summary/);
});

test("a base branch that only origin has is found", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["update-ref", "refs/remotes/origin/main", "main"], { cwd });
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  run("git", ["branch", "-D", "main"], { cwd });

  assert.equal(resolveReviewTarget(cwd, {}).baseRef, "origin/main");
});

test("a scope that does not exist is refused with the ones that do", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });

  assert.throws(
    () => resolveReviewTarget(cwd, { scope: "staged" }),
    /^Error: Unsupported review scope "staged"\. Use one of: auto, working-tree, branch, or pass --base <ref>\.$/
  );
});

test("the target says whether the user chose it", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });

  assert.equal(resolveReviewTarget(cwd, {}).explicit, false);
  assert.equal(resolveReviewTarget(cwd, { scope: "working-tree" }).explicit, true);
  assert.equal(resolveReviewTarget(cwd, { base: "main" }).explicit, true);
});

test("a review without a branch checked out names HEAD", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  assert.equal(collectReviewContext(cwd, resolveReviewTarget(cwd, {})).branch, "main");

  run("git", ["checkout", "-q", "--detach"], { cwd });

  assert.equal(collectReviewContext(cwd, resolveReviewTarget(cwd, {})).branch, "HEAD");
});

test("a new file is sent along up to 24 KiB, and a larger one is named with its size", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  fs.writeFileSync(path.join(cwd, "at-limit.txt"), "a".repeat(24 * 1024));
  fs.writeFileSync(path.join(cwd, "too-large.txt"), "b".repeat(24 * 1024 + 1));

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.match(content, /### at-limit\.txt\n```\naaa/);
  assert.match(content, /### too-large\.txt\n\(skipped: 24577 bytes exceeds 24576 byte limit\)/);
});
