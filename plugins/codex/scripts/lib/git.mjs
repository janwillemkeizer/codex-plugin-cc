import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 256 * 1024;
const MAX_INLINE_FILES = 2;
const MAX_INLINE_DIFF_BYTES = 256 * 1024;

// The diff that is sent along and the one Codex is told to run are the same.
const DIFF = ["diff", "--no-ext-diff", "--submodule=diff"];

// Codex reads the output, so the colours a user has switched on for good stay out of it.
const NO_COLOR = ["-c", "color.ui=false"];

function git(cwd, args) {
  return runCommand("git", [...NO_COLOR, ...args], { cwd });
}

function gitChecked(cwd, args, options = {}) {
  return runCommandChecked("git", [...NO_COLOR, ...args], { cwd, ...options });
}

// With -z git prints each path as it is; without it a path with an accent or a quote comes escaped.
function gitPaths(cwd, [subcommand, ...args]) {
  return gitChecked(cwd, [subcommand, "-z", ...args]).stdout.split("\0").filter(Boolean);
}

/**
 * Returns the output of `git diff` for each set of arguments, or null when the change is too large
 * to send along: the diffs together exceed the byte limit, or there are too many files.
 */
function readInlineDiffs(cwd, changedFiles, argSets) {
  const outputs = [];
  let remainingBytes = MAX_INLINE_DIFF_BYTES;
  for (const args of argSets) {
    let output;
    try {
      output = gitChecked(cwd, [...DIFF, ...args], {
        maxBuffer: remainingBytes + 1
      }).stdout;
    } catch (error) {
      if (error.code === "ENOBUFS") {
        return null;
      }
      throw error;
    }
    remainingBytes -= Buffer.byteLength(output, "utf8");
    if (remainingBytes < 0) {
      return null;
    }
    outputs.push(output);
  }
  return changedFiles.length <= MAX_INLINE_FILES ? outputs : null;
}

export function ensureGitRepository(cwd) {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  if (result.error?.code === "ENOENT") {
    throw new Error("git is not installed. Install Git and retry.");
  }
  if (result.status !== 0) {
    throw new Error("This command must run inside a Git repository.");
  }
  return result.stdout.trim();
}

function detectDefaultBranch(cwd) {
  const symbolic = git(cwd, ["symbolic-ref", "refs/remotes/origin/HEAD"]);
  if (symbolic.status === 0) {
    const remoteHead = symbolic.stdout.trim();
    if (remoteHead.startsWith("refs/remotes/origin/")) {
      return remoteHead.replace("refs/remotes/origin/", "");
    }
  }

  const candidates = ["main", "master", "trunk"];
  for (const candidate of candidates) {
    const local = git(cwd, ["show-ref", "--verify", "--quiet", `refs/heads/${candidate}`]);
    if (local.status === 0) {
      return candidate;
    }
    const remote = git(cwd, ["show-ref", "--verify", "--quiet", `refs/remotes/origin/${candidate}`]);
    if (remote.status === 0) {
      return `origin/${candidate}`;
    }
  }

  throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
}

function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

function getWorkingTreeState(cwd) {
  const staged = gitPaths(cwd, ["diff", "--cached", "--name-only"]);
  const unstaged = gitPaths(cwd, ["diff", "--name-only"]);
  // A path that ends in a slash is another repository or a worktree of this one: no part of the change.
  const untracked = gitPaths(cwd, ["ls-files", "--others", "--exclude-standard"]).filter((file) => !file.endsWith("/"));

  return {
    staged,
    unstaged,
    untracked,
    isDirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0
  };
}

export function resolveReviewTarget(cwd, options) {
  const scope = options.scope ?? "auto";
  const { isDirty } = getWorkingTreeState(cwd);

  if (!options.base && !["auto", "working-tree", "branch"].includes(scope)) {
    throw new Error(
      `Unsupported review scope "${scope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  const explicit = Boolean(options.base) || scope !== "auto";
  if (!options.base && (scope === "working-tree" || (scope === "auto" && isDirty))) {
    return { mode: "working-tree", label: "working tree diff", explicit };
  }

  const baseRef = options.base || detectDefaultBranch(cwd);
  return { mode: "branch", label: `branch diff against ${baseRef}`, baseRef, explicit };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trimEnd() || "(none)", ""].join("\n");
}

function readUntrackedFile(absolutePath) {
  try {
    const stat = fs.lstatSync(absolutePath);
    if (stat.isSymbolicLink()) {
      // Like git: the target can stand outside the repository, and its content is no part of the change.
      return `(symlink to ${fs.readlinkSync(absolutePath)})`;
    }
    if (stat.size > MAX_UNTRACKED_BYTES) {
      return `(not included, ${stat.size} bytes: read this file yourself)`;
    }
    const buffer = fs.readFileSync(absolutePath);
    return isProbablyText(buffer) ? `\`\`\`\n${buffer.toString("utf8").trimEnd()}\n\`\`\`` : "(skipped: binary file)";
  } catch {
    return "(skipped: unreadable file)";
  }
}

function readUntrackedFiles(cwd, files) {
  let remainingBytes = MAX_UNTRACKED_TOTAL_BYTES;
  return files.map((file) => {
    const content = remainingBytes > 0 ? readUntrackedFile(path.join(cwd, file)) : "(not included: read this file yourself)";
    remainingBytes -= Buffer.byteLength(content, "utf8");
    return `### ${file}\n${content}`;
  });
}

function collectWorkingTreeContext(cwd, state, changedFiles, diffs) {
  const status = gitChecked(cwd, ["status", "--short", "--untracked-files=all"]).stdout;
  const changes = diffs
    ? [formatSection("Staged Diff", diffs[0]), formatSection("Unstaged Diff", diffs[1])]
    : [
        formatSection("Staged Diff Stat", gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout),
        formatSection("Unstaged Diff Stat", gitChecked(cwd, ["diff", "--shortstat"]).stdout),
        formatSection("Changed Files", changedFiles.join("\n"))
      ];
  const untracked = readUntrackedFiles(cwd, state.untracked).join("\n\n");

  return {
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: [formatSection("Git Status", status), ...changes, formatSection("Untracked Files", untracked)].join("\n")
  };
}

function collectBranchContext(cwd, { baseRef, currentBranch, mergeBase, commitRange, changedFiles, diffs }) {
  const logOutput = gitChecked(cwd, ["log", "--oneline", "--decorate", commitRange]).stdout;
  const diffStat = gitChecked(cwd, ["diff", "--stat", commitRange]).stdout;

  return {
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${mergeBase}.`,
    content: [
      formatSection("Commit Log", logOutput),
      formatSection("Diff Stat", diffStat),
      diffs ? formatSection("Branch Diff", diffs[0]) : formatSection("Changed Files", changedFiles.join("\n"))
    ].join("\n")
  };
}

// The commands name the exact change: Codex cannot tell from the label which commit the branch started from.
function buildCollectionGuidance(diffs, diffCommands) {
  return diffs
    ? "Use the repository context below as primary evidence."
    : `The repository context below is a lightweight summary. The target diff is the output of ${diffCommands}. Inspect it yourself with read-only git commands before finalizing findings.`;
}

export function collectReviewContext(repoRoot, target) {
  const currentBranch = getCurrentBranch(repoRoot);
  let details;
  let diffs;
  let diffCommands;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    const changedFiles = [...new Set([...state.staged, ...state.unstaged, ...state.untracked])].sort();
    diffs = readInlineDiffs(repoRoot, changedFiles, [["--cached"], []]);
    diffCommands = `\`git ${DIFF.join(" ")} --cached\` and \`git ${DIFF.join(" ")}\``;
    details = collectWorkingTreeContext(repoRoot, state, changedFiles, diffs);
  } else {
    const { baseRef } = target;
    const mergeBase = gitChecked(repoRoot, ["merge-base", "HEAD", baseRef]).stdout.trim();
    const commitRange = `${mergeBase}..HEAD`;
    const changedFiles = gitPaths(repoRoot, ["diff", "--name-only", commitRange]);
    diffs = readInlineDiffs(repoRoot, changedFiles, [[commitRange]]);
    diffCommands = `\`git ${DIFF.join(" ")} ${commitRange}\``;
    details = collectBranchContext(repoRoot, { baseRef, currentBranch, mergeBase, commitRange, changedFiles, diffs });
  }

  return {
    branch: currentBranch,
    collectionGuidance: buildCollectionGuidance(diffs, diffCommands),
    ...details
  };
}
