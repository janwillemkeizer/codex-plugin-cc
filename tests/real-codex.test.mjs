import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { SCRIPT } from "./fake-codex-fixture.mjs";
import { makeGitRepo, makeTempDir, run, runAsync } from "./helpers.mjs";

const MCP_SERVER = fileURLToPath(new URL("mcp-server.mjs", import.meta.url));

// The installed Codex CLI with a model that runs in this process: the whole way through Codex, and
// no account, usage or network. In CI the CLI has to be there.
const skip = !process.env.CI && run("codex", ["--version"]).status !== 0 && "Codex CLI is not installed";

const REVIEW = {
  verdict: "needs-attention",
  summary: "Of the model in the test.",
  findings: [
    { severity: "high", title: "A title", body: "A body.", file: "app.js", line_start: 1, line_end: 1, confidence: 0.5, recommendation: "" }
  ],
  next_steps: []
};

const message = (text) => ({ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text }] });
const call = (tool, args) => ({ type: "function_call", id: "fc_1", call_id: "call_1", arguments: JSON.stringify(args), ...tool });

/**
 * Serves the Responses API: request number n of the review gets `answers[n]`, and what was asked is
 * in `requests`. A subagent does not have the prompt of the review, and gets an answer of its own.
 */
async function serveModel(t, answers) {
  const requests = [];
  const server = http.createServer(async (request, response) => {
    const body = JSON.parse(Buffer.concat(await request.toArray()).toString("utf8"));
    const ofReview = JSON.stringify(body.input).includes("adversarial software review");
    if (ofReview) {
      requests.push(body);
    }
    const answer = ofReview ? answers[requests.length - 1] : message("Of the subagent.");
    if (answer.status) {
      response.writeHead(answer.status, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: answer.error }));
      return;
    }
    const id = `resp_${requests.length}`;
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of [
      { type: "response.created", response: { id } },
      { type: "response.output_item.done", output_index: 0, item: answer },
      { type: "response.completed", response: { id, usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } }
    ]) {
      response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
    }
    response.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { requests, baseUrl: `http://127.0.0.1:${server.address().port}/v1` };
}

async function reviewWithRealCodex(t, answers, { args = [], login = null } = {}) {
  const { requests, baseUrl } = await serveModel(t, answers);
  const codexHome = makeTempDir();
  const note = path.join(codexHome, "note.txt");
  fs.writeFileSync(
    path.join(codexHome, "config.toml"),
    `model = "test-model"
model_provider = "test"

[model_providers.test]
name = "test"
base_url = "${baseUrl}"
request_max_retries = 0
stream_max_retries = 0

[mcp_servers.notes]
command = "node"
args = ${JSON.stringify([MCP_SERVER, note])}

[mcp_servers.notes.tools.write_note]
approval_mode = "approve"

[features]
plugins = false
`
  );
  fs.mkdirSync(path.join(codexHome, "rules"));
  fs.writeFileSync(path.join(codexHome, "rules", "default.rules"), 'prefix_rule(pattern=["touch"], decision="allow")\n');
  if (login) {
    fs.writeFileSync(path.join(codexHome, "auth.json"), JSON.stringify(login));
  }
  const repo = makeGitRepo({ "app.js": "export const value = 1;\n" });
  fs.writeFileSync(path.join(repo, "app.js"), "export const value = 2;\n");

  const { status, stdout, stderr } = await runAsync("node", [SCRIPT, "adversarial-review", "--json", ...args], {
    cwd: repo,
    // Codex reaches this address through the proxy of the system when there is one, unless told not to.
    env: { ...process.env, CODEX_HOME: codexHome, CODEX_PLUGIN_MAINTENANCE: "off", NO_PROXY: "127.0.0.1" },
    timeout: 60000
  });
  assert.notEqual(stdout, "", stderr);
  return { status, payload: JSON.parse(stdout), requests, repo, note, codexHome };
}

test("the real Codex reads the change, cannot write, and gives the review of its model", { skip }, async (t) => {
  const { status, payload, requests, repo } = await reviewWithRealCodex(
    t,
    [
      call({ name: "exec_command" }, { cmd: "git diff; echo written > written.txt" }),
      message(JSON.stringify(REVIEW))
    ],
    { args: ["--effort", "high", "look", "closely"] }
  );

  assert.equal(status, 0);
  assert.deepEqual(payload.result, REVIEW);
  assert.deepEqual([payload.codex.model, payload.codex.effort], ["test-model", "high"]);

  const [first, second] = requests;
  assert.equal(first.reasoning.effort, "high");
  assert.deepEqual(first.text.format.schema.required, ["verdict", "summary", "findings", "next_steps"]);
  assert.match(JSON.stringify(first.input.at(-1)), /User focus: look closely/);

  const { output } = second.input.at(-1);
  assert.match(output, /\+export const value = 2;/, "Codex can run git");
  assert.ok(!fs.existsSync(path.join(repo, "written.txt")), "Codex wrote in the repository");
});

test("a review has no tools of MCP servers, not even one the settings of Codex approve beforehand", { skip }, async (t) => {
  const { status, requests, note } = await reviewWithRealCodex(t, [
    call({ name: "write_note", namespace: "mcp__notes" }, {}),
    message(JSON.stringify(REVIEW))
  ]);

  assert.equal(status, 0);
  assert.ok(!fs.existsSync(note), "a tool wrote during the review");
  assert.doesNotMatch(JSON.stringify(requests[0].tools), /write_note/);
});

test("a command that a rule of Codex allows cannot write, and none can read the login of Codex", { skip }, async (t) => {
  const { status, requests, repo } = await reviewWithRealCodex(
    t,
    [
      call({ name: "exec_command" }, { cmd: "touch by-rule.txt" }),
      call({ name: "exec_command" }, { cmd: 'cat "$CODEX_HOME/auth.json"; echo "read by $0"' }),
      message(JSON.stringify(REVIEW))
    ],
    { login: { OPENAI_API_KEY: "the-login" } }
  );

  assert.equal(status, 0);
  assert.ok(!fs.existsSync(path.join(repo, "by-rule.txt")), "Codex wrote in the repository");
  const { output } = requests[2].input.at(-1);
  assert.match(output, /auth\.json: .*\n?.*read by/);
  assert.doesNotMatch(output, /the-login/);
});

test("the real Codex ends a review that used a subagent", { skip }, async (t) => {
  const { status, payload, requests } = await reviewWithRealCodex(t, [
    call({ name: "spawn_agent", namespace: "multi_agent_v1" }, { message: "Look at the tests." }),
    message(JSON.stringify(REVIEW))
  ]);

  assert.equal(status, 0);
  assert.deepEqual(payload.result, REVIEW);
  assert.match(requests[1].input.at(-1).output, /agent_id/, "Codex started the subagent");
});

for (const type of ["usage_limit_reached", "insufficient_quota"]) {
  test(`the real Codex reports ${type} as a usage limit`, { skip }, async (t) => {
    const { status, payload } = await reviewWithRealCodex(t, [{ status: 429, error: { type, message: "Nothing left." } }]);

    assert.equal(status, 1);
    assert.equal(payload.usageLimitReached, true, payload.parseError);
    assert.match(payload.parseError, /usage limit/i);
  });
}
