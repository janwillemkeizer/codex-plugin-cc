import fs from "node:fs";
import path from "node:path";

import { isProbablyText } from "./fs.mjs";
import { codeBlock } from "./markdown.mjs";
import { runCommand, runCommandChecked } from "./process.mjs";

const MAX_UNTRACKED_BYTES = 24 * 1024;
const MAX_UNTRACKED_TOTAL_BYTES = 256 * 1024;
const MAX_LIST_CHARS = 64 * 1024;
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
 * to send along: there are too many files, or the diffs together exceed the byte limit.
 */
function readInlineDiffs(cwd, changedFiles, argSets) {
  if (changedFiles.length > MAX_INLINE_FILES) {
    return null;
  }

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
  return outputs;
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

// What origin has comes first: a local main can be behind it, or hold the very commits to review.
function findDefaultBranch(cwd) {
  const remoteHead = git(cwd, ["rev-parse", "--abbrev-ref", "origin/HEAD"]);
  if (remoteHead.status === 0) {
    return remoteHead.stdout.trim();
  }

  for (const name of ["main", "master", "trunk"]) {
    for (const [ref, branch] of [[`refs/remotes/origin/${name}`, `origin/${name}`], [`refs/heads/${name}`, name]]) {
      if (git(cwd, ["show-ref", "--verify", "--quiet", ref]).status === 0) {
        return branch;
      }
    }
  }

  return null;
}

function detectDefaultBranch(cwd) {
  const branch = findDefaultBranch(cwd);
  if (!branch) {
    throw new Error("Unable to detect the repository default branch. Pass --base <ref> or use --scope working-tree.");
  }
  return branch;
}

/** Names what a review leaves out, for its label: " (without 2 commits since main)", or "" for nothing. */
function without(count, thing, rest = "") {
  return count > 0 ? ` (without ${count} ${thing}${count === 1 ? "" : "s"}${rest})` : "";
}

function describeSkippedCommits(cwd) {
  const branch = findDefaultBranch(cwd);
  const count = branch ? git(cwd, ["rev-list", "--count", `${branch}..HEAD`]).stdout : 0;
  return without(Number(count), "commit", ` since ${branch}`);
}

function getCurrentBranch(cwd) {
  return gitChecked(cwd, ["branch", "--show-current"]).stdout.trim() || "HEAD";
}

function getWorkingTreeState(cwd) {
  const staged = gitPaths(cwd, ["diff", "--cached", "--name-only"]);
  const unstaged = gitPaths(cwd, ["diff", "--name-only"]);
  // A path that ends in a slash is another repository or a worktree of this one: no part of the change.
  const untracked = gitPaths(cwd, ["ls-files", "--others", "--exclude-standard"]).filter((file) => !file.endsWith("/"));

  return { staged, unstaged, untracked, changedFiles: [...new Set([...staged, ...unstaged, ...untracked])].sort() };
}

export function resolveReviewTarget(cwd, options) {
  const scope = options.scope ?? "auto";
  const uncommitted = getWorkingTreeState(cwd).changedFiles.length;

  if (!options.base && !["auto", "working-tree", "branch"].includes(scope)) {
    throw new Error(
      `Unsupported review scope "${scope}". Use one of: auto, working-tree, branch, or pass --base <ref>.`
    );
  }

  const explicit = Boolean(options.base) || scope !== "auto";
  if (!options.base && (scope === "working-tree" || (scope === "auto" && uncommitted > 0))) {
    const skipped = scope === "auto" ? describeSkippedCommits(cwd) : "";
    return { mode: "working-tree", label: `working tree diff${skipped}`, explicit };
  }

  const baseRef = options.base || detectDefaultBranch(cwd);
  const label = `branch diff against ${baseRef}${without(uncommitted, "uncommitted file")}`;
  return { mode: "branch", label, baseRef, uncommitted, explicit };
}

function formatSection(title, body) {
  return [`## ${title}`, "", body.trimEnd() || "(none)", ""].join("\n");
}

// A list of thousands of files would make the prompt longer than Codex accepts; the command shows the rest.
function formatList(title, list, command) {
  if (list.length <= MAX_LIST_CHARS) {
    return formatSection(title, list);
  }
  const end = list.lastIndexOf("\n", MAX_LIST_CHARS);
  const left = list.slice(end).trim().split("\n").length;
  return formatSection(title, `${list.slice(0, end)}\n(${left} more lines: run \`${command}\`)`);
}

function gitList(cwd, title, args) {
  return formatList(title, gitChecked(cwd, args).stdout, `git ${args.join(" ")}`);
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
    return isProbablyText(buffer) ? codeBlock(buffer.toString("utf8").trimEnd()) : "(skipped: binary file)";
  } catch {
    return "(skipped: unreadable file)";
  }
}

function readUntrackedFiles(cwd, files) {
  const parts = [];
  let remainingBytes = MAX_UNTRACKED_TOTAL_BYTES;
  for (const file of files) {
    if (remainingBytes <= 0) {
      const left = files.length - parts.length;
      parts.push(`(${left} more new files are not included: read them yourself, \`git ls-files --others --exclude-standard\` lists them)`);
      break;
    }
    const part = `### ${file}\n${readUntrackedFile(path.join(cwd, file))}`;
    remainingBytes -= Buffer.byteLength(part, "utf8");
    parts.push(part);
  }
  return parts.join("\n\n");
}

function collectWorkingTreeContext(cwd, state, changedFiles, diffs) {
  const changes = diffs
    ? [formatSection("Staged Diff", diffs[0]), formatSection("Unstaged Diff", diffs[1])]
    : [
        formatSection("Staged Diff Stat", gitChecked(cwd, ["diff", "--shortstat", "--cached"]).stdout),
        formatSection("Unstaged Diff Stat", gitChecked(cwd, ["diff", "--shortstat"]).stdout),
        formatList("Changed Files", changedFiles.join("\n"), "git status --short --untracked-files=all")
      ];

  return {
    summary: `Reviewing ${state.staged.length} staged, ${state.unstaged.length} unstaged, and ${state.untracked.length} untracked file(s).`,
    content: [
      gitList(cwd, "Git Status", ["status", "--short", "--untracked-files=all"]),
      ...changes,
      formatSection("Untracked Files", readUntrackedFiles(cwd, state.untracked))
    ].join("\n")
  };
}

function collectBranchContext(cwd, { baseRef, currentBranch, mergeBase, commitRange, changedFiles, diffs }) {
  return {
    summary: `Reviewing branch ${currentBranch} against ${baseRef} from merge-base ${mergeBase}.`,
    content: [
      gitList(cwd, "Commit Log", ["log", "--oneline", "--decorate", commitRange]),
      gitList(cwd, "Diff Stat", ["diff", "--stat", commitRange]),
      diffs
        ? formatSection("Branch Diff", diffs[0])
        : formatList("Changed Files", changedFiles.join("\n"), `git diff --name-only ${commitRange}`)
    ].join("\n")
  };
}

// The commands name the exact change: Codex cannot tell from the label which commit the branch started from.
function buildCollectionGuidance(diffs, diffCommands, uncommittedOn) {
  const evidence = diffs
    ? "Use the repository context below as primary evidence."
    : `The repository context below is a lightweight summary. The target diff is the output of ${diffCommands}. Inspect it yourself with read-only git commands before finalizing findings.`;
  return uncommittedOn
    ? `${evidence}\nThe files on disk also hold uncommitted changes, which are no part of the target. \`git show ${uncommittedOn}:<path>\` gives a file as it is in the target.`
    : evidence;
}

function findMergeBase(cwd, baseRef) {
  const result = git(cwd, ["merge-base", "HEAD", baseRef]);
  // Git ends with status 1 and no text when there is none.
  if (result.status === 1) {
    throw new Error(
      `This branch and ${baseRef} have no commit in common. In a shallow clone, fetch the rest with \`git fetch --unshallow\`; otherwise pass another --base <ref>.`
    );
  }
  if (result.status !== 0) {
    throw new Error(`Git cannot compare this branch with ${baseRef}: ${result.stderr.trim().split("\n")[0]}`);
  }
  return result.stdout.trim();
}

export function collectReviewContext(repoRoot, target) {
  const currentBranch = getCurrentBranch(repoRoot);
  let details;
  let diffs;
  let diffCommands;
  let changedFiles;
  let uncommittedOn = null;

  if (target.mode === "working-tree") {
    const state = getWorkingTreeState(repoRoot);
    changedFiles = state.changedFiles;
    diffs = readInlineDiffs(repoRoot, changedFiles, [["--cached"], []]);
    diffCommands = `\`git ${DIFF.join(" ")} --cached\` and \`git ${DIFF.join(" ")}\``;
    details = collectWorkingTreeContext(repoRoot, state, changedFiles, diffs);
  } else {
    const { baseRef } = target;
    const mergeBase = findMergeBase(repoRoot, baseRef);
    // Codex reads the range minutes later, when HEAD can have moved on.
    const tip = gitChecked(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
    const commitRange = `${mergeBase}..${tip}`;
    uncommittedOn = target.uncommitted > 0 ? tip : null;
    changedFiles = gitPaths(repoRoot, ["diff", "--name-only", commitRange]);
    diffs = readInlineDiffs(repoRoot, changedFiles, [[commitRange]]);
    diffCommands = `\`git ${DIFF.join(" ")} ${commitRange}\``;
    details = collectBranchContext(repoRoot, { baseRef, currentBranch, mergeBase, commitRange, changedFiles, diffs });
  }

  if (changedFiles.length === 0) {
    throw new Error(`Nothing to review: the ${target.label} is empty.`);
  }

  return {
    branch: currentBranch,
    collectionGuidance: buildCollectionGuidance(diffs, diffCommands, uncommittedOn),
    ...details
  };
}
