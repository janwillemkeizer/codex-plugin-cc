import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { makeGitRepo, makeTempDir, runAsync } from "./helpers.mjs";
import * as maintenance from "../plugins/codex/scripts/lib/maintenance.mjs";
import {
  checkMaintenance,
  findWork,
  isNewer,
  loadConfig,
  parseVersion
} from "../plugins/codex/scripts/lib/maintenance.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;
const REVIEWED_SHA = `aaaaaaa${"1".repeat(33)}`;
const NEWER_SHA = `bbbbbbb${"2".repeat(33)}`;

const CONFIG = {
  intervalDays: 7,
  updateWithinSeconds: 300,
  codexCli: { latestUrl: "https://registry.test/codex", update: "update-codex-cli" },
  plugin: { manifestUrl: "https://fork.test/plugin.json", update: "update-plugin" },
  upstream: {
    repo: "openai/codex-plugin-cc",
    commitUrl: "https://upstream.test/commit",
    reviewedSha: REVIEWED_SHA
  }
};

const UP_TO_DATE = {
  "https://registry.test/codex": { version: "0.177.4" },
  "https://fork.test/plugin.json": { version: "2.0.0" },
  "https://upstream.test/commit": { sha: REVIEWED_SHA }
};

function fakeFetch(answers, calls = []) {
  return async (url) => {
    calls.push(url);
    const answer = answers[url];
    if (answer === undefined) {
      throw new Error(`no answer for ${url}`);
    }
    return answer;
  };
}

async function check(overrides = {}) {
  const work = await checkMaintenance({
    env: {},
    config: CONFIG,
    statePath: path.join(makeTempDir(), "state", "maintenance.json"),
    codexVersionText: "codex-cli 0.177.4",
    pluginVersion: "2.0.0",
    now: new Date("2026-12-26T12:00:00Z"),
    fetchJson: fakeFetch(UP_TO_DATE),
    ...overrides
  });
  return work.map((item) => item.message);
}

test("parseVersion reads the first three-part version from a text", () => {
  assert.deepEqual(parseVersion("codex-cli 0.177.4"), [0, 177, 4]);
  assert.deepEqual(parseVersion("2.10.3"), [2, 10, 3]);
  assert.equal(parseVersion("codex-cli test"), null);
  assert.equal(parseVersion(""), null);
  assert.equal(parseVersion(null), null);
});

test("isNewer compares versions by number, part by part", () => {
  assert.equal(isNewer("0.180.0", "0.177.4"), true);
  assert.equal(isNewer("0.177.10", "0.177.9"), true);
  assert.equal(isNewer("1.0.0", "0.999.999"), true);
  assert.equal(isNewer("0.177.4", "0.177.4"), false);
  assert.equal(isNewer("0.177.3", "0.177.4"), false);
  assert.equal(isNewer("0.9.0", "0.10.0"), false);
});

test("isNewer is false when either version cannot be read", () => {
  assert.equal(isNewer("unknown", "0.177.4"), false);
  assert.equal(isNewer("0.180.0", "codex-cli test"), false);
  assert.equal(isNewer(null, null), false);
});

test("the shipped maintenance config names the three sources and a reviewed upstream commit", () => {
  const config = loadConfig({});
  assert.equal(config.intervalDays, 7);
  assert.match(config.codexCli.latestUrl, /^https:\/\/registry\.npmjs\.org\/@openai\/codex\/latest$/);
  assert.match(config.plugin.manifestUrl, /^https:\/\/raw\.githubusercontent\.com\/.+\/plugins\/codex\/\.claude-plugin\/plugin\.json$/);
  assert.equal(config.upstream.repo, "openai/codex-plugin-cc");
  assert.match(config.upstream.commitUrl, /^https:\/\/api\.github\.com\/repos\/openai\/codex-plugin-cc\/commits\/main$/);
  assert.match(config.upstream.reviewedSha, /^[0-9a-f]{40}$/);
});

test("no notice when everything is up to date", async () => {
  assert.deepEqual(await check(), []);
});

test("a newer Codex CLI gives a notice with both versions and the update command", async () => {
  const notices = await check({
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } })
  });

  assert.deepEqual(notices, [
    "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: update-codex-cli"
  ]);
});

test("a newer plugin on the fork gives a notice with both versions and the update command", async () => {
  const notices = await check({
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://fork.test/plugin.json": { version: "2.1.0" } })
  });

  assert.deepEqual(notices, [
    "This plugin is 2.0.0 and 2.1.0 is published. Update: update-plugin"
  ]);
});

test("an upstream commit past the reviewed one gives a notice that names both", async () => {
  const notices = await check({
    fetchJson: fakeFetch({
      ...UP_TO_DATE,
      "https://upstream.test/commit": { sha: NEWER_SHA }
    })
  });

  assert.deepEqual(notices, [
    "openai/codex-plugin-cc moved from aaaaaaa (the commit this fork last reviewed) to bbbbbbb. Carry out \"When upstream moves\" from this fork's README."
  ]);
});

test("all three notices come in a fixed order", async () => {
  const notices = await check({
    fetchJson: fakeFetch({
      "https://registry.test/codex": { version: "0.180.0" },
      "https://fork.test/plugin.json": { version: "2.1.0" },
      "https://upstream.test/commit": { sha: NEWER_SHA }
    })
  });

  assert.equal(notices.length, 3);
  assert.match(notices[0], /^Codex CLI /);
  assert.match(notices[1], /^This plugin /);
  assert.match(notices[2], /^openai\/codex-plugin-cc moved /);
});

test("the sources are read once per interval, and the notice stays until the installed version catches up", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const calls = [];
  const fetchJson = fakeFetch({ ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } }, calls);
  const start = new Date("2026-12-26T12:00:00Z");

  const first = await check({ statePath, fetchJson, now: start });
  const nextDay = await check({ statePath, fetchJson, now: new Date(start.getTime() + DAY_MS) });
  const afterUpdate = await check({
    statePath,
    fetchJson,
    codexVersionText: "codex-cli 0.180.0",
    now: new Date(start.getTime() + 2 * DAY_MS)
  });

  assert.equal(first.length, 1);
  assert.deepEqual(nextDay, first, "the stored answer still gives the notice");
  assert.deepEqual(afterUpdate, [], "the installed version is read at every review");
  assert.equal(calls.length, 3, "three sources, read once");
});

test("the sources are read again once the interval has passed", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const calls = [];
  const fetchJson = fakeFetch(UP_TO_DATE, calls);
  const start = new Date("2026-12-26T12:00:00Z");

  await check({ statePath, fetchJson, now: start });
  await check({ statePath, fetchJson, now: new Date(start.getTime() + 7 * DAY_MS - 1000) });
  assert.equal(calls.length, 3, "one second before the interval ends nothing is read");

  await check({ statePath, fetchJson, now: new Date(start.getTime() + 7 * DAY_MS) });
  assert.equal(calls.length, 6, "at the interval the sources are read again");
});

test("a source that fails is read again at the next review, and the others keep their answer", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const calls = [];
  const answers = { ...UP_TO_DATE, "https://fork.test/plugin.json": { version: "2.1.0" } };
  delete answers["https://registry.test/codex"];
  const start = new Date("2026-12-26T12:00:00Z");

  const first = await check({ statePath, fetchJson: fakeFetch(answers, calls), now: start });
  assert.deepEqual(first, ["This plugin is 2.0.0 and 2.1.0 is published. Update: update-plugin"]);

  const second = await check({
    statePath,
    fetchJson: fakeFetch({ ...answers, "https://registry.test/codex": { version: "0.180.0" } }, calls),
    now: new Date(start.getTime() + 60 * 1000)
  });
  assert.equal(second.length, 2);
  assert.match(second[0], /^Codex CLI 0\.177\.4 is installed and 0\.180\.0 is available/);
  assert.equal(calls.length, 6, "after a failed source all three are read again");
});

test("a source that fails at a later check keeps the answer it gave before", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const answers = { ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } };
  const start = new Date("2026-12-26T12:00:00Z");
  const first = await check({ statePath, fetchJson: fakeFetch(answers), now: start });

  const withoutRegistry = { ...answers };
  delete withoutRegistry["https://registry.test/codex"];
  const later = await check({
    statePath,
    fetchJson: fakeFetch(withoutRegistry),
    now: new Date(start.getTime() + 8 * DAY_MS)
  });

  assert.equal(first.length, 1);
  assert.deepEqual(later, first);
});

test("an answer without the expected field counts as a failed source", async () => {
  const notices = await check({
    fetchJson: fakeFetch({
      "https://registry.test/codex": { name: "@openai/codex" },
      "https://fork.test/plugin.json": { version: 3 },
      "https://upstream.test/commit": { sha: "not-a-sha" }
    })
  });

  assert.deepEqual(notices, []);
});

test("an unreadable installed Codex version gives no Codex notice", async () => {
  const notices = await check({
    codexVersionText: "codex-cli test",
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } })
  });

  assert.deepEqual(notices, []);
});

test("the check is off with CODEX_PLUGIN_MAINTENANCE=off and reads nothing", async () => {
  const calls = [];
  const notices = await check({
    env: { CODEX_PLUGIN_MAINTENANCE: "off" },
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } }, calls)
  });

  assert.deepEqual(notices, []);
  assert.equal(calls.length, 0);
});

test("a broken state file is replaced, not fatal", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  fs.writeFileSync(statePath, "{not json");

  const notices = await check({
    statePath,
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } })
  });

  assert.equal(notices.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).remote.codexCli, "0.180.0");
});

test("findWork ignores a stored answer that is older than what is installed", () => {
  const work = findWork({
    config: CONFIG,
    remote: { codexCli: "0.170.0", plugin: "1.9.0", upstreamSha: CONFIG.upstream.reviewedSha },
    codexVersionText: "codex-cli 0.177.4",
    pluginVersion: "2.0.0"
  });

  assert.deepEqual(work, []);
});

async function withSources(answers, fn) {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url);
    const answer = answers[request.url];
    response.writeHead(answer ? 200 : 404, { "content-type": "application/json" });
    response.end(JSON.stringify(answer ?? {}));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(base, hits);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

// The update commands of a test only write to its own folders: `update-codex-cli` and
// `update-plugin` do not exist, so a test that runs one by mistake changes nothing.
function makeReviewSetup(base, behavior = "review-ok", options = {}) {
  const repo = makeGitRepo({ "README.md": "hello\n" });
  const binDir = makeTempDir();
  const stateDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const configPath = path.join(stateDir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      intervalDays: 7,
      updateWithinSeconds: options.updateWithinSeconds ?? 300,
      codexCli: { latestUrl: `${base}/codex`, update: options.codexUpdate?.(binDir, stateDir) ?? "update-codex-cli" },
      plugin: { manifestUrl: `${base}/plugin`, update: options.pluginUpdate?.(binDir, stateDir) ?? "update-plugin" },
      upstream: { repo: "openai/codex-plugin-cc", commitUrl: `${base}/upstream`, reviewedSha: "a".repeat(40) }
    })
  );

  return {
    repo,
    stateDir,
    env: {
      ...buildEnv(binDir),
      CODEX_PLUGIN_MAINTENANCE: options.mode ?? "notify",
      CODEX_PLUGIN_MAINTENANCE_CONFIG: configPath,
      CODEX_PLUGIN_MAINTENANCE_STATE: path.join(stateDir, "maintenance.json"),
      FAKE_CODEX_VERSION: "0.177.4"
    }
  };
}

test("a review shows the maintenance notices after its result, and --json carries them in the payload", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } },
    async (base, hits) => {
      const { repo, env } = makeReviewSetup(base);
      const notice = "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: update-codex-cli";

      const plain = await runAsync("node", [SCRIPT, "adversarial-review"], { cwd: repo, env });
      assert.equal(plain.status, 0, plain.stderr);
      assert.match(plain.stdout, /Verdict: needs-attention/);
      assert.ok(plain.stdout.trimEnd().endsWith(`Plugin maintenance:\n- ${notice}`), plain.stdout);

      const json = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
      assert.equal(json.status, 0, json.stderr);
      assert.deepEqual(JSON.parse(json.stdout).maintenance, [notice]);
      assert.equal(json.stderr, `[codex-plugin] ${notice}\n`);

      assert.deepEqual(hits.sort(), ["/codex", "/plugin", "/upstream"], "the second review reads no source");
    }
  );
});

test("a review still succeeds when the maintenance sources are unreachable", async () => {
  const { repo, env } = makeReviewSetup("http://127.0.0.1:9");

  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.result.verdict, "needs-attention");
  assert.deepEqual(payload.maintenance, []);
  assert.equal(result.stderr, "");
});

test("a review without usage left does not wait for maintenance sources that are slow to answer", async () => {
  const held = [];
  const server = http.createServer((request, response) => held.push(response));
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { repo, env } = makeReviewSetup(`http://127.0.0.1:${server.address().port}`, "usage-exhausted");

    const started = Date.now();
    const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
    const elapsed = Date.now() - started;

    assert.equal(result.status, 1, result.stderr);
    assert.equal(JSON.parse(result.stdout).usageLimitReached, true);
    assert.equal(held.length, 3, "the lookups had started");
    assert.ok(elapsed < 2000, `returned after ${elapsed} ms; a lookup waits up to 4000 ms`);
    assert.equal(fs.existsSync(env.CODEX_PLUGIN_MAINTENANCE_STATE) && JSON.parse(fs.readFileSync(env.CODEX_PLUGIN_MAINTENANCE_STATE, "utf8")).checkedAt, null);
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

test("a review that succeeds waits for maintenance sources that answer after it", async () => {
  const answers = { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } };
  const server = http.createServer((request, response) => {
    setTimeout(() => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(answers[request.url]));
    }, 1500);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    const { repo, env } = makeReviewSetup(`http://127.0.0.1:${server.address().port}`);

    const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).maintenance, [
      "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: update-codex-cli"
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

const BEHIND = { codexCli: "0.180.0", plugin: "2.5.0", upstreamSha: NEWER_SHA };
const CLI_NOTICE = "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: update-codex-cli";
const PLUGIN_NOTICE = "This plugin is 2.0.0 and 2.5.0 is published. Update: update-plugin";
const UPSTREAM_NOTICE =
  "openai/codex-plugin-cc moved from aaaaaaa (the commit this fork last reviewed) to bbbbbbb. Carry out \"When upstream moves\" from this fork's README.";

function carryOut(remote, overrides = {}) {
  const commands = [];
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const notices = maintenance.carryOutMaintenance(
    maintenance.findWork({ config: CONFIG, remote, codexVersionText: "codex-cli 0.177.4", pluginVersion: "2.0.0" }),
    {
      env: {},
      config: CONFIG,
      statePath,
      run: (command) => {
        commands.push(command);
        return { status: 0, signal: null };
      },
      readCodexVersion: () => "codex-cli 0.180.0",
      pluginInstalled: () => false,
      ...overrides
    }
  );
  return { notices, commands, lockPath: `${overrides.statePath ?? statePath}.lock` };
}

test("carrying out maintenance updates the Codex CLI and the plugin, and leaves upstream as an order", () => {
  const { notices, commands, lockPath } = carryOut(BEHIND);

  assert.deepEqual(commands, ["update-codex-cli", "update-plugin"]);
  assert.deepEqual(notices, [
    "Codex CLI updated from 0.177.4 to 0.180.0.",
    "This plugin was updated from 2.0.0 to 2.5.0. An open Claude Code session loads it after a restart.",
    UPSTREAM_NOTICE
  ]);
  assert.equal(fs.existsSync(lockPath), false, "the lock is released");
});

test("an update command that fails is reported with its exit status, and the next one still runs", () => {
  const ran = [];
  const { notices } = carryOut(BEHIND, {
    run: (command) => {
      ran.push(command);
      const status = command === "update-codex-cli" ? 243 : 0;
      return { status, signal: null };
    },
    readCodexVersion: () => "codex-cli 0.177.4"
  });

  assert.equal(notices[0], "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update failed (exit 243): update-codex-cli");
  assert.equal(notices[1], "This plugin was updated from 2.0.0 to 2.5.0. An open Claude Code session loads it after a restart.");
  assert.deepEqual(ran, ["update-codex-cli", "update-plugin"]);
});

test("an update command that was stopped is reported with its signal", () => {
  const { notices } = carryOut(
    { plugin: "2.5.0" },
    { run: () => ({ status: null, signal: "SIGTERM" }) }
  );

  assert.deepEqual(notices, ["This plugin is 2.0.0 and 2.5.0 is published. The update failed (signal SIGTERM): update-plugin"]);
});

test("a Codex CLI update that leaves the old version installed is reported as not done", () => {
  const { notices } = carryOut({ codexCli: "0.180.0" }, { readCodexVersion: () => "codex-cli 0.177.4" });

  assert.deepEqual(notices, [
    "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update ran and the installed version is still 0.177.4: update-codex-cli"
  ]);
});

test("a Codex CLI update that installs a newer version than the one looked up counts as done", () => {
  const { notices } = carryOut({ codexCli: "0.180.0" }, { readCodexVersion: () => "codex-cli 0.181.2" });

  assert.deepEqual(notices, ["Codex CLI updated from 0.177.4 to 0.181.2."]);
});

test("a plugin version that is installed already is not installed again", () => {
  const asked = [];
  const { notices, commands } = carryOut(
    { plugin: "2.5.0" },
    {
      pluginInstalled: (version) => {
        asked.push(version);
        return true;
      }
    }
  );

  assert.deepEqual(asked, ["2.5.0"]);
  assert.deepEqual(commands, []);
  assert.deepEqual(notices, ["This plugin is 2.0.0 and 2.5.0 is installed. Restart Claude Code to load it."]);
});

test("with CODEX_PLUGIN_MAINTENANCE=notify nothing is run and the notices name the commands", () => {
  const { notices, commands } = carryOut(BEHIND, { env: { CODEX_PLUGIN_MAINTENANCE: "notify" } });

  assert.deepEqual(commands, []);
  assert.deepEqual(notices, [CLI_NOTICE, PLUGIN_NOTICE, UPSTREAM_NOTICE]);
});

test("nothing is run while another review holds the lock, and that lock is left alone", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  fs.mkdirSync(`${statePath}.lock`);

  const { notices, commands } = carryOut(BEHIND, { statePath });

  assert.deepEqual(commands, []);
  assert.deepEqual(notices, [CLI_NOTICE, PLUGIN_NOTICE, UPSTREAM_NOTICE]);
  assert.equal(fs.existsSync(`${statePath}.lock`), true);
});

test("a lock older than ten minutes is taken over", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  fs.mkdirSync(`${statePath}.lock`);
  const now = new Date("2026-12-26T12:00:00Z");
  const elevenMinutesAgo = new Date(now.getTime() - 11 * 60 * 1000);
  fs.utimesSync(`${statePath}.lock`, elevenMinutesAgo, elevenMinutesAgo);

  const { commands } = carryOut({ codexCli: "0.180.0" }, { statePath, now });

  assert.deepEqual(commands, ["update-codex-cli"]);
  assert.equal(fs.existsSync(`${statePath}.lock`), false);
});

test("a lock of nine minutes old is still another review's", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  fs.mkdirSync(`${statePath}.lock`);
  const now = new Date("2026-12-26T12:00:00Z");
  const nineMinutesAgo = new Date(now.getTime() - 9 * 60 * 1000);
  fs.utimesSync(`${statePath}.lock`, nineMinutesAgo, nineMinutesAgo);

  const { commands } = carryOut({ codexCli: "0.180.0" }, { statePath, now });

  assert.deepEqual(commands, []);
});

test("the lock is released when an update command throws, and the review goes on", () => {
  const { notices, lockPath } = carryOut(
    { codexCli: "0.180.0" },
    {
      run: () => {
        throw new Error("spawn failed");
      }
    }
  );

  assert.deepEqual(notices, [CLI_NOTICE]);
  assert.equal(fs.existsSync(lockPath), false);
});

test("a lock that cannot be released does not fail the review", () => {
  const stateDir = makeTempDir();
  try {
    const { notices } = carryOut(
      { codexCli: "0.180.0" },
      {
        statePath: path.join(stateDir, "maintenance.json"),
        run: () => {
          fs.chmodSync(stateDir, 0o555);
          return { status: 0, signal: null };
        }
      }
    );

    assert.deepEqual(notices, [CLI_NOTICE]);
    assert.equal(fs.existsSync(path.join(stateDir, "maintenance.json.lock")), true, "the release did fail");
  } finally {
    fs.chmodSync(stateDir, 0o755);
  }
});

test("no lock is taken when only upstream moved or nothing is behind", () => {
  const statePath = path.join(makeTempDir(), "state", "maintenance.json");

  const upstream = carryOut({ upstreamSha: NEWER_SHA }, { statePath });
  const nothing = carryOut({}, { statePath });

  assert.deepEqual(upstream.notices, [UPSTREAM_NOTICE]);
  assert.deepEqual(nothing.notices, []);
  assert.equal(fs.existsSync(path.dirname(statePath)), false);
});

const WRITE_CLI_UPDATE = (binDir, stateDir) =>
  `printf 0.180.0 > "${path.join(binDir, "fake-codex-version")}"; echo codex >> "${path.join(stateDir, "updates.log")}"`;
const WRITE_PLUGIN_UPDATE = (binDir, stateDir) => `echo plugin >> "${path.join(stateDir, "updates.log")}"`;
const PLUGIN_VERSION = JSON.parse(
  fs.readFileSync(path.join(ROOT, "plugins", "codex", ".claude-plugin", "plugin.json"), "utf8")
).version;

function updatesRun(stateDir) {
  const log = path.join(stateDir, "updates.log");
  return fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
}

test("a review carries out the updates itself, once, and reports what it did", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "99.0.0" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env, stateDir } = makeReviewSetup(base, "review-ok", {
        mode: "on",
        codexUpdate: WRITE_CLI_UPDATE,
        pluginUpdate: WRITE_PLUGIN_UPDATE
      });

      const first = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
      assert.equal(first.status, 0, first.stderr);
      const payload = JSON.parse(first.stdout);
      assert.equal(payload.result.verdict, "needs-attention");
      assert.deepEqual(payload.maintenance, [
        "Codex CLI updated from 0.177.4 to 0.180.0.",
        `This plugin was updated from ${PLUGIN_VERSION} to 99.0.0. An open Claude Code session loads it after a restart.`
      ]);
      assert.deepEqual(updatesRun(stateDir), ["codex", "plugin"]);

      const second = await runAsync("node", [SCRIPT, "adversarial-review"], { cwd: repo, env });
      assert.equal(second.status, 0, second.stderr);
      assert.match(second.stdout, /Verdict: needs-attention/);
      assert.doesNotMatch(second.stdout, /Codex CLI/);
      assert.deepEqual(updatesRun(stateDir), ["codex", "plugin", "plugin"], "the CLI is not updated twice");
    }
  );
});

test("a failing update leaves the review's result and exit status as they are", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env } = makeReviewSetup(base, "review-ok", { mode: "on", codexUpdate: () => "exit 7" });

      const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

      assert.equal(result.status, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.result.verdict, "needs-attention");
      assert.deepEqual(payload.maintenance, [
        "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update failed (exit 7): exit 7"
      ]);
    }
  );
});

test("a review without usage left runs no update", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env, stateDir } = makeReviewSetup(base, "usage-exhausted", { mode: "on", codexUpdate: WRITE_CLI_UPDATE });
      fs.writeFileSync(
        env.CODEX_PLUGIN_MAINTENANCE_STATE,
        JSON.stringify({ checkedAt: new Date().toISOString(), remote: { codexCli: "0.180.0", plugin: "0.0.1", upstreamSha: "a".repeat(40) } })
      );

      const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

      assert.equal(result.status, 1, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.usageLimitReached, true);
      assert.equal(payload.maintenance.length, 1);
      assert.match(payload.maintenance[0], /^Codex CLI 0\.177\.4 is installed and 0\.180\.0 is available\. Update: /);
      assert.deepEqual(updatesRun(stateDir), []);
    }
  );
});

test("a plugin version that Claude Code has installed next to this one is not installed again", async () => {
  await withSources(
    { "/codex": { version: "0.177.4" }, "/plugin": { version: "99.0.0" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env, stateDir } = makeReviewSetup(base, "review-ok", { mode: "on", pluginUpdate: WRITE_PLUGIN_UPDATE });
      const cache = path.join(makeTempDir(), "cache", "openai-codex", "codex");
      const installed = path.join(cache, PLUGIN_VERSION);
      fs.cpSync(path.join(ROOT, "plugins", "codex"), installed, {
        recursive: true,
        filter: (source) => !source.includes(".generated")
      });
      fs.mkdirSync(path.join(cache, "99.0.0", ".claude-plugin"), { recursive: true });
      fs.writeFileSync(path.join(cache, "99.0.0", ".claude-plugin", "plugin.json"), JSON.stringify({ version: "99.0.0" }));

      const result = await runAsync("node", [path.join(installed, "scripts", "codex-companion.mjs"), "adversarial-review", "--json"], {
        cwd: repo,
        env
      });

      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout).maintenance, [
        `This plugin is ${PLUGIN_VERSION} and 99.0.0 is installed. Restart Claude Code to load it.`
      ]);
      assert.deepEqual(updatesRun(stateDir), []);
    }
  );
});

test("a Codex CLI whose version cannot be read after the update is reported, and the other updates go on", () => {
  const { notices } = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { readCodexVersion: () => "not found" });

  assert.deepEqual(notices, [
    "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update ran and the installed version cannot be read: update-codex-cli",
    "This plugin was updated from 2.0.0 to 2.5.0. An open Claude Code session loads it after a restart."
  ]);
});

const CLI_FAILED_EARLIER =
  "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update failed at an earlier review and is tried again after the next lookup: update-codex-cli";
const PLUGIN_FAILED_EARLIER =
  "This plugin is 2.0.0 and 2.5.0 is published. The update failed at an earlier review and is tried again after the next lookup: update-plugin";

test("an update that failed is not run again at the next review", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const failing = { statePath, run: () => ({ status: 1, signal: null }) };
  const first = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, failing);

  const second = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });

  assert.equal(first.notices[0], "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update failed (exit 1): update-codex-cli");
  assert.deepEqual(second.commands, []);
  assert.deepEqual(second.notices, [CLI_FAILED_EARLIER, PLUGIN_FAILED_EARLIER]);
});

test("an update that left the old version installed is not run again at the next review", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  carryOut({ codexCli: "0.180.0" }, { statePath, readCodexVersion: () => "codex-cli 0.177.4" });

  const second = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(second.commands, []);
  assert.deepEqual(second.notices, [CLI_FAILED_EARLIER]);
});

test("a failed update of one item does not hold back the other, and a newer version is tried at once", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  carryOut({ codexCli: "0.180.0" }, { statePath, run: () => ({ status: 1, signal: null }) });

  const otherItem = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });
  const newerVersion = carryOut({ codexCli: "0.181.0" }, { statePath, readCodexVersion: () => "codex-cli 0.181.0" });

  assert.deepEqual(otherItem.commands, ["update-plugin"]);
  assert.deepEqual(newerVersion.commands, ["update-codex-cli"]);
  assert.deepEqual(newerVersion.notices, ["Codex CLI updated from 0.177.4 to 0.181.0."]);
});

test("an update that succeeded leaves no failure behind, and the stored lookup stays as it was", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const stored = { checkedAt: "2026-12-26T12:00:00.000Z", remote: { codexCli: "0.180.0", plugin: "2.0.0", upstreamSha: REVIEWED_SHA } };
  fs.writeFileSync(statePath, JSON.stringify(stored));

  carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), stored);
});

test("the next lookup forgets a failed update, so it is tried again", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const start = new Date("2026-12-26T12:00:00Z");
  const answers = { ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } };
  await check({ statePath, fetchJson: fakeFetch(answers), now: start });
  carryOut({ codexCli: "0.180.0" }, { statePath, run: () => ({ status: 1, signal: null }) });
  const beforeLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  await check({ statePath, fetchJson: fakeFetch(answers), now: new Date(start.getTime() + 8 * DAY_MS) });
  const afterLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(beforeLookup.commands, []);
  assert.deepEqual(afterLookup.commands, ["update-codex-cli"]);
});

test("a lookup that misses a source keeps a failed update from running again", async () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const start = new Date("2026-12-26T12:00:00Z");
  const answers = { ...UP_TO_DATE, "https://registry.test/codex": { version: "0.180.0" } };
  await check({ statePath, fetchJson: fakeFetch(answers), now: start });
  carryOut({ codexCli: "0.180.0" }, { statePath, run: () => ({ status: 1, signal: null }) });
  const { "https://registry.test/codex": missing, ...withoutNpm } = answers;

  await check({ statePath, fetchJson: fakeFetch(withoutNpm), now: new Date(start.getTime() + 8 * DAY_MS) });
  const afterLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(missing, { version: "0.180.0" });
  assert.deepEqual(afterLookup.commands, []);
});

test("updates start only within the window after the review started", () => {
  const now = new Date("2026-12-26T12:10:00Z");
  const late = carryOut(BEHIND, { now, reviewStartedAt: new Date(now.getTime() - 301 * 1000) });
  const inTime = carryOut(BEHIND, { now, reviewStartedAt: new Date(now.getTime() - 299 * 1000) });

  assert.deepEqual(late.commands, []);
  assert.deepEqual(late.notices, [CLI_NOTICE, PLUGIN_NOTICE, UPSTREAM_NOTICE]);
  assert.equal(fs.existsSync(late.lockPath), false);
  assert.deepEqual(inTime.commands, ["update-codex-cli", "update-plugin"]);
});

test("a review that runs no update still says which update failed earlier", () => {
  const statePath = path.join(makeTempDir(), "maintenance.json");
  const now = new Date("2026-12-26T12:10:00Z");
  carryOut({ codexCli: "0.180.0" }, { statePath, run: () => ({ status: 1, signal: null }) });

  const late = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath, now, reviewStartedAt: new Date(now.getTime() - 301 * 1000) });
  fs.mkdirSync(`${statePath}.lock`);
  const besideAnotherReview = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });

  assert.deepEqual(late.commands, []);
  assert.deepEqual(late.notices, [CLI_FAILED_EARLIER, PLUGIN_NOTICE]);
  assert.deepEqual(besideAnotherReview.commands, []);
  assert.deepEqual(besideAnotherReview.notices, [CLI_FAILED_EARLIER, PLUGIN_NOTICE]);
});

test("a review that took longer than the window runs no update and names the command", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env, stateDir } = makeReviewSetup(base, "slow-review", {
        mode: "on",
        updateWithinSeconds: 1,
        codexUpdate: WRITE_CLI_UPDATE
      });

      const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

      assert.equal(result.status, 0, result.stderr);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.result.verdict, "needs-attention");
      assert.equal(payload.maintenance.length, 1);
      assert.match(payload.maintenance[0], /^Codex CLI 0\.177\.4 is installed and 0\.180\.0 is available\. Update: /);
      assert.deepEqual(updatesRun(stateDir), []);
    }
  );
});

test("a failing update is run once over two reviews", async () => {
  await withSources(
    { "/codex": { version: "0.180.0" }, "/plugin": { version: "0.0.1" }, "/upstream": { sha: "a".repeat(40) } },
    async (base) => {
      const { repo, env, stateDir } = makeReviewSetup(base, "review-ok", {
        mode: "on",
        codexUpdate: (binDir, dir) => `echo tried >> "${path.join(dir, "updates.log")}"; exit 7`
      });

      const first = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
      const second = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

      assert.equal(first.status, 0, first.stderr);
      assert.equal(second.status, 0, second.stderr);
      assert.match(JSON.parse(first.stdout).maintenance[0], /The update failed \(exit 7\): /);
      assert.match(JSON.parse(second.stdout).maintenance[0], /The update failed at an earlier review and is tried again after the next lookup: /);
      assert.deepEqual(updatesRun(stateDir), ["tried"]);
    }
  );
});

test("the plugin needs a Node.js that has AbortSignal.any", () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));

  assert.equal(manifest.engines.node, ">=20.3.0");
  assert.match(fs.readFileSync(path.join(ROOT, "README.md"), "utf8"), /needs Node\.js 20\.3 or later/);
});

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("an update that runs out of time is stopped together with the programs it started", () => {
  const pidFile = path.join(makeTempDir(), "started.pid");

  const result = maintenance.runShell(`sleep 30 & echo $! > "${pidFile}"; wait`, 500);

  const started = Number(fs.readFileSync(pidFile, "utf8"));
  try {
    assert.equal(result.signal, "SIGTERM");
    // The kill is sent before runShell returns; the system needs a moment to end the program.
    const deadline = Date.now() + 2000;
    while (alive(started) && Date.now() < deadline) {
      spawnSync("sleep", ["0.05"]);
    }
    assert.equal(alive(started), false, "the program the update started is still running");
  } finally {
    if (alive(started)) {
      process.kill(started, "SIGKILL");
    }
  }
});

test("an update that ends in time keeps its exit status", () => {
  assert.equal(maintenance.runShell("exit 0", 5000).status, 0);
  assert.equal(maintenance.runShell("exit 7", 5000).status, 7);
});
