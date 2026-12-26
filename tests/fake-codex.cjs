#!/usr/bin/env node
// A stand-in for the Codex CLI. installFakeCodex copies it to <binDir>/codex; its behavior and its
// state live in JSON files beside it.
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");

const STATE_PATH = path.join(__dirname, "fake-codex-state.json");
const BEHAVIOR = JSON.parse(fs.readFileSync(path.join(__dirname, "fake-codex-config.json"), "utf8")).behavior;
const SUBAGENT_BEHAVIORS = ["with-subagent", "with-late-subagent-message", "with-subagent-no-main-turn-completed", "subagent-error"];

function loadState() {
  if (!fs.existsSync(STATE_PATH)) {
    return { nextThreadId: 1, nextTurnId: 1, appServerStarts: 0, lastTurnStart: null };
  }
  return JSON.parse(fs.readFileSync(STATE_PATH, "utf8"));
}

function saveState(state) {
  fs.writeFileSync(STATE_PATH, JSON.stringify(state, null, 2));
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

function finalAnswer(threadId, turnId, text) {
  return {
    method: "item/completed",
    params: { threadId, turnId, item: { type: "agentMessage", id: "msg_" + turnId, text, phase: "final_answer" } }
  };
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
  send({ method: "thread/started", params: { thread: { id: subThreadId, name: "design-challenger" } } });
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  send(collabToolCall("started", threadId, turnId, subThreadId));
  if (BEHAVIOR === "with-late-subagent-message") {
    send(finalAnswer(threadId, turnId, payload));
  }
  send({ method: "turn/started", params: { threadId: subThreadId, turn: buildTurn(subTurnId) } });
  send({
    method: "item/completed",
    params: {
      threadId: subThreadId,
      turnId: subTurnId,
      item: { type: "agentMessage", id: "msg_" + subTurnId, text: "The design assumes retries are harmless.", phase: "analysis" }
    }
  });
  if (BEHAVIOR === "subagent-error") {
    send({
      method: "error",
      params: { threadId: subThreadId, turnId: subTurnId, willRetry: false, error: { message: "subagent stream dropped", codexErrorInfo: "other" } }
    });
  }
  send({ method: "turn/completed", params: { threadId: subThreadId, turn: buildTurn(subTurnId, "completed") } });
  send(collabToolCall("completed", threadId, turnId, subThreadId));
  if (BEHAVIOR !== "with-late-subagent-message") {
    send(finalAnswer(threadId, turnId, payload));
  }
  if (BEHAVIOR !== "with-subagent-no-main-turn-completed") {
    send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
  }
}

function runPlainTurn(threadId, turnId, payload) {
  send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
  if (BEHAVIOR === "with-reasoning") {
    send({
      method: "item/completed",
      params: {
        threadId,
        turnId,
        item: {
          type: "reasoning",
          id: "reasoning_" + turnId,
          summary: [{ text: "Inspected the prompt, gathered evidence, and checked the highest-risk paths first." }],
          content: []
        }
      }
    });
  }
  send(finalAnswer(threadId, turnId, payload));
  send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
}

const args = process.argv.slice(2);
if (args[0] === "--version") {
  // An update command in a test writes this file: it stands for the newly installed CLI.
  const installed = path.join(__dirname, "fake-codex-version");
  const version = fs.existsSync(installed) ? fs.readFileSync(installed, "utf8").trim() : process.env.FAKE_CODEX_VERSION;
  console.log("codex-cli " + (version || "test"));
  process.exit(0);
}
if (args[0] === "app-server" && args[1] === "--help") {
  console.log("fake app-server help");
  process.exit(0);
}
if (args[0] !== "app-server") {
  process.exit(1);
}

const bootState = loadState();
bootState.appServerStarts += 1;
saveState(bootState);

readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) {
    return;
  }

  const message = JSON.parse(line);
  const state = loadState();

  switch (message.method) {
    case "initialize":
      send({ id: message.id, result: { userAgent: "fake-codex-app-server" } });
      break;

    case "initialized":
      break;

    case "account/rateLimits/read":
      if (BEHAVIOR === "usage-read-hangs") {
        // No answer at all: the review has to start without one.
      } else if (BEHAVIOR === "usage-read-unsupported") {
        send({ id: message.id, error: { code: -32601, message: "Unsupported method: account/rateLimits/read" } });
      } else {
        send({ id: message.id, result: rateLimits() });
      }
      break;

    case "thread/start": {
      const threadId = "thr_" + state.nextThreadId++;
      saveState(state);
      send({ id: message.id, result: { thread: { id: threadId, cwd: message.params.cwd } } });
      send({ method: "thread/started", params: { thread: { id: threadId } } });
      break;
    }

    case "turn/start": {
      const threadId = message.params.threadId;
      const turnId = "turn_" + state.nextTurnId++;
      state.lastTurnStart = {
        threadId,
        turnId,
        model: message.params.model ?? null,
        outputSchema: message.params.outputSchema ?? null,
        prompt: message.params.input.map((item) => item.text).join("\n")
      };
      saveState(state);
      send({ id: message.id, result: { turn: buildTurn(turnId) } });

      if (BEHAVIOR === "dies-mid-turn") {
        process.stdout.write("", () => process.exit(3));
      } else if (BEHAVIOR === "turn-fails") {
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
        send({ method: "error", params: { threadId, turnId, willRetry: true, error: { message: "stream disconnected", codexErrorInfo: "other" } } });
        send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "failed") } });
      } else if (BEHAVIOR === "usage-limit-mid-turn" || BEHAVIOR === "spend-limit-mid-turn" || BEHAVIOR === "fatal-error-mid-turn") {
        // No turn/completed follows: the error alone has to end the review.
        const errors = {
          "usage-limit-mid-turn": { message: "You've hit your usage limit. Try again at 1:36 AM.", codexErrorInfo: "usageLimitExceeded" },
          "spend-limit-mid-turn": { message: "The project budget is spent.", codexErrorInfo: "projectSpendLimitExceeded" },
          "fatal-error-mid-turn": { message: "The model was not found.", codexErrorInfo: "modelNotFound" }
        };
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
        send({ method: "error", params: { threadId, turnId, willRetry: false, error: errors[BEHAVIOR] } });
      } else if (BEHAVIOR === "usage-limit-after-commentary") {
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
        send({
          method: "item/completed",
          params: { threadId, turnId, item: { type: "agentMessage", id: "note_" + turnId, text: "Reading the diff first.", phase: "commentary" } }
        });
        send({
          method: "error",
          params: { threadId, turnId, willRetry: false, error: { message: "You've hit your usage limit. Try again at 1:36 AM.", codexErrorInfo: "usageLimitExceeded" } }
        });
      } else if (BEHAVIOR === "slow-review") {
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
        setTimeout(() => {
          send(finalAnswer(threadId, turnId, reviewPayload()));
          send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
        }, 1500);
      } else if (BEHAVIOR === "retried-error") {
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
        send({ method: "error", params: { threadId, turnId, willRetry: true, error: { message: "Reconnecting... 1/5", codexErrorInfo: "other" } } });
        send(finalAnswer(threadId, turnId, reviewPayload()));
        send({ method: "turn/completed", params: { threadId, turn: buildTurn(turnId, "completed") } });
      } else if (BEHAVIOR === "never-completes") {
        send({ method: "turn/started", params: { threadId, turn: buildTurn(turnId) } });
      } else if (SUBAGENT_BEHAVIORS.includes(BEHAVIOR)) {
        const subThreadId = "thr_" + state.nextThreadId++;
        const subTurnId = "turn_" + state.nextTurnId++;
        saveState(state);
        runSubagentTurn(threadId, turnId, subThreadId, subTurnId, reviewPayload());
      } else {
        runPlainTurn(threadId, turnId, reviewPayload());
      }
      break;
    }

    default:
      send({ id: message.id, error: { code: -32601, message: "Unsupported method: " + message.method } });
      break;
  }
});
