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
 *   threadIds: Set<string>,
 *   threadTurnIds: Map<string, string>,
 *   threadLabels: Map<string, string>,
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   finalStatus: Turn["status"] | null,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   model: string,
 *   answer: string,
 *   lastNote: string,
 *   reasoningSummary: string[],
 *   error: { message: string, codexErrorInfo?: unknown } | null,
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import { setTimeout as delay } from "node:timers/promises";

import { CodexAppServerClient } from "./app-server.mjs";
import { readOutput } from "./process.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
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

/** @returns {ThreadStartParams} */
function buildThreadParams(cwd, model) {
  return {
    cwd,
    model: model ?? null,
    approvalPolicy: "never",
    sandbox: "read-only",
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

function registerThread(state, threadId, label) {
  state.threadIds.add(threadId);
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeSubagents(state, item) {
  // The main thread goes by its id, also when it has a name.
  return item.receiverThreadIds.map((id) => (id === state.threadId ? id : (state.threadLabels.get(id) ?? id)));
}

/** @param {ThreadItem} item */
function describeStartedItem(state, item) {
  switch (item.type) {
    case "commandExecution":
      return `Running command: ${shorten(item.command)}`;
    case "mcpToolCall":
      return `Calling ${item.server}/${item.tool}.`;
    case "dynamicToolCall":
      return `Running tool: ${item.tool}.`;
    case "collabAgentToolCall": {
      const subagents = describeSubagents(state, item);
      return subagents.length > 0
        ? `Starting subagent ${subagents.join(", ")} via collaboration tool: ${item.tool}.`
        : `Starting collaboration tool: ${item.tool}.`;
    }
    case "webSearch":
      return `Searching: ${shorten(item.query)}`;
    default:
      return null;
  }
}

/** @param {ThreadItem} item */
function describeCompletedItem(state, item) {
  switch (item.type) {
    case "commandExecution":
      return `Command ${item.status}: ${shorten(item.command)} (exit ${item.exitCode ?? "?"})`;
    case "mcpToolCall":
      return `Tool ${item.server}/${item.tool} ${item.status}.`;
    case "dynamicToolCall":
      return `Tool ${item.tool} ${item.status}.`;
    case "collabAgentToolCall": {
      const subagents = describeSubagents(state, item);
      return subagents.length > 0
        ? `Subagent ${subagents.join(", ")} ${item.status}.`
        : `Collaboration tool ${item.tool} ${item.status}.`;
    }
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
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    completion,
    resolveCompletion,
    finalStatus: null,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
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

  clearTimeout(state.completionTimer);
  state.finalStatus = status;
  state.resolveCompletion(state);
}

function subagentWorkPending(state) {
  return state.pendingCollaborations.size > 0 || state.activeSubagentTurns.size > 0;
}

/**
 * Codex can end a turn that used subagents without a `turn/completed` for the main thread. Once the
 * final answer is in and the subagent work has drained, the turn counts as completed.
 */
function scheduleInferredCompletion(state) {
  if (state.finalStatus || !state.finalAnswerSeen || subagentWorkPending(state)) {
    return;
  }

  clearTimeout(state.completionTimer);
  state.completionTimer = setTimeout(() => {
    if (subagentWorkPending(state)) {
      return;
    }
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.");
    completeTurn(state, "completed");
  }, 250);
}

function belongsToTurn(state, { params }) {
  const trackedTurnId = state.threadTurnIds.get(params.threadId);
  const turnId = params.turnId ?? params.turn?.id ?? trackedTurnId;
  return state.threadIds.has(params.threadId) && (!trackedTurnId || turnId === trackedTurnId);
}

/** @param {ThreadItem} item */
function recordItem(state, item, lifecycle, threadId) {
  const onMainThread = threadId === state.threadId;

  if (item.type === "collabAgentToolCall") {
    if (onMainThread) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds) {
      registerThread(state, receiverThreadId);
    }
    return;
  }

  if (item.type === "agentMessage" && item.text && onMainThread) {
    if (item.phase === "commentary") {
      state.lastNote = item.text;
      return;
    }
    state.answer = item.text;
    if (lifecycle === "completed" && item.phase === "final_answer") {
      state.finalAnswerSeen = true;
      scheduleInferredCompletion(state);
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    const sections = item.summary.map(collapseWhitespace).filter(Boolean);
    state.reasoningSummary = [...new Set([...state.reasoningSummary, ...sections])];
  }
}

/** @param {AppServerNotification} message */
function applyTurnNotification(state, message) {
  switch (message.method) {
    case "thread/started":
      registerThread(
        state,
        message.params.thread.id,
        message.params.thread.name ?? message.params.thread.agentNickname ?? message.params.thread.agentRole
      );
      break;
    case "thread/name/updated":
      registerThread(state, message.params.threadId, message.params.threadName);
      break;
    case "turn/started":
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if (message.params.threadId !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(state.onProgress, `Turn started (${message.params.turn.id}).`);
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId);
      emitProgress(state.onProgress, describeStartedItem(state, message.params.item));
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId);
      emitProgress(state.onProgress, describeCompletedItem(state, message.params.item));
      break;
    case "model/rerouted":
      state.model = message.params.toModel;
      break;
    case "error":
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${message.params.error.message}`);
      // An error Codex will not retry ends the main turn: waiting for its completion gains nothing.
      if (message.params.willRetry === false && message.params.threadId === state.threadId) {
        completeTurn(state, "failed");
      }
      break;
    case "turn/completed":
      if (message.params.threadId !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(state.onProgress, `Turn ${message.params.turn.status}.`);
      state.error = message.params.turn.error ?? state.error;
      completeTurn(state, message.params.turn.status);
      break;
    default:
      break;
  }
}

/**
 * Starts the turn and follows its notifications until it completes. Notifications that arrive
 * before the start request answers wait in a buffer: only that answer names the turn they belong to.
 */
async function captureTurn(client, { threadId, model }, startRequest, onProgress) {
  const state = createTurnCaptureState(threadId, model, onProgress);
  /** @type {AppServerNotification[]} */
  const buffered = [];

  const apply = (message) => {
    if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
      applyTurnNotification(state, message);
    }
  };

  client.setNotificationHandler((message) => buffered.push(message));

  try {
    const { turn } = await startRequest();
    state.threadTurnIds.set(threadId, turn.id);
    buffered.forEach(apply);
    client.setNotificationHandler(apply);

    // An app-server that exits mid-turn sends no completion: its exit ends the wait.
    const exited = client.exitPromise.then((error) => {
      throw error ?? new Error("codex app-server exited before the turn completed.");
    });
    return await Promise.race([state.completion, exited]);
  } finally {
    clearTimeout(state.completionTimer);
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
    await client.initialize();
    result = await review(client, cwd, options);
  } finally {
    await client.close();
  }
  // Complete only now: Codex writes to it until it has ended.
  return { ...result, stderr: cleanCodexStderr(client.stderr) };
}

async function review(client, cwd, options) {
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
  const { thread, model, reasoningEffort } = await client.request("thread/start", buildThreadParams(cwd, options.model));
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

export function parseStructuredOutput(rawOutput) {
  try {
    return { parsed: JSON.parse(rawOutput), parseError: null, rawOutput };
  } catch (error) {
    return { parsed: null, parseError: error.message, rawOutput };
  }
}
