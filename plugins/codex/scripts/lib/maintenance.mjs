import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";

const SHIPPED_CONFIG_URL = new URL("../../maintenance.json", import.meta.url);
const SWITCH_ENV = "CODEX_PLUGIN_MAINTENANCE";
const CONFIG_ENV = "CODEX_PLUGIN_MAINTENANCE_CONFIG";
const STATE_ENV = "CODEX_PLUGIN_MAINTENANCE_STATE";
const LOOKUP_TIMEOUT_MS = 4000;
const UPDATE_TIMEOUT_MS = 120000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? match.slice(1).map(Number) : null;
}

export function isNewer(candidate, installed) {
  const left = parseVersion(candidate);
  const right = parseVersion(installed);
  if (!left || !right) {
    return false;
  }
  const index = left.findIndex((part, position) => part !== right[position]);
  return index !== -1 && left[index] > right[index];
}

export function loadConfig(env) {
  return readJsonFile(env[CONFIG_ENV] || SHIPPED_CONFIG_URL);
}

function resolveStatePath(env) {
  return env[STATE_ENV] || path.join(os.homedir(), ".cache", "codex-plugin-cc", "maintenance.json");
}

// `failed` holds, per kind of work, the version whose update did not succeed.
function readState(statePath) {
  try {
    const state = readJsonFile(statePath);
    return { checkedAt: state.checkedAt ?? null, remote: state.remote ?? {}, failed: state.failed ?? {} };
  } catch {
    return { checkedAt: null, remote: {}, failed: {} };
  }
}

// Reviews in other repositories read this file at any moment: the rename puts a whole one in its place.
function writeState(statePath, state) {
  const newPath = `${statePath}.${process.pid}`;
  fs.mkdirSync(path.dirname(statePath), { recursive: true });
  fs.writeFileSync(newPath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
  fs.renameSync(newPath, statePath);
}

function isDue(state, intervalDays, now) {
  const age = now.getTime() - Date.parse(state.checkedAt);
  // Without a readable date the age is NaN; a date in the future comes from a clock that was wrong.
  return !(age >= 0 && age < intervalDays * DAY_MS);
}

async function fetchJsonWithTimeout(url, signal) {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "codex-plugin-cc" },
    signal: AbortSignal.any([AbortSignal.timeout(LOOKUP_TIMEOUT_MS), signal])
  });
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return response.json();
}

async function lookUp(fetchJson, url, read, signal) {
  try {
    return read(await fetchJson(url, signal));
  } catch {
    return null;
  }
}

function readVersion(answer) {
  return typeof answer?.version === "string" && parseVersion(answer.version) ? answer.version : null;
}

function readSha(answer) {
  return typeof answer?.sha === "string" && /^[0-9a-f]{40}$/.test(answer.sha) ? answer.sha : null;
}

/**
 * Reads the three sources. A source that fails keeps its stored answer, and the time of the check
 * is stored only when all three answered, so a failed source is read again at the next review.
 */
async function refresh(state, config, now, fetchJson, signal) {
  const [codexCli, plugin, upstreamSha] = await Promise.all([
    lookUp(fetchJson, config.codexCli.latestUrl, readVersion, signal),
    lookUp(fetchJson, config.plugin.manifestUrl, readVersion, signal),
    lookUp(fetchJson, config.upstream.commitUrl, readSha, signal)
  ]);
  const complete = codexCli !== null && plugin !== null && upstreamSha !== null;

  return {
    checkedAt: complete ? now.toISOString() : null,
    // A complete lookup gives a failed update a new try.
    failed: complete ? {} : state.failed,
    remote: {
      codexCli: codexCli ?? state.remote.codexCli ?? null,
      plugin: plugin ?? state.remote.plugin ?? null,
      upstreamSha: upstreamSha ?? state.remote.upstreamSha ?? null
    }
  };
}

/**
 * Lists what is behind, in a fixed order. An item with a `command` can be carried out by running
 * it; the upstream item is an order for a reader, because it takes a judgement.
 */
export function findWork({ config, remote, codexVersionText, pluginVersion }) {
  const work = [];
  const addUpdate = (kind, installed, state) => {
    const command = config[kind].update;
    work.push({ kind, installed, available: remote[kind], command, state, message: `${state} Update: ${command}` });
  };

  if (isNewer(remote.codexCli, codexVersionText)) {
    const installed = parseVersion(codexVersionText).join(".");
    addUpdate("codexCli", installed, `Codex CLI ${installed} is installed and ${remote.codexCli} is available.`);
  }

  if (isNewer(remote.plugin, pluginVersion)) {
    addUpdate("plugin", pluginVersion, `This plugin is ${pluginVersion} and ${remote.plugin} is published.`);
  }

  if (remote.upstreamSha && remote.upstreamSha !== config.upstream.reviewedSha) {
    work.push({
      kind: "upstream",
      message: `${config.upstream.repo} moved from ${config.upstream.reviewedSha.slice(0, 7)} (the commit this fork last reviewed) to ${remote.upstreamSha.slice(0, 7)}. Carry out "When upstream moves" from this fork's README.`
    });
  }

  return work;
}

// The command leads a process group of its own, so a timeout stops what it started as well.
export function runShell(command, timeoutMs = UPDATE_TIMEOUT_MS) {
  const result = spawnSync("sh", ["-c", command], { stdio: "ignore", timeout: timeoutMs, detached: true });
  if (result.error?.code === "ETIMEDOUT") {
    try {
      process.kill(-result.pid, "SIGKILL");
    } catch {
      // Nothing of the group is left.
    }
  }
  return result;
}

function describeFailure(result) {
  return result.signal ? `signal ${result.signal}` : `exit ${result.status}`;
}

function stillBehind(item, reason) {
  return { failed: true, notice: `${item.state} ${reason}: ${item.command}` };
}

// Each update returns its notice and whether the item is still behind.
function updateCodexCli(item, options) {
  // A review in another repository can have run the update while this one was busy.
  const current = parseVersion(options.readCodexVersion())?.join(".");
  if (current && !isNewer(item.available, current)) {
    return { failed: false, notice: `Codex CLI was updated from ${item.installed} to ${current} by another review.` };
  }
  const result = options.run(item.command);
  if (result.status !== 0) {
    return stillBehind(item, `The update failed (${describeFailure(result)})`);
  }
  const now = parseVersion(options.readCodexVersion())?.join(".");
  if (!now) {
    return stillBehind(item, "The update ran and the installed version cannot be read");
  }
  if (isNewer(item.available, now)) {
    return stillBehind(item, `The update ran and the installed version is still ${now}`);
  }
  return { failed: false, notice: `Codex CLI updated from ${item.installed} to ${now}.` };
}

function updatePlugin(item, options) {
  if (options.pluginInstalled(item.available)) {
    return { failed: false, notice: `This plugin is ${item.installed} and ${item.available} is installed. Restart Claude Code to load it.` };
  }
  const result = options.run(item.command);
  if (result.status !== 0) {
    return stillBehind(item, `The update failed (${describeFailure(result)})`);
  }
  return {
    failed: false,
    notice: `This plugin was updated from ${item.installed} to ${item.available}. An open Claude Code session loads it after a restart.`
  };
}

// One review at a time runs update commands: two installs of one package at once corrupt it.
function takeLock(lockPath, now) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  try {
    fs.mkdirSync(lockPath);
    return true;
  } catch {
    if (now.getTime() - fs.statSync(lockPath).mtimeMs < LOCK_STALE_MS) {
      return false;
    }
    fs.utimesSync(lockPath, now, now);
    return true;
  }
}

/**
 * Carries out the work that has a command and returns one notice per item: what was done, what
 * failed, or what is left for a reader. It runs nothing and names the commands with
 * CODEX_PLUGIN_MAINTENANCE=notify, and when the review started longer ago than
 * `updateWithinSeconds`: the caller's time for the review is spent then. While another review holds
 * the lock it runs nothing either, and says so.
 * An update that failed is run again only after the next complete lookup. It never throws.
 *
 * @param {ReturnType<typeof findWork>} work
 * @param {{ readCodexVersion: () => string, pluginInstalled: (version: string) => boolean, reviewStartedAt?: Date, env?: NodeJS.ProcessEnv, run?: (command: string) => { status: number | null, signal: string | null }, now?: Date }} options
 */
export function carryOutMaintenance(work, options) {
  const env = options.env ?? process.env;
  const plain = work.map((item) => item.message);
  if (env[SWITCH_ENV] === "notify" || !work.some((item) => item.command)) {
    return plain;
  }

  try {
    const statePath = resolveStatePath(env);
    const state = readState(statePath);
    const failedEarlier = (item) => Boolean(item.command) && state.failed[item.kind] === item.available;
    const left = (item) => {
      if (failedEarlier(item)) {
        return `${item.state} The update failed at an earlier review and is tried again after the next lookup: ${item.command}`;
      }
      return item.message;
    };

    const now = options.now ?? new Date();
    const config = loadConfig(env);
    const outOfTime = options.reviewStartedAt && now - options.reviewStartedAt > config.updateWithinSeconds * 1000;
    const lockPath = `${statePath}.lock`;
    if (outOfTime) {
      return work.map(left);
    }
    if (!takeLock(lockPath, now)) {
      // Naming the command here invites a reader to run it next to the install that is going on.
      return work.map((item) =>
        item.command && !failedEarlier(item) ? `${item.state} Another review is running the updates.` : left(item)
      );
    }

    try {
      const tools = { ...options, run: options.run ?? runShell };
      const updates = { codexCli: updateCodexCli, plugin: updatePlugin };
      let recorded = false;
      const notices = work.map((item) => {
        if (!item.command || failedEarlier(item)) {
          return left(item);
        }
        const outcome = updates[item.kind](item, tools);
        if (outcome.failed) {
          state.failed[item.kind] = item.available;
          recorded = true;
        }
        return outcome.notice;
      });
      if (recorded) {
        writeState(statePath, state);
      }
      return notices;
    } finally {
      fs.rmSync(lockPath, { recursive: true, force: true });
    }
  } catch {
    return plain;
  }
}

/**
 * Tells what the plugin depends on has moved: the Codex CLI, the published plugin and the upstream
 * repository. The sources are read once per interval; the installed versions are compared at every
 * review. It never fails a review: any error gives no work. Aborting `options.signal` ends the
 * lookups that are still running; they count as failed sources.
 */
export async function checkMaintenance(options) {
  const env = options.env ?? process.env;
  if (env[SWITCH_ENV] === "off") {
    return [];
  }

  try {
    const config = loadConfig(env);
    const statePath = resolveStatePath(env);
    const now = options.now ?? new Date();
    let state = readState(statePath);

    if (isDue(state, config.intervalDays, now)) {
      state = await refresh(state, config, now, options.fetchJson ?? fetchJsonWithTimeout, options.signal);
      writeState(statePath, state);
    }

    return findWork({
      config,
      remote: state.remote,
      codexVersionText: options.codexVersionText,
      pluginVersion: options.pluginVersion
    });
  } catch {
    return [];
  }
}
