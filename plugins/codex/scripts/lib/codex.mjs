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
 *   turnId: string | null,
 *   bufferedNotifications: AppServerNotification[],
 *   completion: Promise<TurnCaptureState>,
 *   resolveCompletion: (state: TurnCaptureState) => void,
 *   finalTurn: Turn | null,
 *   completed: boolean,
 *   finalAnswerSeen: boolean,
 *   pendingCollaborations: Set<string>,
 *   activeSubagentTurns: Set<string>,
 *   completionTimer: ReturnType<typeof setTimeout> | null,
 *   lastAgentMessage: string,
 *   reasoningSummary: string[],
 *   error: { message: string, codexErrorInfo?: unknown } | null,
 *   onProgress: ProgressReporter | null
 * }} TurnCaptureState
 */
import { readJsonFile } from "./fs.mjs";
import { CodexAppServerClient } from "./app-server.mjs";
import { binaryAvailable } from "./process.mjs";

const SERVICE_NAME = "claude_code_codex_plugin";
const USAGE_ANSWER_TIMEOUT_MS = 3000;
// The errors that mean the account or its budget has no usage left.
const USAGE_LIMIT_ERRORS = new Set([
  "usageLimitExceeded",
  "sessionBudgetExceeded",
  "apiKeySpendLimitExceeded",
  "projectSpendLimitExceeded",
  "organizationSpendLimitExceeded"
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

function shorten(text, limit = 96) {
  const normalized = String(text ?? "").trim().replace(/\s+/g, " ");
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function extractTurnId(message) {
  return message?.params?.turnId ?? message?.params?.turn?.id ?? null;
}

function normalizeReasoningText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

function extractReasoningSections(value) {
  if (!value) {
    return [];
  }

  if (typeof value === "string") {
    const normalized = normalizeReasoningText(value);
    return normalized ? [normalized] : [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((entry) => extractReasoningSections(entry));
  }

  if (typeof value === "object") {
    if (typeof value.text === "string") {
      return extractReasoningSections(value.text);
    }
    if ("summary" in value) {
      return extractReasoningSections(value.summary);
    }
    if ("content" in value) {
      return extractReasoningSections(value.content);
    }
    if ("parts" in value) {
      return extractReasoningSections(value.parts);
    }
  }

  return [];
}

function mergeReasoningSections(existingSections, nextSections) {
  const merged = [];
  for (const section of [...existingSections, ...nextSections]) {
    if (section && !merged.includes(section)) {
      merged.push(section);
    }
  }
  return merged;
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

function labelForThread(state, threadId) {
  if (!threadId || threadId === state.threadId) {
    return null;
  }
  return state.threadLabels.get(threadId) ?? threadId;
}

function registerThread(state, threadId, label = null) {
  if (!threadId) {
    return;
  }

  state.threadIds.add(threadId);
  if (label) {
    state.threadLabels.set(threadId, label);
  }
}

function describeSubagents(state, item) {
  return (item.receiverThreadIds ?? []).map((threadId) => labelForThread(state, threadId) ?? threadId);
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
function createTurnCaptureState(threadId, onProgress) {
  let resolveCompletion;
  const completion = new Promise((resolve) => {
    resolveCompletion = resolve;
  });

  return {
    threadId,
    threadIds: new Set([threadId]),
    threadTurnIds: new Map(),
    threadLabels: new Map(),
    turnId: null,
    bufferedNotifications: [],
    completion,
    resolveCompletion,
    finalTurn: null,
    completed: false,
    finalAnswerSeen: false,
    pendingCollaborations: new Set(),
    activeSubagentTurns: new Set(),
    completionTimer: null,
    lastAgentMessage: "",
    reasoningSummary: [],
    error: null,
    onProgress: onProgress ?? null
  };
}

function clearCompletionTimer(state) {
  if (state.completionTimer) {
    clearTimeout(state.completionTimer);
    state.completionTimer = null;
  }
}

function completeTurn(state, turn = null) {
  if (state.completed) {
    return;
  }

  clearCompletionTimer(state);
  state.completed = true;

  if (turn) {
    state.finalTurn = turn;
    if (!state.turnId) {
      state.turnId = turn.id;
    }
  } else {
    state.finalTurn = /** @type {Turn} */ ({ id: state.turnId ?? "inferred-turn", status: "completed" });
    emitProgress(state.onProgress, "Turn completion inferred after the main thread finished and subagent work drained.");
  }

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
  if (state.completed || !state.finalAnswerSeen || subagentWorkPending(state)) {
    return;
  }

  clearCompletionTimer(state);
  state.completionTimer = setTimeout(() => {
    state.completionTimer = null;
    if (state.completed || subagentWorkPending(state)) {
      return;
    }
    completeTurn(state);
  }, 250);
}

function belongsToTurn(state, message) {
  const messageThreadId = message?.params?.threadId ?? null;
  if (!messageThreadId || !state.threadIds.has(messageThreadId)) {
    return false;
  }
  const trackedTurnId = state.threadTurnIds.get(messageThreadId) ?? null;
  const messageTurnId = extractTurnId(message);
  return trackedTurnId === null || messageTurnId === null || messageTurnId === trackedTurnId;
}

/** @param {ThreadItem} item */
function recordItem(state, item, lifecycle, threadId) {
  const onMainThread = !threadId || threadId === state.threadId;

  if (item.type === "collabAgentToolCall") {
    if (onMainThread) {
      if (lifecycle === "started" || item.status === "inProgress") {
        state.pendingCollaborations.add(item.id);
      } else {
        state.pendingCollaborations.delete(item.id);
        scheduleInferredCompletion(state);
      }
    }
    for (const receiverThreadId of item.receiverThreadIds ?? []) {
      registerThread(state, receiverThreadId);
    }
    return;
  }

  if (item.type === "agentMessage" && item.text && onMainThread) {
    state.lastAgentMessage = item.text;
    if (lifecycle === "completed" && item.phase === "final_answer") {
      state.finalAnswerSeen = true;
      scheduleInferredCompletion(state);
    }
    return;
  }

  if (item.type === "reasoning" && lifecycle === "completed") {
    state.reasoningSummary = mergeReasoningSections(state.reasoningSummary, extractReasoningSections(item.summary));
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
      registerThread(state, message.params.threadId);
      state.threadTurnIds.set(message.params.threadId, message.params.turn.id);
      if (message.params.threadId !== state.threadId) {
        state.activeSubagentTurns.add(message.params.threadId);
      }
      emitProgress(state.onProgress, `Turn started (${message.params.turn.id}).`);
      break;
    case "item/started":
      recordItem(state, message.params.item, "started", message.params.threadId ?? null);
      emitProgress(state.onProgress, describeStartedItem(state, message.params.item));
      break;
    case "item/completed":
      recordItem(state, message.params.item, "completed", message.params.threadId ?? null);
      emitProgress(state.onProgress, describeCompletedItem(state, message.params.item));
      break;
    case "error":
      state.error = message.params.error;
      emitProgress(state.onProgress, `Codex error: ${message.params.error.message}`);
      // An error Codex will not retry ends the main turn: waiting for its completion gains nothing.
      if (message.params.willRetry === false && message.params.threadId === state.threadId) {
        completeTurn(state, /** @type {Turn} */ ({ id: state.turnId ?? message.params.turnId, status: "failed" }));
      }
      break;
    case "turn/completed":
      if (message.params.threadId !== state.threadId) {
        state.activeSubagentTurns.delete(message.params.threadId);
        scheduleInferredCompletion(state);
        break;
      }
      emitProgress(state.onProgress, `Turn ${message.params.turn.status}.`);
      completeTurn(state, message.params.turn);
      break;
    default:
      break;
  }
}

/**
 * Starts the turn and follows its notifications until it completes. Notifications that arrive
 * before the start request answers wait in a buffer: only that answer names the turn they belong to.
 */
async function captureTurn(client, threadId, startRequest, onProgress) {
  const state = createTurnCaptureState(threadId, onProgress);

  client.setNotificationHandler((message) => {
    if (!state.turnId) {
      state.bufferedNotifications.push(message);
      return;
    }

    if (message.method === "thread/started" || message.method === "thread/name/updated" || belongsToTurn(state, message)) {
      applyTurnNotification(state, message);
    }
  });

  try {
    const response = await startRequest();
    state.turnId = response.turn?.id ?? null;
    if (state.turnId) {
      state.threadTurnIds.set(state.threadId, state.turnId);
    }
    for (const message of state.bufferedNotifications) {
      if (belongsToTurn(state, message)) {
        applyTurnNotification(state, message);
      }
    }
    state.bufferedNotifications.length = 0;

    if (response.turn?.status && response.turn.status !== "inProgress") {
      completeTurn(state, response.turn);
    }

    // An app-server that exits mid-turn sends no completion: its exit ends the wait.
    const exited = client.exitPromise.then(() => {
      throw client.exitError ?? new Error("codex app-server exited before the turn completed.");
    });
    exited.catch(() => {});
    return await Promise.race([state.completion, exited]);
  } finally {
    clearCompletionTimer(state);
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
 * Tells whether the account has usage left, from Codex's own answer. Only an explicit "no" without
 * credits to fall back on counts: an unknown or unreadable answer, or none within three seconds,
 * lets the review start.
 *
 * @returns {Promise<string | null>} the reason no review can run, or null
 */
async function readUsageLimit(client) {
  /** @type {GetAccountRateLimitsResponse} */
  let answer;
  let timer;
  try {
    const unanswered = new Promise((resolve) => {
      timer = setTimeout(resolve, USAGE_ANSWER_TIMEOUT_MS, null);
    });
    answer = await Promise.race([client.request("account/rateLimits/read", undefined), unanswered]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
  if (!answer) {
    return null;
  }

  const limits = answer.rateLimits;
  if (answer.ordinaryUsageAllowed !== false || limits?.credits?.hasCredits || limits?.credits?.unlimited) {
    return null;
  }

  const full = [limits?.primary, limits?.secondary].filter((window) => window && window.usedPercent >= 100);
  const detail = full.length > 0 ? ` (${full.map(describeWindow).join("; ")})` : "";
  return `Codex usage limit reached: the account has no usage left${detail}. No review was started.`;
}

export function getCodexAvailability(cwd) {
  const versionStatus = binaryAvailable("codex", ["--version"], { cwd });
  if (!versionStatus.available) {
    return versionStatus;
  }

  const appServerStatus = binaryAvailable("codex", ["app-server", "--help"], { cwd });
  if (!appServerStatus.available) {
    return {
      available: false,
      detail: `${versionStatus.detail}; app-server unavailable: ${appServerStatus.detail}`
    };
  }

  return versionStatus;
}

/**
 * Runs one read-only Codex turn in a `codex app-server` of its own and returns its final message.
 * It first asks Codex whether the account has usage left and returns at once when it has none.
 *
 * @param {string} cwd
 * @param {{ prompt: string, model?: string | null, outputSchema?: object | null, onProgress?: ProgressReporter | null }} options
 */
export async function runReviewTurn(cwd, options) {
  const client = await CodexAppServerClient.connect(cwd);
  try {
    const usageLimit = await readUsageLimit(client);
    if (usageLimit) {
      return {
        status: 1,
        threadId: null,
        finalMessage: "",
        reasoningSummary: [],
        errorMessage: usageLimit,
        usageLimitReached: true,
        stderr: cleanCodexStderr(client.stderr)
      };
    }

    emitProgress(options.onProgress, "Starting Codex review thread.");
    const response = await client.request("thread/start", buildThreadParams(cwd, options.model));
    const threadId = response.thread.id;
    emitProgress(options.onProgress, `Thread ready (${threadId}).`);

    const turnState = await captureTurn(
      client,
      threadId,
      () =>
        client.request("turn/start", {
          threadId,
          input: buildTurnInput(options.prompt),
          model: options.model ?? null,
          outputSchema: options.outputSchema ?? null
        }),
      options.onProgress
    );

    const failed = turnState.finalTurn?.status !== "completed";
    const usageLimitReached = failed && USAGE_LIMIT_ERRORS.has(/** @type {string} */ (turnState.error?.codexErrorInfo));
    let errorMessage = turnState.error?.message ?? null;
    if (usageLimitReached && !/usage limit/i.test(errorMessage)) {
      errorMessage = `Codex usage limit reached: ${errorMessage}`;
    }

    return {
      status: failed ? 1 : 0,
      threadId,
      finalMessage: turnState.lastAgentMessage,
      reasoningSummary: turnState.reasoningSummary,
      errorMessage,
      usageLimitReached,
      stderr: cleanCodexStderr(client.stderr)
    };
  } finally {
    await client.close();
  }
}

export function parseStructuredOutput(rawOutput, failureMessage) {
  if (!rawOutput) {
    return {
      parsed: null,
      parseError: failureMessage || "Codex did not return a final structured message.",
      rawOutput: ""
    };
  }

  try {
    return { parsed: JSON.parse(rawOutput), parseError: null, rawOutput };
  } catch (error) {
    return { parsed: null, parseError: error.message, rawOutput };
  }
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}
