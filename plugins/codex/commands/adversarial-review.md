---
description: Run a Codex review that challenges the implementation approach and design choices
argument-hint: '[--background] [--base <ref>] [--scope auto|working-tree|branch] [--model <model>] [--effort <effort>] [focus ...]'
disable-model-invocation: true
allowed-tools: Bash(node:*)
---

Run an adversarial Codex review of the current work.
It questions the chosen implementation, design choices, tradeoffs and assumptions.

Raw slash-command arguments:
`$ARGUMENTS`

Core constraint:
- This command is review-only.
- Do not fix issues, apply patches, or suggest that you are about to make changes.
- Your only job is to run the review and return Codex's output verbatim to the user.

Argument handling:
- Pass the user's arguments on exactly as given. Do not rewrite the focus text.
- The review covers the working tree, or the branch against its base with `--base <ref>` or `--scope branch`.
- It does not support `--scope staged` or `--scope unstaged`.

Run:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/codex-companion.mjs" adversarial-review --arguments-from-stdin <<'CODEX_ARGUMENTS'
$ARGUMENTS
CODEX_ARGUMENTS
```

- If the raw arguments include `--background`, run that command with `Bash` and `run_in_background: true`, and tell the user: "Codex adversarial review started in the background."
- Otherwise run it in the foreground with a 600000 ms timeout.
- Return the command stdout verbatim, exactly as-is, including a "Plugin maintenance" section when there is one.
- Lines that start with `[codex] ` are progress on stderr and no part of the review: leave them out.
- Do not paraphrase, summarize, or add commentary before or after it.
