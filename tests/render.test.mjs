import test from "node:test";
import assert from "node:assert/strict";

import { renderReviewResult } from "../plugins/codex/scripts/lib/render.mjs";

const META = { reviewLabel: "Adversarial Review", targetLabel: "working tree diff", model: "gpt-test", effort: "low" };
const COMPLETE = { verdict: "approve", summary: "Looks fine.", findings: [], next_steps: [] };

function render(parsed, meta = META) {
  return renderReviewResult({ parsed, rawOutput: JSON.stringify(parsed), parseError: null }, meta);
}

test("a review is rendered with the worst finding first, each with its place and advice", () => {
  const finding = { body: "It breaks.", file: "a.js", recommendation: "" };

  const output = render(
    {
      verdict: " needs-attention ",
      summary: " Three concerns. ",
      findings: [
        { ...finding, severity: "low", title: "Minor", confidence: 0, line_start: 7, line_end: 7 },
        { ...finding, severity: "medium", title: "Middling", confidence: 1, line_start: 1, line_end: 2 },
        { ...finding, severity: "critical", title: "Worst", confidence: 0.85, line_start: 3, line_end: 9, recommendation: "Do not ship." },
        { ...finding, severity: "high", title: "Bad", line_start: 5, line_end: 4 }
      ],
      next_steps: ["Add a test.", "  ", " Try again. "]
    },
    { ...META, reasoningSummary: ["Read the diff."] }
  );

  assert.equal(
    output,
    `# Codex Adversarial Review

Target: working tree diff
Model: gpt-test, effort low
Verdict: needs-attention

Three concerns.

Findings:
- [critical, confidence 0.85] Worst (a.js:3-9)
  It breaks.
  Recommendation: Do not ship.
- [high] Bad (a.js:5)
  It breaks.
- [medium, confidence 1] Middling (a.js:1-2)
  It breaks.
- [low, confidence 0] Minor (a.js:7)
  It breaks.

Next steps:
- Add a test.
- Try again.

Reasoning:
- Read the diff.
`
  );
});

test("a review without findings says so, and leaves out the empty parts", () => {
  assert.equal(
    render(COMPLETE),
    "# Codex Adversarial Review\n\nTarget: working tree diff\nModel: gpt-test, effort low\nVerdict: approve\n\nLooks fine.\n\nNo material findings.\n"
  );
});

for (const [name, finding] of [
  ["empty", {}],
  ["null", null],
  ["a text", "broken"],
  ["a list", ["broken"]],
  ["one with fields of another type", { severity: 1, title: " ", body: null, file: [], line_start: 0, line_end: "4", confidence: "0.9", recommendation: 5 }],
  ["one with a line that is no whole number", { line_start: 1.5, line_end: 3 }]
]) {
  test(`a finding that is ${name} is shown with what is missing filled in`, () => {
    const output = render({ ...COMPLETE, findings: [finding] });

    assert.match(output, /\nFindings:\n- \[low\] Finding 1 \(unknown\)\n {2}No details provided\.\n$/);
  });
}

for (const [parsed, problem] of [
  [["approve"], "Expected a top-level JSON object."],
  ["approve", "Expected a top-level JSON object."],
  [{ ...COMPLETE, verdict: 1 }, "Missing string `verdict`."],
  [{ ...COMPLETE, verdict: " " }, "Missing string `verdict`."],
  [{ ...COMPLETE, summary: null }, "Missing string `summary`."],
  [{ ...COMPLETE, summary: " " }, "Missing string `summary`."],
  [{ ...COMPLETE, findings: {} }, "Missing array `findings`."],
  [{ ...COMPLETE, next_steps: undefined }, "Missing array `next_steps`."]
]) {
  test(`an answer of another shape is shown as it came: ${JSON.stringify(parsed)}`, () => {
    assert.equal(
      render(parsed),
      `# Codex Adversarial Review

Target: working tree diff
Codex returned JSON with an unexpected review shape.

- Validation error: ${problem}

Raw final message:

\`\`\`text
${JSON.stringify(parsed)}
\`\`\`
`
    );
  });
}

test("an answer that is no JSON is shown with the reason, and without a text part when there is none", () => {
  const unreadable = { parsed: null, rawOutput: "", parseError: "The model was not found." };

  assert.equal(
    renderReviewResult(unreadable, { ...META, reasoningSummary: ["Tried once."] }),
    `# Codex Adversarial Review

Codex gave no review: The model was not found.

Reasoning:
- Tried once.
`
  );
  assert.match(renderReviewResult({ ...unreadable, rawOutput: "Sorry." }, META), /\n\nRaw final message:\n\n```text\nSorry\.\n```\n$/);
});

test("an answer with a code block of its own stays within its block", () => {
  const rawOutput = "Try:\n```js\nrun();\n```";

  const rendered = renderReviewResult({ parsed: null, rawOutput, parseError: "no JSON" }, META);

  assert.ok(rendered.endsWith(`\n\n\`\`\`\`text\n${rawOutput}\n\`\`\`\`\n`), rendered);
});

test("a model without a reasoning effort is named alone", () => {
  assert.match(render(COMPLETE, { ...META, effort: null }), /\nModel: gpt-test\nVerdict: approve\n/);
});
