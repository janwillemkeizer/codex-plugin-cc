import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { collectReviewContext, resolveReviewTarget } from "../plugins/codex/scripts/lib/git.mjs";
import { commitFiles, makeGitRepo, makeTempDir, run } from "./helpers.mjs";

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
  assert.equal(target.baseRef, `origin/${branchName}`);
  assert.match(context.content, /Branch Diff/);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["branch", "release"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, { base: "release" });

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "release");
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

test("a worktree inside the repository is no part of the change", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "app.js": "console.log('v2');\n" }, "change");
  run("git", ["worktree", "add", "-q", ".claude/worktrees/other", "-b", "other"], { cwd });

  assert.equal(resolveReviewTarget(cwd, {}).mode, "branch");
  fs.writeFileSync(path.join(cwd, "new.js"), "1\n");
  assert.equal(
    collectReviewContext(cwd, resolveReviewTarget(cwd, {})).summary,
    "Reviewing 0 staged, 0 unstaged, and 1 untracked file(s)."
  );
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
  assert.match(context.collectionGuidance, /read-only git commands/i);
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

test("untracked files are sent along up to a total, and counted beyond it", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  for (let index = 10; index < 40; index += 1) {
    fs.writeFileSync(path.join(cwd, `new-${index}.txt`), `${index}`.repeat(10 * 1024));
  }

  const { content, collectionGuidance } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(content.length < 300 * 1024, `the context is ${content.length} characters`);
  assert.match(content, /### new-10\.txt\n```\n1010/);
  assert.match(content, /\n\(17 more new files are not included: read them yourself, `git ls-files --others --exclude-standard` lists them\)\n/);
  assert.match(content, /\n\?\? new-39\.txt\n/);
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
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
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
  assert.match(content, /### too-large\.txt\n\(not included, 24577 bytes: read this file yourself\)/);
});

test("a user who has git always write colours sends none of them to Codex", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  run("git", ["config", "color.ui", "always"], { cwd });
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "app.js": "console.log('v2');\n" }, "change");
  const branch = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v3');\n");
  const workingTree = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.match(branch.content, /\n\+console\.log\('v2'\);/);
  assert.match(workingTree.content, /\n\+console\.log\('v3'\);/);
  assert.ok(!`${branch.content}${workingTree.content}`.includes("\u001b"));
});

test("a branch too large to send along comes with the command for its diff, also when the base has moved on", () => {
  const cwd = makeGitRepo({ "a.js": "1\n", "b.js": "1\n", "c.js": "1\n" });
  const forkPoint = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "a.js": "2\n", "b.js": "2\n", "c.js": "2\n" }, "change");
  run("git", ["checkout", "-q", "main"], { cwd });
  commitFiles(cwd, { "later.js": "1\n" }, "later on main");
  run("git", ["checkout", "-q", "feature"], { cwd });

  const { collectionGuidance } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  // The commit itself, not HEAD: a commit made while Codex reads is no part of the review.
  const tip = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  assert.ok(collectionGuidance.includes(`\`git diff --no-ext-diff --submodule=diff ${forkPoint}..${tip}\``), collectionGuidance);
});

test("a working tree too large to send along comes with the commands for both of its diffs", () => {
  const cwd = makeGitRepo({ "a.js": "1\n", "b.js": "1\n", "c.js": "1\n" });
  for (const name of ["a.js", "b.js", "c.js"]) {
    fs.writeFileSync(path.join(cwd, name), "2\n");
  }

  const { collectionGuidance } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(collectionGuidance.includes("`git diff --no-ext-diff --submodule=diff --cached` and `git diff --no-ext-diff --submodule=diff`"), collectionGuidance);
});

test("a changed image is named and leaves the rest of the diff in place", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n", "logo.png": Buffer.from([0, 1, 2]) });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  fs.writeFileSync(path.join(cwd, "logo.png"), randomBytes(300 * 1024));

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.match(content, /\n\+console\.log\('v2'\);/);
  assert.match(content, /Binary files a\/logo\.png and b\/logo\.png differ/);
  assert.ok(content.length < 2000, `the context is ${content.length} characters`);
});

test("a branch review names the uncommitted files it leaves out, and tells Codex how to read the committed ones", () => {
  const cwd = makeGitRepo({ "app.js": "1\n", "other.js": "1\n" });
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "app.js": "2\n" }, "change");
  const tip = run("git", ["rev-parse", "HEAD"], { cwd }).stdout.trim();
  const read = () => {
    const target = resolveReviewTarget(cwd, { base: "main" });
    return { label: target.label, ...collectReviewContext(cwd, target) };
  };

  const clean = read();
  fs.writeFileSync(path.join(cwd, "app.js"), "3\n");
  const one = read();
  run("git", ["add", "app.js"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "4\n");
  fs.writeFileSync(path.join(cwd, "new.js"), "1\n");
  const two = read();

  assert.equal(clean.label, "branch diff against main");
  assert.doesNotMatch(clean.collectionGuidance, /uncommitted/);
  assert.equal(one.label, "branch diff against main (without 1 uncommitted file)");
  assert.equal(two.label, "branch diff against main (without 2 uncommitted files)");
  assert.match(two.collectionGuidance, new RegExp(`uncommitted changes.*git show ${tip}:<path>`));
  assert.equal(two.content, clean.content);
});

test("a review of the working tree names the commits it leaves out, unless that scope was asked for", () => {
  const cwd = makeGitRepo({ "app.js": "1\n" });
  const label = (options = {}) => resolveReviewTarget(cwd, options).label;
  fs.writeFileSync(path.join(cwd, "new.js"), "1\n");

  const onMain = label();
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "app.js": "2\n" }, "first");
  fs.writeFileSync(path.join(cwd, "app.js"), "dirty\n");
  const one = label();
  commitFiles(cwd, { "app.js": "3\n" }, "second");
  fs.writeFileSync(path.join(cwd, "app.js"), "dirty\n");
  const two = label();
  const asked = label({ scope: "working-tree" });
  run("git", ["branch", "-m", "main", "other"], { cwd });
  const withoutDefaultBranch = label();

  assert.equal(onMain, "working tree diff");
  assert.equal(one, "working tree diff (without 1 commit since main)");
  assert.equal(two, "working tree diff (without 2 commits since main)");
  assert.equal(asked, "working tree diff");
  assert.equal(withoutDefaultBranch, "working tree diff");
});

for (const [title, originHead] of [
  ["", true],
  [", also when git does not know its default branch", false],
  [", also when its default branch is gone", "refs/remotes/origin/old"]
]) {
  test(`commits on main that are not pushed are reviewed against origin${title}`, () => {
    const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
    run("git", ["update-ref", "refs/remotes/origin/main", "main"], { cwd });
    if (originHead) {
      run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", originHead === true ? "refs/remotes/origin/main" : originHead], { cwd });
    }
    commitFiles(cwd, { "app.js": "console.log('v2');\n" }, "not pushed");

    const target = resolveReviewTarget(cwd, {});

    assert.equal(target.label, "branch diff against origin/main");
    assert.match(collectReviewContext(cwd, target).content, /\n\+console\.log\('v2'\);/);
  });
}

// Codex refuses a prompt of more than 2^20 characters.
test("thousands of files leave the prompt within what Codex accepts, with the commands that list them all", () => {
  const cwd = makeGitRepo({ "app.js": "1\n" });
  fs.mkdirSync(path.join(cwd, "vendor"));
  for (let index = 1000; index < 5000; index += 1) {
    fs.writeFileSync(path.join(cwd, "vendor", `${"long-name-".repeat(12)}${index}.js`), "1\n");
  }

  const workingTree = collectReviewContext(cwd, resolveReviewTarget(cwd, {})).content;
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  run("git", ["add", "."], { cwd });
  run("git", ["commit", "-qm", "vendor"], { cwd });
  const branch = collectReviewContext(cwd, resolveReviewTarget(cwd, {})).content;

  assert.ok(workingTree.length < 2 ** 19, `the working tree gives ${workingTree.length} characters`);
  assert.match(workingTree, /\n\(\d+ more lines: run `git status --short --untracked-files=all`\)\n/);
  assert.ok(branch.length < 2 ** 19, `the branch gives ${branch.length} characters`);
  assert.match(branch, /\n\(\d+ more lines: run `git diff --stat [0-9a-f]{40}\.\.[0-9a-f]{40}`\)\n/);
  assert.match(branch, /\n\(\d+ more lines: run `git diff --name-only [0-9a-f]{40}\.\.[0-9a-f]{40}`\)\n/);
});

test("a base without a commit in common is refused with the way out", () => {
  const cwd = makeGitRepo({ "app.js": "1\n" });
  run("git", ["checkout", "-q", "--orphan", "separate"], { cwd });
  commitFiles(cwd, { "app.js": "2\n" }, "separate history");

  assert.throws(
    () => collectReviewContext(cwd, resolveReviewTarget(cwd, {})),
    /^Error: This branch and main have no commit in common\. In a shallow clone, fetch the rest with `git fetch --unshallow`; otherwise pass another --base <ref>\.$/
  );
});

test("a base git does not know is named with git's own reason", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });

  assert.throws(() => collectReviewContext(cwd, resolveReviewTarget(cwd, { base: "mian" })), {
    message: "Git cannot compare this branch with mian: fatal: Not a valid object name mian"
  });
});

test("a small change is sent along complete, and nothing is said about more", () => {
  const cwd = makeGitRepo({ "app.js": "1\n" });
  fs.writeFileSync(path.join(cwd, "app.js"), "2\n");
  fs.writeFileSync(path.join(cwd, "new.js"), "3\n");
  const workingTree = collectReviewContext(cwd, resolveReviewTarget(cwd, {})).content;
  run("git", ["checkout", "-q", "-b", "feature"], { cwd });
  commitFiles(cwd, { "app.js": "2\n", "new.js": "3\n" }, "change");
  const branch = collectReviewContext(cwd, resolveReviewTarget(cwd, {})).content;

  const withoutHashes = (text) => text.replace(/\b[0-9a-f]{7,40}\b/g, "HASH");
  const diff = "diff --git a/app.js b/app.js\nindex HASH..HASH 100644\n--- a/app.js\n+++ b/app.js\n@@ -1 +1 @@\n-1\n+2\n";
  assert.equal(
    withoutHashes(workingTree),
    `## Git Status

 M app.js
?? new.js

## Staged Diff

(none)

## Unstaged Diff

${diff}
## Untracked Files

### new.js
\`\`\`
3
\`\`\`
`
  );
  assert.equal(
    withoutHashes(branch),
    `## Commit Log

HASH (HEAD -> feature) change

## Diff Stat

 app.js | 2 +-
 new.js | 1 +
 2 files changed, 2 insertions(+), 1 deletion(-)

## Branch Diff

${diff}diff --git a/new.js b/new.js
new file mode 100644
index HASH..HASH
--- /dev/null
+++ b/new.js
@@ -0,0 +1 @@
+3
`
  );
});

test("a new file with code blocks of its own stays within its block", () => {
  const cwd = makeGitRepo({ "app.js": "console.log('v1');\n" });
  const text = "# Use\n\n```js\nrun();\n```\n\n`````md\nnested\n`````";
  fs.writeFileSync(path.join(cwd, "NEW.md"), `${text}\n`);

  const { content } = collectReviewContext(cwd, resolveReviewTarget(cwd, {}));

  assert.ok(content.includes(`### NEW.md\n\`\`\`\`\`\`\n${text}\n\`\`\`\`\`\`\n`), content);
});
