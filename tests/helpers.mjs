import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { text as readText } from "node:stream/consumers";
import { setTimeout as sleep } from "node:timers/promises";

export function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "codex-plugin-test-"));
}

export function run(command, args, options = {}) {
  return spawnSync(command, args, { ...options, encoding: "utf8" });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Codex Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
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

export async function runAsync(command, args, { onSpawn, ...options } = {}) {
  const child = spawn(command, args, options);
  onSpawn?.(child);
  const [stdout, stderr, [status, signal]] = await Promise.all([
    readText(child.stdout),
    readText(child.stderr),
    once(child, "close")
  ]);
  return { status, signal, stdout, stderr };
}

export function processesMentioning(text) {
  const listing = spawnSync("ps", ["-axo", "pid=,command="], { encoding: "utf8" }).stdout;
  return listing
    .split("\n")
    .filter((line) => line.includes(text) && !line.includes("ps -axo"))
    .map((line) => line.trim());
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
