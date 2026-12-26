import fs from "node:fs";
import test from "node:test";
import assert from "node:assert/strict";

import { USAGE_LIMIT_ERRORS } from "../plugins/codex/scripts/lib/codex.mjs";

const ERROR_TYPE = new URL("../plugins/codex/.generated/app-server-types/v2/CodexErrorInfo.ts", import.meta.url);
// `npm run build` writes the types of the installed Codex CLI. In CI they have to be there.
const skip = !process.env.CI && !fs.existsSync(ERROR_TYPE) && "run `npm run build` first";

// The generated type accepts any text, so the compiler does not see a limit that is new or renamed.
test("the errors that mean no usage left are the limits and budgets that Codex knows", { skip }, () => {
  const names = fs.readFileSync(ERROR_TYPE, "utf8").match(/(?<=")\w+(?:Limit|Budget)Exceeded(?=")/g);

  // Codex retries after a rate limit; the usage is not spent.
  assert.deepEqual(names.filter((name) => name !== "rateLimitExceeded").sort(), [...USAGE_LIMIT_ERRORS].sort());
});
