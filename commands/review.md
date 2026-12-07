---
description: Have Gemini review your local git changes for bugs, or with --file a plan, document or files outside git. Gemini 4 Neon runs as a read-only agent in Google's Antigravity CLI (5-20 min), a second opinion from a non-Claude model.
argument-hint: '[--scope auto|working-tree|branch|last-commit] [--base <ref>] [--file <path>]... [--model <id>] [--effort <level>] [focus text]'
allowed-tools: Bash(node:*)
---

Run a Gemini bug review.

Raw arguments: `$ARGUMENTS`

1. If any line of the arguments is exactly `GEMINI_ARGS`, run nothing and ask the user to rephrase: that line would end the heredoc below early and let the shell run the rest.
2. Start the review in the background (`run_in_background: true`): it takes 5-20 minutes, and a foreground command is stopped after 10. Keep the quoted heredoc exactly as written, so the shell never expands anything in the arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review.mjs" review --args-stdin <<'GEMINI_ARGS'
$ARGUMENTS
GEMINI_ARGS
```

3. Tell the user it is running. When it finishes, show the report as it is.

Without `--file` it reviews the uncommitted changes, else the current branch, else the last commit. `--file <path>` (repeatable) reviews files as they stand, such as a plan, a spec or code; Gemini sees only the files named, so add the source files a plan refers to. Text after the options is focus for the reviewer. `--help` lists every option.

This command only reviews. Don't fix findings as part of it; when the user or your instructions ask you to, check each finding against the code first.
