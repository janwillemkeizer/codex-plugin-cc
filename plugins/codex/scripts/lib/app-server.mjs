/**
 * @typedef {import("./app-server-protocol").AppServerMethod} AppServerMethod
 * @typedef {import("./app-server-protocol").AppServerNotification} AppServerNotification
 * @typedef {import("./app-server-protocol").AppServerNotificationHandler} AppServerNotificationHandler
 * @typedef {import("./app-server-protocol").ClientInfo} ClientInfo
 * @typedef {import("./app-server-protocol").InitializeCapabilities} InitializeCapabilities
 */
import { spawn } from "node:child_process";
import readline from "node:readline";
import { finished } from "node:stream";

import { readJsonFile } from "./fs.mjs";

const PLUGIN_MANIFEST = readJsonFile(new URL("../../.claude-plugin/plugin.json", import.meta.url));

/** @type {ClientInfo} */
const CLIENT_INFO = {
  title: "Codex Plugin",
  name: "Claude Code",
  version: PLUGIN_MANIFEST.version ?? "0.0.0"
};

/** @type {InitializeCapabilities} */
const CAPABILITIES = {
  experimentalApi: false,
  requestAttestation: false,
  optOutNotificationMethods: [
    "item/agentMessage/delta",
    "item/reasoning/summaryTextDelta",
    "item/reasoning/summaryPartAdded",
    "item/reasoning/textDelta"
  ]
};

const OUTPUT_AFTER_EXIT_MS = 500;

/**
 * Talks JSON-RPC to a `codex app-server` child of this process. The child reads its requests from
 * stdin, so it ends with this process: no app-server outlives the review that started it.
 */
export class CodexAppServerClient {
  static async connect(cwd) {
    const client = new CodexAppServerClient(cwd);
    await client.initialize();
    return client;
  }

  constructor(cwd) {
    this.cwd = cwd;
    this.pending = new Map();
    this.nextId = 1;
    this.stderr = "";
    /** @type {Error | null} */
    this.exitError = null;
    /** @type {AppServerNotificationHandler | null} */
    this.notificationHandler = null;

    // Resolves with the error that ended the app-server, or null when it ended normally.
    this.exitPromise = new Promise((resolve) => {
      this.resolveExit = resolve;
    });
  }

  setNotificationHandler(handler) {
    this.notificationHandler = handler;
  }

  /**
   * @template {AppServerMethod} M
   * @param {M} method
   * @param {import("./app-server-protocol").AppServerRequestParams<M>} params
   * @returns {Promise<import("./app-server-protocol").AppServerResponse<M>>}
   */
  request(method, params) {
    // Nothing answers a request to an app-server that has ended.
    if (this.exitError) {
      return Promise.reject(this.exitError);
    }

    const id = this.nextId;
    this.nextId += 1;

    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject, method });
      this.sendMessage({ id, method, params });
    });
  }

  handleLine(line) {
    if (!line.trim()) {
      return;
    }

    let message;
    try {
      message = JSON.parse(line);
    } catch (error) {
      this.handleExit(new Error(`Failed to parse codex app-server JSONL: ${error.message}`));
      return;
    }

    if (message.id !== undefined && message.method) {
      this.sendMessage({
        id: message.id,
        error: { code: -32601, message: `Unsupported server request: ${message.method}` }
      });
      return;
    }

    if (message.id !== undefined) {
      const pending = this.pending.get(message.id);
      if (!pending) {
        return;
      }
      this.pending.delete(message.id);

      if (message.error) {
        pending.reject(new Error(message.error.message ?? `codex app-server ${pending.method} failed.`));
      } else {
        pending.resolve(message.result ?? {});
      }
      return;
    }

    if (message.method && this.notificationHandler) {
      this.notificationHandler(/** @type {AppServerNotification} */ (message));
    }
  }

  handleExit(error) {
    this.exitError = error ?? new Error("codex app-server connection closed.");
    for (const pending of this.pending.values()) {
      pending.reject(this.exitError);
    }
    this.pending.clear();
    this.resolveExit(error);
  }

  reportExit(code, signal) {
    const stderr = this.stderr.trim();
    const reason = signal ? `signal ${signal}` : `exit ${code}`;
    this.handleExit(
      code === 0 ? null : new Error(`codex app-server exited unexpectedly (${reason}).${stderr ? `\n${stderr}` : ""}`)
    );
  }

  async initialize() {
    this.proc = spawn("codex", ["app-server"], { cwd: this.cwd });

    this.proc.stdout.setEncoding("utf8");
    this.proc.stderr.setEncoding("utf8");

    this.proc.stderr.on("data", (chunk) => {
      this.stderr += chunk;
    });

    // An app-server that no longer reads is of no use; its exit tells why the review ends.
    this.proc.stdin.on("error", () => this.proc.kill());

    this.proc.on("error", (error) => {
      this.handleExit(error);
    });

    this.proc.on("exit", (code, signal) => {
      // What it wrote last can still be on its way. A process it started can keep its output open.
      const late = setTimeout(() => this.proc.stderr.destroy(), OUTPUT_AFTER_EXIT_MS);
      finished(this.proc.stderr, () => {
        clearTimeout(late);
        this.reportExit(code, signal);
      });
    });

    this.readline = readline.createInterface({ input: this.proc.stdout });
    this.readline.on("line", (line) => {
      this.handleLine(line);
    });

    await this.request("initialize", { clientInfo: CLIENT_INFO, capabilities: CAPABILITIES });
    this.sendMessage({ method: "initialized", params: {} });
  }

  async close() {
    this.readline.close();
    this.proc.stdin.end();
    // Closing stdin ends the app-server; the signals are for one that does not listen. The review waits
    // for the exit, so the last one cannot be ignored. A signal to an ended process does nothing.
    setTimeout(() => this.proc.kill("SIGTERM"), 50).unref();
    setTimeout(() => this.proc.kill("SIGKILL"), 2000).unref();

    await this.exitPromise;
  }

  sendMessage(message) {
    this.proc.stdin.write(`${JSON.stringify(message)}\n`);
  }
}
