#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

// Per file, the objects that hold the version, by the name a report gives them.
const TARGETS = {
  "package.json": { "version": (json) => json },
  "package-lock.json": {
    "version": (json) => json,
    "packages[\"\"].version": (json) => json.packages?.[""]
  },
  "plugins/codex/.claude-plugin/plugin.json": { "version": (json) => json },
  ".claude-plugin/marketplace.json": {
    "metadata.version": (json) => json.metadata,
    "plugins[codex].version": (json) => json.plugins?.find((entry) => entry?.name === "codex")
  }
};

function usage() {
  return [
    "Usage:",
    "  node scripts/bump-version.mjs <version>",
    "  node scripts/bump-version.mjs --check [version]",
    "",
    "Options:",
    "  --check       Verify manifest versions. Uses package.json when version is omitted.",
    "  --root <dir>  Run against a different repository root.",
    "  --help        Print this help."
  ].join("\n");
}

function validateVersion(version) {
  if (!VERSION_PATTERN.test(version)) {
    throw new Error(`Expected a semver-like version such as 1.0.3, got: ${version}`);
  }
}

function readJson(root, file) {
  const filePath = path.join(root, file);
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function writeJson(root, file, json) {
  const filePath = path.join(root, file);
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function checkVersions(root, expectedVersion) {
  const mismatches = [];

  for (const [file, holders] of Object.entries(TARGETS)) {
    const json = readJson(root, file);
    for (const [label, holder] of Object.entries(holders)) {
      const actual = holder(json)?.version;
      if (actual !== expectedVersion) {
        mismatches.push(`${file} ${label}: expected ${expectedVersion}, found ${actual ?? "<missing>"}`);
      }
    }
  }

  return mismatches;
}

function bumpVersion(root, version) {
  const changedFiles = [];

  for (const [file, holders] of Object.entries(TARGETS)) {
    const json = readJson(root, file);
    const before = JSON.stringify(json);

    for (const [label, holder] of Object.entries(holders)) {
      const object = holder(json);
      if (!object) {
        throw new Error(`${file} has no place for ${label}.`);
      }
      object.version = version;
    }

    if (JSON.stringify(json) !== before) {
      writeJson(root, file, json);
      changedFiles.push(file);
    }
  }

  return changedFiles;
}

function main() {
  const { values: options, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      check: { type: "boolean" },
      root: { type: "string", default: "." },
      help: { type: "boolean", short: "h" }
    }
  });
  if (options.help) {
    console.log(usage());
    return;
  }
  if (positionals.length > 1) {
    throw new Error(`Unexpected extra argument: ${positionals[1]}`);
  }

  const version = positionals[0] ?? (options.check ? readJson(options.root, "package.json").version : null);
  if (!version) {
    throw new Error(`Missing version.\n\n${usage()}`);
  }
  validateVersion(version);

  if (options.check) {
    const mismatches = checkVersions(options.root, version);
    if (mismatches.length > 0) {
      throw new Error(`Version metadata is out of sync:\n${mismatches.join("\n")}`);
    }
    console.log(`All version metadata matches ${version}.`);
    return;
  }

  const changedFiles = bumpVersion(options.root, version);
  const touched = changedFiles.length > 0 ? changedFiles.join(", ") : "no files changed";
  console.log(`Set version metadata to ${version}: ${touched}.`);
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
