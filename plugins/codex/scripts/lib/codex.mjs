/**
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").GetAccountRateLimitsResponse} GetAccountRateLimitsResponse
 * @typedef {import("./app-server-protocol").ThreadItem} ThreadItem
 * @typedef {import("./app-server-protocol").ThreadStartParams} ThreadStartParams
 * @typedef {import("./app-server-protocol").Turn} Turn
 * @typedef {import("./app-server-protocol").UserInput} UserInput
 * @typedef {(message: string) => void} ProgressReporter
 * @typedef {{
 *   threadId: string,
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   finalStatus: Turn["status"] | null,
 *   model: string,
 *   answer: string,
 *   lastNote: string,
 *   reasoningSummary: string[],
 *   error: { message: string, codexErrorInfo?: unknown } | null,
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { CodexAppServerClient } from "./app-server.mjs";
import { readOutput } from "./process.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const PERMISSIONS = "read-only-review";
const ACCOUNT_ANSWER_TIMEOUT_MS = 3000;
// The errors that mean the account or its budget has no usage left.
export const USAGE_LIMIT_ERRORS = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded",
  "gatewaySpendLimitExceeded"
]);

function cleanCodexStderr(stderr) {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line && !line.startsWith("WARNING: proceeding, even though we could not update PATH:"))
    .join("\n");
}

/**
 * The settings of the user, for a review that can only read.
 * MCP servers, apps and plugins are off: their tools run outside the sandbox, so one that the
 * settings approve beforehand can write; and every review would start all the servers.
 * The login of Codex cannot be read. With a file that is denied, Codex also keeps a command in the
 * sandbox that a rule allows; without one, such a command can write.
 *
 * @param {CodexAppServerClient} client
 * @returns {Promise<ThreadStartParams["config"]>}
 */
async function readReviewConfig(client, cwd, codexHome) {
  const { config } = await client.request("config/read", { cwd, includeLayers: false });
  const servers = Object.keys(config.mcp_servers ?? {});
  return {
    "features.apps": false,
    "features.plugins": false,
    mcp_servers: Object.fromEntries(servers.map((name) => [name, { enabled: false }])),
    default_permissions: PERMISSIONS,
    permissions: {
      [PERMISSIONS]: { extends: ":read-only", filesystem: { [path.join(codexHome, "auth.json")]: "deny" } }
    }
  };
}

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, model, config) {
  return {
    cwd,
    config,
    model: model ?? null,
    approvalPolicy: "never",
    serviceName: SERVICE_NAME,
    ephemeral: true
  };
}

/** @returns {UserInput[]} */
function buildTurnInput(prompt) {
  return [{ type: "text", text: prompt, text_elements: [] }];
}

function collapseWhitespace(text) {
  return text.replace(/\s+/g, " ").trim();
}

function shorten(text, limit = 96) {
  const normalized = collapseWhitespace(text);
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

/**
 * @param {ProgressReporter | null | undefined} onProgress
 * @param {string | null | undefined} message
 */
function emitProgress(onProgress, message) {
  if (onProgress && message) {
    onProgress(message);
  }
}

/** @param {ThreadItem} item */
function describeStartedItem(item) {
  switch (item.type) {
    case "commandExecution":
      return `Running command: ${shorten(item.command)}`;
    case "mcpToolCall":
      return `Calling ${item.server}/${item.tool}.`;
    case "dynamicToolCall":
      return `Running tool: ${item.tool}.`;
    case "collabAgentToolCall":
      return `Running subagent tool: ${item.tool}.`;
    case "webSearch":
      return `Searching: ${shorten(item.query)}`;
    default:
      return null;
  }
}

/** @param {ThreadItem} item */
function describeCompletedItem(item) {
  switch (item.type) {
    case "commandExecution":
      return `Command ${item.status}: ${shorten(item.command)} (exit ${item.exitCode ?? "?"})`;
    case "mcpToolCall":
      return `Tool ${item.server}/${item.tool} ${item.status}.`;
    case "dynamicToolCall":
      return `Tool ${item.tool} ${item.status}.`;
    case "collabAgentToolCall":
      return `Subagent tool ${item.tool} ${item.status}.`;
    default:
      return null;
  }
}

/** @returns {TurnCaptureState} */
function createTurnCaptureState(threadId, model, onProgress) {
  let resolveCompletion;
  const completion = new Promise((resolve) => {
    resolveCompletion = resolve;
  });

  return {
    threadId,
    completion,
    resolveCompletion,
    finalStatus: null,
    model,
    answer: "",
    lastNote: "",
    reasoningSummary: [],
    error: null,
    onProgress
  };
}

function completeTurn(state, status) {
  if (state.finalStatus) {
    return;
  }

  state.finalStatus = status;
  state.resolveCompletion(state);
}

/** @param {ThreadItem} item */
function recordItem(state, item) {
  if (item.type === "agentMessage" && item.text) {
    // A question that does not wait for its answer has the phase of a final answer.
    if (item.phase === "commentary" || item.delivery === "async") {
      state.lastNote = item.text;
    } else {
      state.answer = item.text;
    }
  }

  if (item.type === "reasoning") {
    const sections = item.summary.map(collapseWhitespace).filter(Boolean);
    state.reasoningSummary = [...new Set([...state.reasoningSummary, ...sections])];
  }
}

/**
 * The app-server runs for this review alone: what is not of the main thread is of a subagent, and
 * shows only as progress.
 *
 * @param {AppServerNotification} message
 */
function applyTurnNotification(state, message) {
  const report = (line) => emitProgress(state.onProgress, line);
  const onMainThread = "threadId" in message.params && message.params.threadId === state.threadId;

  switch (message.method) {
    case "turn/started":
      report(`Turn started (${message.params.turn.id}).`);
      break;
    case "item/started":
      report(describeStartedItem(message.params.item));
      break;
    case "item/completed":
      if (onMainThread) {
        recordItem(state, message.params.item);
      }
      report(describeCompletedItem(message.params.item));
      break;
    case "model/rerouted":
      if (onMainThread) {
        state.model = message.params.toModel;
      }
      break;
    case "error":
      report(`Codex error: ${message.params.error.message}`);
      if (onMainThread) {
        state.error = message.params.error;
        // An error Codex will not retry ends the turn: waiting for its completion gains nothing.
        if (!message.params.willRetry) {
          completeTurn(state, "failed");
        }
      }
      break;
    case "turn/completed":
      if (onMainThread) {
        report(`Turn ${message.params.turn.status}.`);
        state.error = message.params.turn.error ?? state.error;
        completeTurn(state, message.params.turn.status);
      }
      break;
    default:
      break;
  }
}

/** Starts the turn and follows its notifications until it completes. */
async function captureTurn(client, { threadId, model }, startRequest, onProgress) {
  const state = createTurnCaptureState(threadId, model, onProgress);
  client.setNotificationHandler((message) => applyTurnNotification(state, message));

  try {
    await startRequest();
    // An app-server that exits mid-turn sends no completion: its exit ends the wait.
    const exited = client.exitPromise.then((error) => {
      throw error ?? new Error("codex app-server exited before the turn completed.");
    });
    return await Promise.race([state.completion, exited]);
  } finally {
    client.setNotificationHandler(null);
  }
}

function describeWindow(window) {
  const minutes = window.windowDurationMins;
  const name = !minutes ? "window" : minutes % 1440 === 0 ? `${minutes / 1440} day window` : `${minutes / 60} hour window`;
  const reset = window.resetsAt ? `, resets ${new Date(window.resetsAt * 1000).toISOString()}` : "";
  return `${name} ${window.usedPercent}% used${reset}`;
}

/**
 * Asks something about the account that a review can start without: an error, or no answer within
 * three seconds, gives null.
 *
 * @template {import("./app-server-protocol").AppServerMethod} M
 * @param {CodexAppServerClient} client
 * @param {M} method
 * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
 * @returns {Promise<import("./app-server-protocol").AppServerResponse<M> | null>}
 */
async function askAboutAccount(client, method, params) {
  try {
    return await Promise.race([client.request(method, params), delay(ACCOUNT_ANSWER_TIMEOUT_MS, null, { ref: false })]);
  } catch {
    return null;
  }
}

/**
 * Only an explicit "no usage left" without credits to fall back on counts: an unknown or unreadable
 * answer lets the review start.
 *
 * @param {GetAccountRateLimitsResponse | null} answer
 * @returns {string | null} the reason no review can run, or null
 */
function describeUsageLimit(answer) {
  const limits = answer?.rateLimits;
  if (answer?.ordinaryUsageAllowed !== false || limits?.credits?.hasCredits || limits?.credits?.unlimited) {
    return null;
  }

  const full = [limits?.primary, limits?.secondary].filter((window) => window && window.usedPercent >= 100);
  const detail = full.length > 0 ? ` (${full.map(describeWindow).join("; ")})` : "";
  return `Codex usage limit reached: the account has no usage left${detail}. No review was started.`;
}

export function readCodexVersion(cwd) {
  return readOutput("codex", ["--version"], { cwd });
}

export function hasAppServer(cwd) {
  return readOutput("codex", ["app-server", "--help"], { cwd }) !== null;
}

/**
 * Runs one read-only Codex turn in a `codex app-server` of its own and returns its final message.
 * It first asks Codex whether it is logged in and has usage left, and ends at once when it has not.
 *
 * @param {string} cwd
 * @param {{ prompt: string, model?: string | null, effort?: string | null, outputSchema?: object | null, onProgress?: ProgressReporter | null }} options
 */
export async function runReviewTurn(cwd, options) {
  const client = new CodexAppServerClient(cwd);
  let result;
  try {
    const { codexHome } = await client.initialize();
    result = await review(client, cwd, codexHome, options);
  } finally {
    await client.close();
  }
  // Complete only now: Codex writes to it until it has ended.
  return { ...result, stderr: cleanCodexStderr(client.stderr) };
}

async function review(client, cwd, codexHome, options) {
  const usage = await askAboutAccount(client, "account/rateLimits/read", undefined);
  // Without a login Codex refuses that question, and with a provider of its own as well.
  const login = usage ? null : await askAboutAccount(client, "account/read", {});
  if (login?.requiresOpenaiAuth && !login.account) {
    throw new Error("Codex is not logged in. Run `codex login`.");
  }
  const usageLimit = describeUsageLimit(usage);
  if (usageLimit) {
    return {
      status: 1,
      threadId: null,
      model: null,
      effort: null,
      finalMessage: "",
      reasoningSummary: [],
      errorMessage: usageLimit,
      usageLimitReached: true
    };
  }

  emitProgress(options.onProgress, "Starting Codex review thread.");
  const { thread, model, reasoningEffort, activePermissionProfile } = await client.request(
    "thread/start",
    buildThreadParams(cwd, options.model, await readReviewConfig(client, cwd, codexHome))
  );
  // A Codex that does not know the profile goes by the settings of the user, which can allow everything.
  if (activePermissionProfile?.id !== PERMISSIONS) {
    throw new Error("Codex did not take over the read-only permissions of the review. Update the Codex CLI.");
  }
  const threadId = thread.id;
  emitProgress(options.onProgress, `Thread ready (${threadId}).`);

  const turnState = await captureTurn(
    client,
    { threadId, model },
    () =>
      client.request("turn/start", {
        threadId,
        input: buildTurnInput(options.prompt),
        model: options.model ?? null,
        effort: options.effort ?? null,
        outputSchema: options.outputSchema
      }),
    options.onProgress
  );

  const completed = turnState.finalStatus === "completed";
  const failed = !completed || !turnState.answer;
  const usageLimitReached = failed && USAGE_LIMIT_ERRORS.has(/** @type {string} */ (turnState.error?.codexErrorInfo));
  // The error of a turn that did complete is one Codex recovered from.
  const error = completed ? null : turnState.error;
  let errorMessage = failed ? (error?.message ?? "Codex ended its turn without a review.") : null;
  if (usageLimitReached && !/usage limit/i.test(errorMessage)) {
    errorMessage = `Codex usage limit reached: ${errorMessage}`;
  }

  return {
    status: failed ? 1 : 0,
    threadId,
    model: turnState.model,
    effort: options.effort ?? reasoningEffort,
    finalMessage: turnState.answer || turnState.lastNote,
    reasoningSummary: turnState.reasoningSummary,
    errorMessage,
    usageLimitReached
  };
}

/** @returns {string | null} the first part of a review that is not there */
function missingPart(answer) {
  const isText = (value) => typeof value === "string" && value.trim() !== "";
  const parts = {
    verdict: isText(answer?.verdict),
    summary: isText(answer?.summary),
    findings: Array.isArray(answer?.findings),
    next_steps: Array.isArray(answer?.next_steps)
  };
  return Object.keys(parts).find((part) => !parts[part]) ?? null;
}

/** Reads the answer of Codex: `parsed` holds a review with all its parts, or null. */
export function parseReview(rawOutput) {
  try {
    const answer = JSON.parse(rawOutput);
    const missing = missingPart(answer);
    return missing
      ? { parsed: null, parseError: `The answer is no review: \`${missing}\` is missing.`, rawOutput }
      : { parsed: answer, parseError: null, rawOutput };
  } catch (error) {
    return { parsed: null, parseError: error.message, rawOutput };
  }
}
