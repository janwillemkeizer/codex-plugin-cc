import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { text as readText } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

function isRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === "EPERM";
  }
}

// A test file that is interrupted cannot remove its folder: the next one does, by the process id in the name.
for (const name of fs.readdirSync(os.tmpdir())) {
  const pid = /^codex-plugin-test-(\d+)-/.exec(name)?.[1];
  if (pid && !isRunning(Number(pid))) {
    fs.rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
  }
}

const TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), `codex-plugin-test-${process.pid}-`));
process.on("exit", () => fs.rmSync(TEMP_ROOT, { recursive: true, force: true }));
// Neither the code under test nor git reads or writes in the home of who runs the tests.
process.env.HOME = path.join(TEMP_ROOT, "home");
fs.mkdirSync(process.env.HOME);

/** A folder of its own, removed when the test file ends. */
export function makeTempDir() {
  return fs.mkdtempSync(path.join(TEMP_ROOT, "dir-"));
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, { ...options, encoding: "utf8" });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
}

export function commitFiles(cwd, files, message) {
  for (const [name, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, name)), { recursive: true });
    fs.writeFileSync(path.join(cwd, name), content);
  }
  run("git", ["add", ...Object.keys(files)], { cwd });
  run("git", ["commit", "-m", message], { cwd });
}

/** A repository on `main` with one commit that holds `files`, given as path and content. */
export function makeGitRepo(files) {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  commitFiles(cwd, files, "init");
  return cwd;
}

export async function runAsync(command, args, options) {
  const child = spawn(command, args, options);
  const [stdout, stderr, [status]] = await Promise.all([
    readText(child.stdout),
    readText(child.stderr),
    once(child, "close")
  ]);
  return { status, stdout, stderr };
}

export function processesMentioning(text) {
  return run("ps", ["-axo", "pid=,command="])
    .stdout.split("\n")
    .filter((line) => line.includes(text));
}

/** Tells whether `predicate` becomes true within the time. */
export async function waitFor(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) {
      return false;
    }
    await sleep(50);
  }
  return true;
}
