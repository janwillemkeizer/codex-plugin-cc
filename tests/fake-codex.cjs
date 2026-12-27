#!/usr/bin/env node
// A stand-in for the Codex CLI. installFakeCodex copies it to <binDir>/codex; its behavior and its
// state live in JSON files beside it.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");

const STATE_PATH = path.join(__dirname, "fake-codex-state.json");
const BEHAVIOR = JSON.parse(fs.readFileSync(path.join(__dirname, "fake-codex-config.json"), "utf8")).behavior;
const SUBAGENT_BEHAVIORS = ["with-subagent", "with-late-subagent-message", "with-slow-subagent", "subagent-error"];

const NO_USAGE_ANSWER = ["logged-out", "own-provider", "usage-read-refused", "account-read-hangs", "account-read-refused"];

const state = { nextThreadId: 1, nextTurnId: 1, lastThreadStart: null, lastTurnStart: null };

function saveState() {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state));
}

function send(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

function buildTurn(id, status = "inProgress") {
  return { id, status, items: [], error: null };
}

function reviewPayload() {
  if (BEHAVIOR === "adversarial-clean") {
    return JSON.stringify({ verdict: "approve", summary: "No material issues found.", findings: [], next_steps: [] });
  }

  return JSON.stringify({
    verdict: "needs-attention",
    summary: "One adversarial concern surfaced.",
    findings: [
      {
        severity: "high",
        title: "Missing empty-state guard",
        body: "The change assumes data is always present.",
        file: "src/app.js",
        line_start: 4,
        line_end: 6,
        confidence: 0.87,
        recommendation: "Handle empty collections before indexing."
      }
    ],
    next_steps: ["Add an empty-state test."]
  });
}

function rateLimits() {
  const exhausted = BEHAVIOR.startsWith("usage-exhausted");
  return {
    ordinaryUsageAllowed: BEHAVIOR === "usage-unknown" ? null : !exhausted,
    rateLimits: {
      primary: { usedPercent: exhausted ? 100 : 21, windowDurationMins: 300, resetsAt: 1798331795 },
      secondary: { usedPercent: 4, windowDurationMins: 10080, resetsAt: 1798900000 },
      credits: {
        hasCredits: BEHAVIOR === "usage-exhausted-with-credits",
        unlimited: BEHAVIOR === "usage-exhausted-unlimited-credits",
        balance: null
      },
      rateLimitReachedType: exhausted ? "rate_limit_reached" : null
    }
  };
}

function sendTurnStarted(threadId, turnId) {
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
}

function sendTurnCompleted(threadId, turnId, status = "completed") {
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, status) } });
}

function sendMessage(threadId, turnId, text, phase = "final_answer") {
  send({ method: "item/completed", params: { threadId, turnId, item: { type: "agentMessage", id: "msg_" + turnId, text, phase } } });
}

function sendAsyncQuestion(threadId, turnId) {
  const item = { type: "agentMessage", text: "Is this on purpose?", phase: "final_answer", delivery: "async" };
  sendItem("completed", threadId, turnId, item);
}

function sendRerouted(threadId, turnId) {
  const params = { threadId, turnId, fromModel: "gpt-default", toModel: "gpt-other", reason: "highRiskCyberActivity" };
  send({ method: "model/rerouted", params });
}

function sendError(threadId, turnId, willRetry, message, codexErrorInfo = "other") {
  send({ method: "error", params: { threadId, turnId, willRetry, error: { message, codexErrorInfo } } });
}

function sendItem(lifecycle, threadId, turnId, item) {
  send({ method: "item/" + lifecycle, params: { threadId, turnId, item: { id: "item_" + item.type, ...item } } });
}

function collabToolCall(lifecycle, threadId, turnId, subThreadId) {
  return {
    method: lifecycle === "started" ? "item/started" : "item/completed",
    params: {
      threadId,
      turnId,
      item: {
        type: "collabAgentToolCall",
        id: "collab_" + turnId,
        tool: "wait",
        status: lifecycle === "started" ? "inProgress" : "completed",
        senderThreadId: threadId,
        receiverThreadIds: [subThreadId],
        prompt: "Challenge the implementation approach"
      }
    }
  };
}

function runSubagentTurn(threadId, turnId, subThreadId, subTurnId, payload) {
  sendTurnStarted(threadId, turnId);
  send(collabToolCall("started", threadId, turnId, subThreadId));
  if (BEHAVIOR === "with-late-subagent-message") {
    sendMessage(threadId, turnId, payload);
  }
  sendTurnStarted(subThreadId, subTurnId);
  sendRerouted(subThreadId, subTurnId);
  sendMessage(subThreadId, subTurnId, "The design assumes retries are harmless.", "analysis");
  if (BEHAVIOR === "subagent-error") {
    sendError(subThreadId, subTurnId, false, "subagent stream dropped");
  }
  sendTurnCompleted(subThreadId, subTurnId);
  send(collabToolCall("completed", threadId, turnId, subThreadId));
  if (BEHAVIOR !== "with-late-subagent-message") {
    sendMessage(threadId, turnId, payload);
  }
  sendTurnCompleted(threadId, turnId);
}

// The main thread answers while its subagent works, and answers again once that has ended.
function runSlowSubagentTurn(threadId, turnId, subThreadId, subTurnId, payload) {
  sendTurnStarted(threadId, turnId);
  send(collabToolCall("started", threadId, turnId, subThreadId));
  sendTurnStarted(subThreadId, subTurnId);
  sendMessage(threadId, turnId, JSON.stringify({ verdict: "approve", summary: "Not finished yet.", findings: [], next_steps: [] }));
  setTimeout(() => {
    send(collabToolCall("completed", threadId, turnId, subThreadId));
    sendTurnCompleted(subThreadId, subTurnId);
    sendMessage(threadId, turnId, payload);
    sendTurnCompleted(threadId, turnId);
  }, 500);
}

// What goes on once the client has refused the request with id "approval-1".
let onRefusal = null;

function runPlainTurn(threadId, turnId, payload) {
  const answer = () => {
    sendMessage(threadId, turnId, payload);
    sendTurnCompleted(threadId, turnId);
  };

  sendTurnStarted(threadId, turnId);
  switch (BEHAVIOR) {
    case "asks-approval":
      onRefusal = answer;
      send({ id: "approval-1", method: "item/commandExecution/requestApproval", params: { threadId, turnId } });
      break;
    case "uses-tools":
      process.on("exit", () => fs.writeSync(2, "WARNING: proceeding, even though we could not update PATH: denied\n\nA note of Codex.  \n"));
      sendItem("started", threadId, turnId, { type: "commandExecution", command: "git  diff\n--stat", status: "inProgress" });
      sendItem("completed", threadId, turnId, { type: "commandExecution", command: "x".repeat(97), status: "failed", exitCode: 0 });
      sendItem("completed", threadId, turnId, { type: "commandExecution", command: "y".repeat(96), status: "declined", exitCode: null });
      sendItem("started", threadId, turnId, { type: "mcpToolCall", server: "docs", tool: "search", status: "inProgress" });
      sendItem("completed", threadId, turnId, { type: "mcpToolCall", server: "docs", tool: "search", status: "completed" });
      sendItem("started", threadId, turnId, { type: "dynamicToolCall", tool: "look", status: "inProgress" });
      sendItem("completed", threadId, turnId, { type: "dynamicToolCall", tool: "look", status: "completed" });
      sendItem("started", threadId, turnId, { type: "webSearch", query: "node  epipe" });
      answer();
      break;
    case "beside-another-thread":
      sendMessage(threadId, turnId, payload);
      sendMessage("thr_other", "turn_other", "Of another thread.");
      sendTurnCompleted("thr_other", "turn_other", "failed");
      sendTurnCompleted(threadId, turnId);
      break;
    case "only-commentary":
      sendMessage(threadId, turnId, "Reading the diff first.", "commentary");
      sendTurnCompleted(threadId, turnId);
      break;
    case "commentary-after-answer":
      sendMessage(threadId, turnId, payload);
      sendMessage(threadId, turnId, "That was the review.", "commentary");
      sendTurnCompleted(threadId, turnId);
      break;
    case "other-text-after-answer":
      sendMessage(threadId, turnId, payload);
      sendItem("completed", threadId, turnId, { type: "plan", text: "Look at the tests as well." });
      sendMessage(threadId, turnId, "");
      sendTurnCompleted(threadId, turnId);
      break;
    // A question that does not wait for its answer: Codex gives it the phase of a final answer.
    case "async-question":
      sendAsyncQuestion(threadId, turnId);
      setTimeout(answer, 700);
      break;
    case "async-question-after-answer":
      sendMessage(threadId, turnId, payload);
      sendAsyncQuestion(threadId, turnId);
      sendTurnCompleted(threadId, turnId);
      break;
    case "answers-in-other-json":
      sendMessage(threadId, turnId, '{"verdict":"approve"}');
      sendTurnCompleted(threadId, turnId);
      break;
    case "answers-in-prose":
      sendMessage(threadId, turnId, "Looks good to me.");
      sendTurnCompleted(threadId, turnId);
      break;
    case "other-model":
      sendRerouted(threadId, turnId);
      answer();
      break;
    // Codex names the reason in the turn itself: no error notification comes before it.
    case "turn-interrupted":
      sendMessage(threadId, turnId, "Reading the diff first.", "commentary");
      send({
        method: "turn/completed",
        params: { threadId, turn: { ...buildTurn(turnId, "interrupted"), error: { message: "The token budget is spent.", codexErrorInfo: null } } }
      });
      break;
    case "turn-interrupted-silently":
      sendTurnCompleted(threadId, turnId, "interrupted");
      break;
    case "turn-fails":
      sendError(threadId, turnId, true, "stream disconnected");
      sendTurnCompleted(threadId, turnId, "failed");
      break;
    // No turn/completed follows an error without a retry: the error alone has to end the review.
    case "usage-limit-mid-turn":
      sendError(threadId, turnId, false, "You've hit your usage limit. Try again at 1:36 AM.", "usageLimitExceeded");
      break;
    case "usage-limit-after-commentary":
      sendMessage(threadId, turnId, "Reading the diff first.", "commentary");
      sendError(threadId, turnId, false, "You've hit your usage limit. Try again at 1:36 AM.", "usageLimitExceeded");
      break;
    case "spend-limit-mid-turn":
      sendError(threadId, turnId, false, "The project budget is spent.", "projectSpendLimitExceeded");
      break;
    case "gateway-limit-mid-turn":
      sendError(threadId, turnId, false, "The gateway budget is spent.", "gatewaySpendLimitExceeded");
      break;
    case "fatal-error-mid-turn":
      sendError(threadId, turnId, false, "The model was not found.", "modelNotFound");
      break;
    case "never-completes":
      break;
    case "slow-review":
      setTimeout(answer, 1500);
      break;
    case "retried-error":
      sendError(threadId, turnId, true, "Reconnecting... 1/5");
      answer();
      break;
    case "with-reasoning":
      send({
        method: "item/completed",
        params: {
          threadId,
          turnId,
          item: {
            type: "reasoning",
            id: "reasoning_" + turnId,
            summary: ["Inspected the prompt, gathered evidence, and checked the highest-risk paths first."],
            content: []
          }
        }
      });
      answer();
      break;
    default:
      answer();
  }
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  // An update command in a test writes this file: it stands for the newly installed CLI.
  const installed = path.join(__dirname, "fake-codex-version");
  const version = fs.existsSync(installed) ? fs.readFileSync(installed, "utf8").trim() : process.env.FAKE_CODEX_VERSION;
  console.log("codex-cli " + (version || "test"));
  process.exit(0);
}
if (args[0] === "app-server" && BEHAVIOR === "without-app-server") {
  console.error("error: unrecognized subcommand 'app-server'");
  process.exit(2);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}

saveState();
if (BEHAVIOR === "does-not-stop") {
  process.on("SIGTERM", () => {});
  // It ends by itself after the time a test waits, so a test that fails leaves no process behind.
  setTimeout(() => process.exit(), 12000);
}

if (BEHAVIOR === "stops-slowly") {
  process.stdin.on("end", () => setTimeout(() => fs.writeSync(2, "Stopped in good order.\n"), 200));
}

if (BEHAVIOR === "closes-stderr-first") {
  process.stdin.on("end", () => {
    fs.closeSync(2);
    setTimeout(() => {}, 30);
  });
}

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id === "approval-1") {
    if (message.error) {
      onRefusal();
    }
    return;
  }

  switch (message.method) {
    case "initialize":
      if (BEHAVIOR === "refuses-client") {
        send({ id: message.id, error: { code: -32600, message: "This client is too old." } });
        break;
      }
      if (BEHAVIOR === "speaks-no-json") {
        console.log("Welcome to Codex");
        break;
      }
      send({ id: message.id, result: { userAgent: "fake-codex-app-server", codexHome: "/home/user/.codex" } });
      break;

    case "initialized":
      break;

    case "account/read":
      if (BEHAVIOR === "account-read-hangs") {
        // No answer at all: the review has to start without one.
      } else if (BEHAVIOR === "account-read-refused") {
        send({ id: message.id, error: { code: -32601, message: "Unsupported method: account/read" } });
      } else {
        const known = !["logged-out", "own-provider"].includes(BEHAVIOR);
        send({ id: message.id, result: { account: known ? { type: "chatgpt" } : null, requiresOpenaiAuth: BEHAVIOR !== "own-provider" } });
      }
      break;

    case "account/rateLimits/read":
      if (BEHAVIOR === "usage-read-hangs") {
        // No answer at all: the review has to start without one.
      } else if (BEHAVIOR === "dies-on-usage-question") {
        process.exit(3);
      } else if (NO_USAGE_ANSWER.includes(BEHAVIOR)) {
        send({ id: message.id, error: { code: -32600, message: "codex account authentication required to read rate limits" } });
      } else {
        send({ id: message.id, result: rateLimits() });
      }
      break;

    case "config/read":
      send({ id: message.id, result: { config: { mcp_servers: { docs: { command: "docs" } } }, origins: {} } });
      break;

    case "thread/start": {
      if (BEHAVIOR === "refuses-thread") {
        send({ id: message.id, error: { code: -32600, message: "The model gpt-old is not available." } });
        break;
      }
      const threadId = "thr_" + state.nextThreadId++;
      state.lastThreadStart = message.params;
      saveState();
      send({ id: message.id, result: { thread: { id: threadId, cwd: message.params.cwd }, model: message.params.model ?? "gpt-default", reasoningEffort: "low", activePermissionProfile: BEHAVIOR === "ignores-permissions" ? null : { id: message.params.config.default_permissions, extends: ":read-only" } } });
      send({ method: "thread/started", params: { thread: { id: threadId } } });
      if (BEHAVIOR === "dies-during-prompt") {
        process.stdin.pause();
        setTimeout(() => process.exit(3), 200);
      }
      break;
    }

    case "turn/start": {
      const threadId = message.params.threadId;
      const turnId = "turn_" + state.nextTurnId++;
      state.lastTurnStart = {
        model: message.params.model,
        effort: message.params.effort,
        outputSchema: message.params.outputSchema,
        prompt: message.params.input.map((item) => item.text).join("\n")
      };
      saveState();
      if (BEHAVIOR.startsWith("dies-with-a-reason")) {
        // A process that Codex started still holds its stderr: it writes the reason, or never lets go.
        const script = BEHAVIOR.endsWith("too-late") ? "sleep 4" : "sleep 0.1; echo panicked at core.rs >&2";
        spawn("sh", ["-c", script], { stdio: ["ignore", "ignore", "inherit"], detached: true });
        setTimeout(() => process.exit(3), 30);
        break;
      }
      const accept = () => send({ id: message.id, result: { turn: buildTurn(turnId) } });
      if (BEHAVIOR === "dies-mid-turn") {
        accept();
        process.stdout.write("", () => process.exit(3));
      } else if (SUBAGENT_BEHAVIORS.includes(BEHAVIOR)) {
        // The answer to the request and the first notifications arrive together.
        process.stdout.cork();
        process.nextTick(() => process.stdout.uncork());
        accept();
        const subThreadId = "thr_" + state.nextThreadId++;
        const subTurnId = "turn_" + state.nextTurnId++;
        saveState();
        const runTurn = BEHAVIOR === "with-slow-subagent" ? runSlowSubagentTurn : runSubagentTurn;
        runTurn(threadId, turnId, subThreadId, subTurnId, reviewPayload());
      } else {
        accept();
        runPlainTurn(threadId, turnId, reviewPayload());
      }
      break;
    }

    default:
      send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
      break;
  }
});
