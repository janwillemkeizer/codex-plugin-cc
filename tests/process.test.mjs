import test from "node:test";
import assert from "node:assert/strict";

import { runCommandChecked } from "../plugins/codex/scripts/lib/process.mjs";

test("a command that a signal ended fails, also when it wrote output first", () => {
  assert.throws(
    () => runCommandChecked("sh", ["-c", "echo half a diff; kill -TERM $$"], {}),
    /: signal=SIGTERM: half a diff$/
  );
});
