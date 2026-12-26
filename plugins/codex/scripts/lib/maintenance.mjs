import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { readJsonFile } from "./fs.mjs";

const SHIPPED_CONFIG_URL = new URL("../../maintenance.json", import.meta.url);
const SWITCH_ENV = "CODEX_PLUGIN_MAINTENANCE";
const CONFIG_ENV = "CODEX_PLUGIN_MAINTENANCE_CONFIG";
const STATE_ENV = "CODEX_PLUGIN_MAINTENANCE_STATE";
const LOOKUP_TIMEOUT_MS = 4000;
const DAY_MS = 24 * 60 * 60 * 1000;

export function parseVersion(text) {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ""));
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

export function isNewer(candidate, installed) {
  const left = parseVersion(candidate);
  const right = parseVersion(installed);
  if (!left || !right) {
    return false;
  }
  for (let index = 0; index < 3; index += 1) {
    if (left[index] !== right[index]) {
      return left[index] > right[index];
    }
  }
  return false;
}

export function loadConfig(env) {
  return readJsonFile(env[CONFIG_ENV] || SHIPPED_CONFIG_URL);
}

function resolveStatePath(env) {
  return env[STATE_ENV] || path.join(os.homedir(), ".cache", "codex-plugin-cc", "maintenance.json");
}

function readState(statePath) {
  try {
    const state = readJsonFile(statePath);
    return { checkedAt: state.checkedAt ?? null, remote: state.remote ?? {} };
  } catch {
    return { checkedAt: null, remote: {} };
  }
}

function isDue(state, intervalDays, now) {
  const checkedAt = Date.parse(state.checkedAt ?? "");
  return Number.isNaN(checkedAt) || now.getTime() - checkedAt >= intervalDays * DAY_MS;
}

async function fetchJsonWithTimeout(url, signal) {
  const timeout = AbortSignal.timeout(LOOKUP_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "codex-plugin-cc" },
    signal: signal ? AbortSignal.any([timeout, signal]) : timeout
  });
  if (!response.ok) {
    throw new Error(`${url} answered ${response.status}`);
  }
  return response.json();
}

async function lookUp(fetchJson, url, read, signal) {
  try {
    return read(await fetchJson(url, signal)) ?? null;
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
    remote: {
      codexCli: codexCli ?? state.remote.codexCli ?? null,
      plugin: plugin ?? state.remote.plugin ?? null,
      upstreamSha: upstreamSha ?? state.remote.upstreamSha ?? null
    }
  };
}

export function buildNotices({ config, remote, codexVersionText, pluginVersion }) {
  const notices = [];

  if (isNewer(remote.codexCli, codexVersionText)) {
    const installed = parseVersion(codexVersionText).join(".");
    notices.push(`Codex CLI ${installed} is installed and ${remote.codexCli} is available. Update: ${config.codexCli.update}`);
  }

  if (isNewer(remote.plugin, pluginVersion)) {
    notices.push(`This plugin is ${pluginVersion} and ${remote.plugin} is published. Update: ${config.plugin.update}`);
  }

  if (remote.upstreamSha && remote.upstreamSha !== config.upstream.reviewedSha) {
    notices.push(
      `${config.upstream.repo} moved from ${config.upstream.reviewedSha.slice(0, 7)} (the commit this fork last reviewed) to ${remote.upstreamSha.slice(0, 7)}. Read what changed and set upstream.reviewedSha in maintenance.json.`
    );
  }

  return notices;
}

/**
 * Tells what the plugin depends on has moved: the Codex CLI, the published plugin and the upstream
 * repository. The sources are read once per interval; the installed versions are compared at every
 * review. It never fails a review: any error gives no notices. Aborting `options.signal` ends the
 * lookups that are still running; they count as failed sources.
 */
export async function checkMaintenance(options) {
  const env = options.env ?? process.env;
  if (env[SWITCH_ENV] === "off") {
    return [];
  }

  try {
    const config = options.config ?? loadConfig(env);
    const statePath = options.statePath ?? resolveStatePath(env);
    const now = options.now ?? new Date();
    let state = readState(statePath);

    if (isDue(state, config.intervalDays, now)) {
      state = await refresh(state, config, now, options.fetchJson ?? fetchJsonWithTimeout, options.signal);
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, "utf8");
    }

    return buildNotices({
      config,
      remote: state.remote,
      codexVersionText: options.codexVersionText,
      pluginVersion: options.pluginVersion
    });
  } catch {
    return [];
  }
}
