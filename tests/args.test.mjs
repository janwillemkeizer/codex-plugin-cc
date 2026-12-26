import test from "node:test";
import assert from "node:assert/strict";

import { parseArgs, splitRawArgumentString } from "../plugins/codex/scripts/lib/args.mjs";

for (const [raw, tokens] of [
  ["  spaced \t out\nlines ", ["spaced", "out", "lines"]],
  ["", []],
  // Quotes around a whole word or value group it.
  [`--base "my branch" 'on this'`, ["--base", "my branch", "on this"]],
  [`--model="gpt 5" --cwd='a b' x`, ["--model=gpt 5", "--cwd=a b", "x"]],
  [`"it's fine" 'say "hi"'`, ["it's fine", 'say "hi"']],
  [`"a \\"quoted\\" word"`, ['a "quoted" word']],
  // A quote anywhere else is part of the text.
  ["check what's wrong --base main", ["check", "what's", "wrong", "--base", "main"]],
  ["'s avonds en foto's --json", ["'s", "avonds", "en", "foto's", "--json"]],
  [`"unclosed text --json`, [`"unclosed`, "text", "--json"]],
  // A backslash escapes a quote, a space or a backslash, and is part of the text before anything else.
  [`say \\"hi\\" my\\ file C:\\\\temp`, ["say", '"hi"', "my file", "C:\\temp"]],
  ["the regex \\d+ here \\", ["the", "regex", "\\d+", "here", "\\"]]
]) {
  test(`the raw arguments ${JSON.stringify(raw)} are split into words`, () => {
    assert.deepEqual(splitRawArgumentString(raw), tokens);
  });
}

const CONFIG = { valueOptions: ["base", "cwd"], booleanOptions: ["json", "wait"], aliasMap: { C: "cwd" } };

for (const [argv, options, positionals] of [
  [["--base", "main", "look", "--json", "here"], { base: "main", json: true }, ["look", "here"]],
  [["--base=main", "-C", "dir"], { base: "main", cwd: "dir" }, []],
  [["--json=false", "--wait=true"], { json: false, wait: true }, []],
  [["--base", "--json"], { base: "--json" }, []],
  [["--unknown", "-x", "-", "text"], {}, ["--unknown", "-x", "-", "text"]],
  [["--json", "--", "--base", "--", "main"], { json: true }, ["--base", "--", "main"]]
]) {
  test(`the arguments ${argv.join(" ")} are read`, () => {
    assert.deepEqual(parseArgs(argv, CONFIG), { options, positionals });
  });
}

for (const option of ["--base", "-C"]) {
  test(`${option} without a value is refused`, () => {
    assert.throws(() => parseArgs(["text", option], CONFIG), { message: `Missing value for ${option}` });
  });
}
