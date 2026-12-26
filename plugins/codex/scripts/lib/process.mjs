import { spawnSync } from "node:child_process";

// Starts the command itself, never a shell, so no argument is read as shell syntax.
export function runCommand(command, args, { cwd, maxBuffer }) {
  // An undefined maxBuffer means no limit; leaving the key out would give Node's limit of 1 MiB.
  return spawnSync(command, args, { cwd, encoding: "utf8", maxBuffer });
}

export function runCommandChecked(command, args, options) {
  const result = runCommand(command, args, options);
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(formatCommandFailure(command, args, result));
  }
  return result;
}

export function binaryAvailable(command, versionArgs, options) {
  const result = runCommand(command, versionArgs, options);
  if (result.error) {
    return { available: false, detail: result.error.message };
  }
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`;
    return { available: false, detail };
  }
  return { available: true, detail: result.stdout.trim() || result.stderr.trim() || "ok" };
}

function formatCommandFailure(command, args, result) {
  const parts = [`${command} ${args.join(" ")}`.trim()];
  if (result.signal) {
    parts.push(`signal=${result.signal}`);
  } else {
    parts.push(`exit=${result.status}`);
  }
  const output = result.stderr.trim() || result.stdout.trim();
  if (output) {
    parts.push(output);
  }
  return parts.join(": ");
}
