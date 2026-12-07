---
description: Ask Gemini whether your change, or with --file a plan, is the right solution of the right size - best practice, a simpler and more elegant way, overbuilt parts, code that could go. Leaves line-level bugs to the bug reviews. Gemini 4 Neon as a read-only agent in Google's Antigravity CLI (5-20 min).
argument-hint: '[--scope auto|working-tree|branch|last-commit] [--base <ref>] [--file <path>]... [--model <id>] [--effort <level>] [focus text]'
allowed-tools: Bash(node:*)
---

Run a Gemini big-picture review.

Raw arguments: `$ARGUMENTS`

1. If any line of the arguments is exactly `GEMINI_ARGS`, run nothing and ask the user to rephrase: that line would end the heredoc below early and let the shell run the rest.
2. Start the review in the background (`run_in_background: true`): it takes 5-20 minutes, and a foreground command is stopped after 10. Keep the quoted heredoc exactly as written, so the shell never expands anything in the arguments:

```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/review.mjs" big-picture --args-stdin <<'GEMINI_ARGS'
$ARGUMENTS
GEMINI_ARGS
```

3. Tell the user it is running. When it finishes, show the report as it is.

It pays most early: on a plan before building (`--file plan.md` plus the source files the plan touches), or together with the first bug review of a change, before rounds of polish go into a design that may change. Without `--file` it reviews the uncommitted changes, else the current branch, else the last commit. Text after the options is focus for the reviewer. `--help` lists every option.

Gemini may search the web for current best practice. It is told to keep details of the code out of its queries, which the Antigravity CLI cannot enforce; the queries go to Google, like the code itself.

This command only reviews. Don't act on its suggestions as part of it; when the user or your instructions ask you to, take a simplification only if it keeps everything the user asked for, and ask the user about one that would drop something.
