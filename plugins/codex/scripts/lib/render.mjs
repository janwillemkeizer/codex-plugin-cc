const SEVERITIES = ["critical", "high", "medium"];

// Any other severity comes last.
function severityRank(severity) {
  const rank = SEVERITIES.indexOf(severity);
  return rank === -1 ? SEVERITIES.length : rank;
}

function formatLineRange(finding) {
  if (!finding.line_start) {
    return "";
  }
  if (finding.line_end === finding.line_start) {
    return `:${finding.line_start}`;
  }
  return `:${finding.line_start}-${finding.line_end}`;
}

function validateReviewResultShape(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return "Expected a top-level JSON object.";
  }
  if (typeof data.verdict !== "string" || !data.verdict.trim()) {
    return "Missing string `verdict`.";
  }
  if (typeof data.summary !== "string" || !data.summary.trim()) {
    return "Missing string `summary`.";
  }
  if (!Array.isArray(data.findings)) {
    return "Missing array `findings`.";
  }
  if (!Array.isArray(data.next_steps)) {
    return "Missing array `next_steps`.";
  }
  return null;
}

function textOr(value, fallback) {
  return (typeof value === "string" && value.trim()) || fallback;
}

function normalizeReviewFinding(finding, index) {
  const source = finding && typeof finding === "object" && !Array.isArray(finding) ? finding : {};
  const lineStart = Number.isInteger(source.line_start) && source.line_start > 0 ? source.line_start : null;
  const lineEnd = Number.isInteger(source.line_end) && source.line_end >= lineStart ? source.line_end : lineStart;

  return {
    severity: textOr(source.severity, "low"),
    title: textOr(source.title, `Finding ${index + 1}`),
    body: textOr(source.body, "No details provided."),
    file: textOr(source.file, "unknown"),
    line_start: lineStart,
    line_end: lineEnd,
    confidence: typeof source.confidence === "number" ? source.confidence : null,
    recommendation: textOr(source.recommendation, "")
  };
}

function normalizeReviewResultData(data) {
  return {
    verdict: data.verdict.trim(),
    summary: data.summary.trim(),
    findings: data.findings.map(normalizeReviewFinding),
    next_steps: data.next_steps.map((step) => textOr(step, "")).filter(Boolean)
  };
}

function appendReasoningSection(lines, reasoningSummary) {
  if (!Array.isArray(reasoningSummary) || reasoningSummary.length === 0) {
    return;
  }

  lines.push("", "Reasoning:");
  for (const section of reasoningSummary) {
    lines.push(`- ${section}`);
  }
}

function renderUnreadableResult(parsedResult, meta, explanation) {
  const lines = [`# Codex ${meta.reviewLabel}`, "", ...explanation];

  if (parsedResult.rawOutput) {
    lines.push("", "Raw final message:", "", "```text", parsedResult.rawOutput, "```");
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderReviewResult(parsedResult, meta) {
  if (!parsedResult.parsed) {
    return renderUnreadableResult(parsedResult, meta, [
      "Codex did not return valid structured JSON.",
      "",
      `- Parse error: ${parsedResult.parseError}`
    ]);
  }

  const validationError = validateReviewResultShape(parsedResult.parsed);
  if (validationError) {
    return renderUnreadableResult(parsedResult, meta, [
      `Target: ${meta.targetLabel}`,
      "Codex returned JSON with an unexpected review shape.",
      "",
      `- Validation error: ${validationError}`
    ]);
  }

  const data = normalizeReviewResultData(parsedResult.parsed);
  const findings = data.findings.sort((left, right) => severityRank(left.severity) - severityRank(right.severity));
  const lines = [
    `# Codex ${meta.reviewLabel}`,
    "",
    `Target: ${meta.targetLabel}`,
    `Verdict: ${data.verdict}`,
    "",
    data.summary,
    ""
  ];

  if (findings.length === 0) {
    lines.push("No material findings.");
  } else {
    lines.push("Findings:");
    for (const finding of findings) {
      const lineSuffix = formatLineRange(finding);
      const confidence = finding.confidence === null ? "" : `, confidence ${finding.confidence}`;
      lines.push(`- [${finding.severity}${confidence}] ${finding.title} (${finding.file}${lineSuffix})`);
      lines.push(`  ${finding.body}`);
      if (finding.recommendation) {
        lines.push(`  Recommendation: ${finding.recommendation}`);
      }
    }
  }

  if (data.next_steps.length > 0) {
    lines.push("", "Next steps:");
    for (const step of data.next_steps) {
      lines.push(`- ${step}`);
    }
  }

  appendReasoningSection(lines, meta.reasoningSummary);

  return `${lines.join("\n").trimEnd()}\n`;
}
