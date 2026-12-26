import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeCodex } from "./fake-codex-fixture.mjs";
import { initGitRepo, makeTempDir, run, runAsync } from "./helpers.mjs";
import {
  buildNotices,
  checkMaintenance,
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
  codexCli: { latestUrl: "https://registry.test/codex", update: "npm install -g @openai/codex@latest" },
  plugin: { manifestUrl: "https://fork.test/plugin.json", update: "claude plugin update codex@openai-codex" },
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

function check(overrides = {}) {
  return checkMaintenance({
    env: {},
    config: CONFIG,
    statePath: path.join(makeTempDir(), "state", "maintenance.json"),
    codexVersionText: "codex-cli 0.177.4",
    pluginVersion: "2.0.0",
    now: new Date("2026-12-26T12:00:00Z"),
    fetchJson: fakeFetch(UP_TO_DATE),
    ...overrides
  });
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
    "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: npm install -g @openai/codex@latest"
  ]);
});

test("a newer plugin on the fork gives a notice with both versions and the update command", async () => {
  const notices = await check({
    fetchJson: fakeFetch({ ...UP_TO_DATE, "https://fork.test/plugin.json": { version: "2.1.0" } })
  });

  assert.deepEqual(notices, [
    "This plugin is 2.0.0 and 2.1.0 is published. Update: claude plugin update codex@openai-codex"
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
    "openai/codex-plugin-cc moved from aaaaaaa (the commit this fork last reviewed) to bbbbbbb. Read what changed and set upstream.reviewedSha in maintenance.json."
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
  assert.deepEqual(first, ["This plugin is 2.0.0 and 2.1.0 is published. Update: claude plugin update codex@openai-codex"]);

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

test("buildNotices ignores a stored answer that is older than what is installed", () => {
  const notices = buildNotices({
    config: CONFIG,
    remote: { codexCli: "0.170.0", plugin: "1.9.0", upstreamSha: CONFIG.upstream.reviewedSha },
    codexVersionText: "codex-cli 0.177.4",
    pluginVersion: "2.0.0"
  });

  assert.deepEqual(notices, []);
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

function makeReviewSetup(base, behavior = "review-ok") {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const stateDir = makeTempDir();
  installFakeCodex(binDir, behavior);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello again\n");

  const configPath = path.join(stateDir, "config.json");
  fs.writeFileSync(
    configPath,
    JSON.stringify({
      intervalDays: 7,
      codexCli: { latestUrl: `${base}/codex`, update: "npm install -g @openai/codex@latest" },
      plugin: { manifestUrl: `${base}/plugin`, update: "claude plugin update codex@openai-codex" },
      upstream: { repo: "openai/codex-plugin-cc", commitUrl: `${base}/upstream`, reviewedSha: "a".repeat(40) }
    })
  );

  return {
    repo,
    env: {
      ...buildEnv(binDir),
      CODEX_PLUGIN_MAINTENANCE: "on",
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
      const notice = "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: npm install -g @openai/codex@latest";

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
      "Codex CLI 0.177.4 is installed and 0.180.0 is available. Update: npm install -g @openai/codex@latest"
    ]);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
