import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex, maintenanceConfig, REVIEWED_SHA } from "./fake-codex-fixture.mjs";
import { makeGitRepo, makeTempDir, runAsync, waitFor } from "./helpers.mjs";
import {
  carryOutMaintenance,
  checkMaintenance,
  findWork,
  isNewer,
  loadConfig,
  parseVersion,
  runShell
} from "../plugins/codex/scripts/lib/maintenance.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "codex", "scripts", "codex-companion.mjs");
const DAY_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-12-26T12:00:00Z");
const NEWER_SHA = `bbbbbbb${"2".repeat(33)}`;

const CONFIG = maintenanceConfig("https://sources.test");

// What the sources answer, by their path.
const UP_TO_DATE = {
  "/codex": { version: "0.177.4" },
  "/plugin": { version: "2.0.0" },
  "/upstream": { sha: REVIEWED_SHA }
};

const NEWER_CLI = { ...UP_TO_DATE, "/codex": { version: "0.180.0" } };
const CLI_NOTICE = "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: update-codex-cli";

// A source without an answer fails.
function fakeFetch(answers, calls = []) {
  return async (url) => {
    calls.push(url);
    const answer = answers[new URL(url).pathname];
    if (answer === undefined) {
      throw new Error(`no answer for ${url}`);
    }
    return answer;
  };
}

function later(milliseconds) {
  return new Date(NOW.getTime() + milliseconds);
}

function newStatePath() {
  return path.join(makeTempDir(), "maintenance.json");
}

const CONFIG_PATH = path.join(makeTempDir(), "config.json");
fs.writeFileSync(CONFIG_PATH, JSON.stringify(CONFIG));

function maintenanceEnv(statePath, env) {
  return { CODEX_PLUGIN_MAINTENANCE_CONFIG: CONFIG_PATH, CODEX_PLUGIN_MAINTENANCE_STATE: statePath, ...env };
}

async function check({ statePath = path.join(makeTempDir(), "state", "maintenance.json"), env, ...overrides } = {}) {
  const work = await checkMaintenance({
    env: maintenanceEnv(statePath, env),
    codexVersionText: "codex-cli 0.177.4",
    pluginVersion: "2.0.0",
    now: NOW,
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
    fetchJson: fakeFetch(NEWER_CLI)
  });

  assert.deepEqual(notices, [CLI_NOTICE]);
});

test("a newer plugin on the fork gives a notice with both versions and the update command", async () => {
  const notices = await check({
    fetchJson: fakeFetch({ ...UP_TO_DATE, "/plugin": { version: "2.1.0" } })
  });

  assert.deepEqual(notices, [
    "This plugin is 2.0.0 and 2.1.0 is published. Update: update-plugin"
  ]);
});

test("an upstream commit past the reviewed one gives a notice that names both", async () => {
  const notices = await check({
    fetchJson: fakeFetch({
      ...UP_TO_DATE,
      "/upstream": { sha: NEWER_SHA }
    })
  });

  assert.deepEqual(notices, [
    "openai/codex-plugin-cc moved from aaaaaaa (the commit this fork last reviewed) to bbbbbbb. Carry out \"When upstream moves\" from this fork's README."
  ]);
});

test("the sources are read once per interval, and the notice stays until the installed version catches up", async () => {
  const statePath = newStatePath();
  const calls = [];
  const fetchJson = fakeFetch(NEWER_CLI, calls);

  const first = await check({ statePath, fetchJson, now: NOW });
  const nextDay = await check({ statePath, fetchJson, now: later(DAY_MS) });
  const afterUpdate = await check({
    statePath,
    fetchJson,
    codexVersionText: "codex-cli 0.180.0",
    now: later(2 * DAY_MS)
  });

  assert.equal(first.length, 1);
  assert.deepEqual(nextDay, first, "the stored answer still gives the notice");
  assert.deepEqual(afterUpdate, [], "the installed version is read at every review");
  assert.equal(calls.length, 3, "three sources, read once");
});

test("the sources are read again once the interval has passed", async () => {
  const statePath = newStatePath();
  const calls = [];
  const fetchJson = fakeFetch(UP_TO_DATE, calls);

  await check({ statePath, fetchJson, now: NOW });
  await check({ statePath, fetchJson, now: later(7 * DAY_MS - 1000) });
  assert.equal(calls.length, 3, "one second before the interval ends nothing is read");

  await check({ statePath, fetchJson, now: later(7 * DAY_MS) });
  assert.equal(calls.length, 6, "at the interval the sources are read again");
});

test("a check that lies in the future does not hold back the next one", async () => {
  const statePath = newStatePath();
  await check({ statePath, now: later(DAY_MS) });

  const notices = await check({ statePath, fetchJson: fakeFetch(NEWER_CLI) });

  assert.deepEqual(notices, [CLI_NOTICE]);
});

test("a review that is reading the state while another one writes it reads a whole one", async () => {
  const statePath = newStatePath();
  await check({ statePath });
  const before = fs.readFileSync(statePath, "utf8");
  const reader = fs.openSync(statePath);

  await check({ statePath, now: later(8 * DAY_MS), fetchJson: fakeFetch(NEWER_CLI) });

  assert.equal(fs.readFileSync(reader, "utf8"), before);
  fs.closeSync(reader);
  assert.notEqual(fs.readFileSync(statePath, "utf8"), before);
  assert.deepEqual(fs.readdirSync(path.dirname(statePath)), [path.basename(statePath)], "nothing is left next to it");
});

test("a source that fails is read again at the next review, and the others keep their answer", async () => {
  const statePath = newStatePath();
  const calls = [];
  const answers = {
    ...UP_TO_DATE,
    "/codex": undefined,
    "/plugin": { version: "2.1.0" }
  };

  const first = await check({ statePath, fetchJson: fakeFetch(answers, calls), now: NOW });
  assert.deepEqual(first, ["This plugin is 2.0.0 and 2.1.0 is published. Update: update-plugin"]);

  const second = await check({
    statePath,
    fetchJson: fakeFetch({ ...answers, "/codex": { version: "0.180.0" } }, calls),
    now: later(60 * 1000)
  });
  assert.equal(second.length, 2);
  assert.match(second[0], /^Codex CLI 0\.177\.4 is installed and 0\.180\.0 is available/);
  assert.equal(calls.length, 6, "after a failed source all three are read again");
});

test("a source that fails at a later check keeps the answer it gave before", async () => {
  const statePath = newStatePath();
  const first = await check({ statePath, fetchJson: fakeFetch(NEWER_CLI), now: NOW });

  const nextWeek = await check({
    statePath,
    fetchJson: fakeFetch({ ...NEWER_CLI, "/codex": undefined }),
    now: later(8 * DAY_MS)
  });

  assert.equal(first.length, 1);
  assert.deepEqual(nextWeek, first);
});

for (const [source, answer] of [
  ["/codex", { name: "@openai/codex" }],
  ["/codex", { version: "latest" }],
  ["/plugin", { version: 3 }],
  ["/upstream", { sha: "not-a-sha" }]
]) {
  test(`${source} counts as a failed source when it answers ${JSON.stringify(answer)}`, async () => {
    const statePath = newStatePath();

    const notices = await check({ statePath, fetchJson: fakeFetch({ ...UP_TO_DATE, [source]: answer }) });

    assert.deepEqual(notices, []);
    assert.equal(JSON.parse(fs.readFileSync(statePath, "utf8")).checkedAt, null);
  });
}

test("a source that answers with an error status counts as failed, whatever it sends along", async (t) => {
  const { base } = await serve(t, (request, response) => {
    response.statusCode = 503;
    response.end(JSON.stringify(NEWER_CLI[request.url]));
  });
  const { repo, env } = makeReviewSetup(base);

  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).maintenance, []);
});

test("an unreadable installed Codex version gives no Codex notice", async () => {
  const notices = await check({
    codexVersionText: "codex-cli test",
    fetchJson: fakeFetch(NEWER_CLI)
  });

  assert.deepEqual(notices, []);
});

test("the check is off with CODEX_PLUGIN_MAINTENANCE=off and reads nothing", async () => {
  const calls = [];
  const notices = await check({
    env: { CODEX_PLUGIN_MAINTENANCE: "off" },
    fetchJson: fakeFetch(NEWER_CLI, calls)
  });

  assert.deepEqual(notices, []);
  assert.equal(calls.length, 0);
});

test("a broken state file is replaced, not fatal", async () => {
  const statePath = newStatePath();
  fs.writeFileSync(statePath, "{not json");

  const notices = await check({
    statePath,
    fetchJson: fakeFetch(NEWER_CLI)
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

// A server that runs until the test ends. Returns its address and the paths that were asked for.
async function serve(t, handler) {
  const hits = [];
  const server = http.createServer((request, response) => {
    hits.push(request.url);
    handler(request, response);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { base: `http://127.0.0.1:${server.address().port}`, hits };
}

function answerWith(answers) {
  return (request, response) => response.end(JSON.stringify(answers[request.url]));
}

// The update commands a test passes only write to its own folders.
function makeReviewSetup(base, { behavior, mode = "notify", codexUpdate, pluginUpdate, updateWithinSeconds } = {}) {
  const repo = makeGitRepo({ "README.md": "hello\n" });
  const binDir = makeTempDir();
  const stateDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const config = maintenanceConfig(base);
  config.updateWithinSeconds = updateWithinSeconds ?? config.updateWithinSeconds;
  config.codexCli.update = codexUpdate?.(binDir, stateDir) ?? config.codexCli.update;
  config.plugin.update = pluginUpdate?.(binDir, stateDir) ?? config.plugin.update;
  const configPath = path.join(stateDir, "config.json");
  fs.writeFileSync(configPath, JSON.stringify(config));

  return {
    repo,
    stateDir,
    env: {
      ...buildEnv(binDir),
      CODEX_PLUGIN_MAINTENANCE: mode,
      CODEX_PLUGIN_MAINTENANCE_CONFIG: configPath,
      CODEX_PLUGIN_MAINTENANCE_STATE: path.join(stateDir, "maintenance.json"),
      FAKE_CODEX_VERSION: "0.177.4"
    }
  };
}

test("a review shows the maintenance notices after its result, and --json carries them in the payload", async (t) => {
  const { base, hits } = await serve(t, answerWith(NEWER_CLI));
  const { repo, env } = makeReviewSetup(base);

  const plain = await runAsync("node", [SCRIPT, "adversarial-review"], { cwd: repo, env });
  assert.equal(plain.status, 0, plain.stderr);
  assert.match(plain.stdout, /Verdict: needs-attention/);
  assert.ok(plain.stdout.trimEnd().endsWith(`Plugin maintenance:\n- ${CLI_NOTICE}`), plain.stdout);

  const json = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout).maintenance, [CLI_NOTICE]);
  assert.equal(json.stderr, `[codex-plugin] ${CLI_NOTICE}\n`);

  assert.deepEqual(hits.sort(), ["/codex", "/plugin", "/upstream"], "the second review reads no source");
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

test("a review without usage left does not wait for maintenance sources that are slow to answer", async (t) => {
  const { base, hits } = await serve(t, () => {});
  const { repo, env } = makeReviewSetup(base, { behavior: "usage-exhausted" });

  const started = Date.now();
  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
  const elapsed = Date.now() - started;

  assert.equal(result.status, 1, result.stderr);
  assert.equal(JSON.parse(result.stdout).usageLimitReached, true);
  assert.equal(hits.length, 3, "the lookups had started");
  assert.ok(elapsed < 2000, `returned after ${elapsed} ms; a lookup waits up to 4000 ms`);
  assert.equal(JSON.parse(fs.readFileSync(env.CODEX_PLUGIN_MAINTENANCE_STATE, "utf8")).checkedAt, null);
});

test("a review that cannot start does not wait for maintenance sources that are slow to answer", async (t) => {
  const { base, hits } = await serve(t, () => {});
  const { repo, env } = makeReviewSetup(base);

  const started = Date.now();
  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--base", "no-such-ref"], { cwd: repo, env });
  const elapsed = Date.now() - started;

  assert.equal(result.status, 1);
  assert.match(result.stderr, /no-such-ref/);
  assert.deepEqual(hits, []);
  assert.ok(elapsed < 3500, `returned after ${elapsed} ms; a lookup gives up after 4000 ms`);
});

test("a review that succeeds waits for maintenance sources that answer after it", async (t) => {
  const { base } = await serve(t, (request, response) => {
    setTimeout(() => answerWith(NEWER_CLI)(request, response), 1500);
  });
  const { repo, env } = makeReviewSetup(base);

  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).maintenance, [CLI_NOTICE]);
});

const BEHIND = { codexCli: "0.180.0", plugin: "2.5.0", upstreamSha: NEWER_SHA };
const CLI_BUSY = "Codex CLI 0.177.4 is installed and 0.180.0 is available. Another review is running the updates.";
const PLUGIN_BUSY = "This plugin is 2.0.0 and 2.5.0 is published. Another review is running the updates.";
const PLUGIN_NOTICE = "This plugin is 2.0.0 and 2.5.0 is published. Update: update-plugin";
const UPSTREAM_NOTICE =
  "openai/codex-plugin-cc moved from aaaaaaa (the commit this fork last reviewed) to bbbbbbb. Carry out \"When upstream moves\" from this fork's README.";

function failingUpdate() {
  return { status: 1, signal: null };
}

// `before` and `after` are what `codex --version` prints before and after an update command ran.
function carryOut(
  remote,
  { statePath = newStatePath(), env, before = "codex-cli 0.177.4", after = "codex-cli 0.180.0", run = () => ({ status: 0, signal: null }), ...overrides } = {}
) {
  const commands = [];
  const notices = carryOutMaintenance(
    findWork({ config: CONFIG, remote, codexVersionText: "codex-cli 0.177.4", pluginVersion: "2.0.0" }),
    {
      env: maintenanceEnv(statePath, env),
      run: (command) => {
        commands.push(command);
        return run(command);
      },
      readCodexVersion: () => (commands.length > 0 ? after : before),
      pluginInstalled: () => false,
      ...overrides
    }
  );
  return { notices, commands, lockPath: `${statePath}.lock` };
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
    after: "codex-cli 0.177.4"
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
  const { notices } = carryOut({ codexCli: "0.180.0" }, { after: "codex-cli 0.177.4" });

  assert.deepEqual(notices, [
    "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update ran and the installed version is still 0.177.4: update-codex-cli"
  ]);
});

test("a Codex CLI update that installs a newer version than the one looked up counts as done", () => {
  const { notices } = carryOut({ codexCli: "0.180.0" }, { after: "codex-cli 0.181.2" });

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
  const statePath = newStatePath();
  fs.mkdirSync(`${statePath}.lock`);

  const { notices, commands } = carryOut(BEHIND, { statePath });

  assert.deepEqual(commands, []);
  assert.deepEqual(notices, [CLI_BUSY, PLUGIN_BUSY, UPSTREAM_NOTICE]);
  assert.equal(fs.existsSync(`${statePath}.lock`), true);
});

for (const { title, minutesOld, commandsRun, lockLeft } of [
  { title: "a lock older than ten minutes is taken over", minutesOld: 11, commandsRun: ["update-codex-cli"], lockLeft: false },
  { title: "a lock of nine minutes old is still another review's", minutesOld: 9, commandsRun: [], lockLeft: true }
]) {
  test(title, () => {
    const statePath = newStatePath();
    const lockPath = `${statePath}.lock`;
    const takenAt = later(-minutesOld * 60 * 1000);
    fs.mkdirSync(lockPath);
    fs.utimesSync(lockPath, takenAt, takenAt);

    const { commands } = carryOut({ codexCli: "0.180.0" }, { statePath, now: NOW });

    assert.deepEqual(commands, commandsRun);
    assert.equal(fs.existsSync(lockPath), lockLeft);
  });
}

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

test("a review carries out the updates itself, once, and reports what it did", async (t) => {
  const { base } = await serve(t, answerWith({ ...NEWER_CLI, "/plugin": { version: "99.0.0" } }));
  const { repo, env, stateDir } = makeReviewSetup(base, {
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
});

test("a Codex CLI that another review updated in the meantime is not updated again", () => {
  const { notices, commands } = carryOut({ codexCli: "0.180.0" }, { before: "codex-cli 0.180.0" });

  assert.deepEqual(commands, []);
  assert.deepEqual(notices, ["Codex CLI was updated from 0.177.4 to 0.180.0 by another review."]);
});

test("a Codex CLI that an update broke is not reported as updated to the Node version in its crash", async (t) => {
  const { base } = await serve(t, answerWith(NEWER_CLI));
  let update;
  const { repo, env } = makeReviewSetup(base, {
    mode: "on",
    codexUpdate: (binDir) => (update = `printf '#!/usr/bin/env node\\nthrow new Error("broken install");\\n' > "${binDir}/codex"`)
  });

  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).maintenance, [
    `Codex CLI 0.177.4 is installed and 0.180.0 is available. The update ran and the installed version cannot be read: ${update}`
  ]);
});

test("a review without usage left runs no update", async (t) => {
  const { base } = await serve(t, answerWith(NEWER_CLI));
  const { repo, env, stateDir } = makeReviewSetup(base, { behavior: "usage-exhausted", mode: "on", codexUpdate: WRITE_CLI_UPDATE });
  fs.writeFileSync(
    env.CODEX_PLUGIN_MAINTENANCE_STATE,
    JSON.stringify({ checkedAt: new Date().toISOString(), remote: { codexCli: "0.180.0", plugin: "0.0.1", upstreamSha: REVIEWED_SHA } })
  );

  const result = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(result.status, 1, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.usageLimitReached, true);
  assert.equal(payload.maintenance.length, 1);
  assert.match(payload.maintenance[0], /^Codex CLI 0\.177\.4 is installed and 0\.180\.0 is available\. Update: /);
  assert.deepEqual(updatesRun(stateDir), []);
});

test("a plugin version that Claude Code has installed next to this one is not installed again", async (t) => {
  const { base } = await serve(t, answerWith({ ...UP_TO_DATE, "/plugin": { version: "99.0.0" } }));
  const { repo, env, stateDir } = makeReviewSetup(base, { mode: "on", pluginUpdate: WRITE_PLUGIN_UPDATE });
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
});

test("a Codex CLI whose version cannot be read after the update is reported, and the other updates go on", () => {
  const { notices } = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { after: "not found" });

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
  const statePath = newStatePath();
  const failing = { statePath, run: failingUpdate };
  const first = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, failing);

  const second = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });

  assert.equal(first.notices[0], "Codex CLI 0.177.4 is installed and 0.180.0 is available. The update failed (exit 1): update-codex-cli");
  assert.deepEqual(second.commands, []);
  assert.deepEqual(second.notices, [CLI_FAILED_EARLIER, PLUGIN_FAILED_EARLIER]);
});

test("an update that left the old version installed is not run again at the next review", () => {
  const statePath = newStatePath();
  carryOut({ codexCli: "0.180.0" }, { statePath, after: "codex-cli 0.177.4" });

  const second = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(second.commands, []);
  assert.deepEqual(second.notices, [CLI_FAILED_EARLIER]);
});

test("a failed update of one item does not hold back the other, and a newer version is tried at once", () => {
  const statePath = newStatePath();
  carryOut({ codexCli: "0.180.0" }, { statePath, run: failingUpdate });

  const otherItem = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });
  const newerVersion = carryOut({ codexCli: "0.181.0" }, { statePath, after: "codex-cli 0.181.0" });

  assert.deepEqual(otherItem.commands, ["update-plugin"]);
  assert.deepEqual(newerVersion.commands, ["update-codex-cli"]);
  assert.deepEqual(newerVersion.notices, ["Codex CLI updated from 0.177.4 to 0.181.0."]);
});

for (const [title, remote, overrides] of [
  ["an update that succeeded", { codexCli: "0.180.0" }, {}],
  ["a Codex CLI that another review updated", { codexCli: "0.180.0" }, { before: "codex-cli 0.180.0" }],
  ["a plugin version that is installed already", { plugin: "2.5.0" }, { pluginInstalled: () => true }]
]) {
  test(`${title} leaves no failure behind, and the stored lookup stays as it was`, () => {
    const statePath = newStatePath();
    const stored = { checkedAt: "2026-12-26T12:00:00.000Z", remote: { codexCli: "0.180.0", plugin: "2.0.0", upstreamSha: REVIEWED_SHA } };
    fs.writeFileSync(statePath, JSON.stringify(stored));

    carryOut(remote, { statePath, ...overrides });

    assert.deepEqual(JSON.parse(fs.readFileSync(statePath, "utf8")), stored);
  });
}

test("the next lookup forgets a failed update, so it is tried again", async () => {
  const statePath = newStatePath();
  await check({ statePath, fetchJson: fakeFetch(NEWER_CLI), now: NOW });
  carryOut({ codexCli: "0.180.0" }, { statePath, run: failingUpdate });
  const beforeLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  await check({ statePath, fetchJson: fakeFetch(NEWER_CLI), now: later(8 * DAY_MS) });
  const afterLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(beforeLookup.commands, []);
  assert.deepEqual(afterLookup.commands, ["update-codex-cli"]);
});

test("a lookup that misses a source keeps a failed update from running again", async () => {
  const statePath = newStatePath();
  await check({ statePath, fetchJson: fakeFetch(NEWER_CLI), now: NOW });
  carryOut({ codexCli: "0.180.0" }, { statePath, run: failingUpdate });

  await check({
    statePath,
    fetchJson: fakeFetch({ ...NEWER_CLI, "/codex": undefined }),
    now: later(8 * DAY_MS)
  });
  const afterLookup = carryOut({ codexCli: "0.180.0" }, { statePath });

  assert.deepEqual(afterLookup.commands, []);
});

test("updates start only within the window after the review started", () => {
  const late = carryOut(BEHIND, { now: NOW, reviewStartedAt: later(-301 * 1000) });
  const inTime = carryOut(BEHIND, { now: NOW, reviewStartedAt: later(-299 * 1000) });

  assert.deepEqual(late.commands, []);
  assert.deepEqual(late.notices, [CLI_NOTICE, PLUGIN_NOTICE, UPSTREAM_NOTICE]);
  assert.equal(fs.existsSync(late.lockPath), false);
  assert.deepEqual(inTime.commands, ["update-codex-cli", "update-plugin"]);
});

test("a review that runs no update still says which update failed earlier", () => {
  const statePath = newStatePath();
  carryOut({ codexCli: "0.180.0" }, { statePath, run: failingUpdate });

  const late = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath, now: NOW, reviewStartedAt: later(-301 * 1000) });
  fs.mkdirSync(`${statePath}.lock`);
  const besideAnotherReview = carryOut({ codexCli: "0.180.0", plugin: "2.5.0" }, { statePath });

  assert.deepEqual(late.commands, []);
  assert.deepEqual(late.notices, [CLI_FAILED_EARLIER, PLUGIN_NOTICE]);
  assert.deepEqual(besideAnotherReview.commands, []);
  assert.deepEqual(besideAnotherReview.notices, [CLI_FAILED_EARLIER, PLUGIN_BUSY]);
});

test("a review that took longer than the window runs no update and names the command", async (t) => {
  const { base } = await serve(t, answerWith(NEWER_CLI));
  const { repo, env, stateDir } = makeReviewSetup(base, {
    behavior: "slow-review",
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
});

test("a failing update leaves the review as it is and is run once over two reviews", async (t) => {
  const { base } = await serve(t, answerWith(NEWER_CLI));
  const { repo, env, stateDir } = makeReviewSetup(base, {
    mode: "on",
    codexUpdate: (binDir, dir) => `echo tried >> "${path.join(dir, "updates.log")}"; exit 7`
  });

  const first = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });
  const second = await runAsync("node", [SCRIPT, "adversarial-review", "--json"], { cwd: repo, env });

  assert.equal(first.status, 0, first.stderr);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(first.stdout).result.verdict, "needs-attention");
  assert.match(JSON.parse(first.stdout).maintenance[0], /The update failed \(exit 7\): /);
  assert.match(JSON.parse(second.stdout).maintenance[0], /The update failed at an earlier review and is tried again after the next lookup: /);
  assert.deepEqual(updatesRun(stateDir), ["tried"]);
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

test("an update that runs out of time is stopped together with the programs it started", async () => {
  const pidFile = path.join(makeTempDir(), "started.pid");

  const result = runShell(`sleep 30 & echo $! > "${pidFile}"; wait`, 500);

  const started = Number(fs.readFileSync(pidFile, "utf8"));
  try {
    assert.equal(result.signal, "SIGTERM");
    // The kill is sent before runShell returns; the system needs a moment to end the program.
    assert.ok(await waitFor(() => !alive(started), 2000), "the program the update started is still running");
  } finally {
    if (alive(started)) {
      process.kill(started, "SIGKILL");
    }
  }
});

test("an update that ends in time keeps its exit status", () => {
  assert.equal(runShell("exit 0", 5000).status, 0);
  assert.equal(runShell("exit 7", 5000).status, 7);
});
