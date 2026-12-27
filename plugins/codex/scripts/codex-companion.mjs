#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { hasAppServer, parseStructuredOutput, readCodexVersion, runReviewTurn } from "./lib/codex.mjs";
import { readJsonFile } from "./lib/fs.mjs";
import { collectReviewContext, ensureGitRepository, resolveReviewTarget } from "./lib/git.mjs";
import { carryOutMaintenance, checkMaintenance } from "./lib/maintenance.mjs";
import { interpolateTemplate } from "./lib/prompts.mjs";
import { renderReviewResult } from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const PROMPT_TEMPLATE = path.join(ROOT_DIR, "prompts", "adversarial-review.md");
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const PLUGIN_MANIFEST = path.join(ROOT_DIR, ".claude-plugin", "plugin.json");
const REVIEW_NAME = "Adversarial Review";
const USAGE =
  "Usage:\n  node scripts/codex-companion.mjs adversarial-review [--json] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <effort>] [--cwd <dir>] [focus text]\n";

// The slash command passes its arguments as one text on stdin, where no shell reads them.
function normalizeArgv(argv) {
  if (argv.length === 1 && argv[0] === "--arguments-from-stdin") {
    return splitRawArgumentString(fs.readFileSync(0, "utf8"));
  }
  return argv.length === 1 ? splitRawArgumentString(argv[0]) : argv;
}

function buildPrompt(target, context, focusText) {
  return interpolateTemplate(fs.readFileSync(PROMPT_TEMPLATE, "utf8"), {
    TARGET_LABEL: target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function renderMaintenance(notices) {
  if (notices.length === 0) {
    return "";
  }
  return `\nPlugin maintenance:\n${notices.map((notice) => `- ${notice}`).join("\n")}\n`;
}

async function handleAdversarialReview(argv) {
  const reviewStartedAt = new Date();
  const { options, positionals } = parseArgs(normalizeArgv(argv), {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    // --wait and --background are accepted for callers that pass them: the review always runs in
    // this process, and Claude Code decides whether its Bash call runs in the background.
    booleanOptions: ["json", "wait", "background"],
    aliasMap: { C: "cwd", m: "model" }
  });
  const cwd = path.resolve(options.cwd ?? "");
  const focusText = positionals.join(" ").trim();

  // Without this check a missing folder looks like a missing Codex: neither can be started from it.
  if (!fs.statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) {
    throw new Error(`${cwd} is not a folder.`);
  }
  const codexVersionText = readCodexVersion(cwd);
  if (codexVersionText === null || !hasAppServer(cwd)) {
    throw new Error("Codex CLI is not installed or is missing its app-server. Install it with `npm install -g @openai/codex`.");
  }
  const repoRoot = ensureGitRepository(cwd);

  const target = resolveReviewTarget(repoRoot, { base: options.base, scope: options.scope });
  const context = collectReviewContext(repoRoot, target);

  // Only now: a review that cannot start has nothing to wait for.
  const lookups = new AbortController();
  const maintenance = checkMaintenance({
    codexVersionText,
    pluginVersion: readJsonFile(PLUGIN_MANIFEST).version,
    signal: lookups.signal
  });
  const result = await runReviewTurn(repoRoot, {
    prompt: buildPrompt(target, context, focusText),
    model: options.model,
    effort: options.effort,
    outputSchema: readJsonFile(REVIEW_SCHEMA),
    onProgress: options.json ? null : (message) => process.stderr.write(`[codex] ${message}\n`)
  });
  // A turn that failed has no answer to parse: what Codex wrote before the error is not the review.
  const parsed =
    result.status !== 0 && result.errorMessage
      ? { parsed: null, parseError: result.errorMessage, rawOutput: result.finalMessage }
      : parseStructuredOutput(result.finalMessage, result.errorMessage ?? result.stderr);
  if (result.usageLimitReached) {
    // Without usage the caller moves on to another reviewer: the answer waits for no lookup or update.
    lookups.abort();
  }
  const work = await maintenance;
  const readNotices = () => {
    if (result.usageLimitReached) {
      return work.map((item) => item.message);
    }
    return carryOutMaintenance(work, {
      reviewStartedAt,
      readCodexVersion: () => readCodexVersion(cwd),
      // Claude Code keeps each installed version of the plugin in a folder of its own.
      pluginInstalled: (version) => fs.existsSync(path.join(ROOT_DIR, "..", version, ".claude-plugin", "plugin.json"))
    });
  };

  if (options.json) {
    const notices = readNotices();
    const payload = {
      review: REVIEW_NAME,
      target,
      threadId: result.threadId,
      context: {
        repoRoot,
        branch: context.branch,
        summary: context.summary
      },
      codex: {
        status: result.status,
        model: result.model,
        effort: result.effort,
        stderr: result.stderr,
        stdout: result.finalMessage,
        reasoning: result.reasoningSummary
      },
      result: parsed.parsed,
      rawOutput: parsed.rawOutput,
      parseError: parsed.parseError,
      reasoningSummary: result.reasoningSummary,
      usageLimitReached: result.usageLimitReached,
      maintenance: notices
    };
    console.log(JSON.stringify(payload, null, 2));
    for (const notice of notices) {
      process.stderr.write(`[codex-plugin] ${notice}\n`);
    }
  } else {
    const rendered = result.usageLimitReached
      ? `# Codex ${REVIEW_NAME}\n\n${result.errorMessage}\n`
      : renderReviewResult(parsed, {
          reviewLabel: REVIEW_NAME,
          targetLabel: target.label,
          model: result.model,
          effort: result.effort,
          reasoningSummary: result.reasoningSummary
        });
    // The result is on screen before an update starts.
    process.stdout.write(rendered);
    process.stdout.write(renderMaintenance(readNotices()));
  }

  // A caller that reads only the exit status must not take an answer that is no review for one.
  process.exitCode = parsed.parsed ? result.status : 1;
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help") {
    process.stdout.write(USAGE);
    return;
  }
  if (subcommand !== "adversarial-review") {
    throw new Error(`Unknown subcommand: ${subcommand}\n${USAGE.trimEnd()}`);
  }

  await handleAdversarialReview(argv);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
