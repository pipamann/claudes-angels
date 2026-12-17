## Second opinions from Codex and Gemini

Have other models review your code changes before you call them done, commit them or push them. How much review a change gets depends on what a bug in it would cost. If more than one row fits, the lowest one counts:

| Change | Reviews of the finished code |
| --- | --- |
| Typo or doc fix | none |
| **Small**: low-risk config, a small fix or an internal script under about 100 lines, easy to revert | Codex |
| **Normal**: a feature, a refactor, logic across several files | Codex + Gemini big picture |
| **Important**: production code that touches customers, money or private data, sign-in and security, a public release, a major rewrite | Codex + Gemini big picture + Gemini bug review |

1. **Before building**, when the change is important or the design of a normal one is still open: write the plan to a file and run `/gemini:big-picture --file <plan>`, with a `--file` for each source file the plan touches. A normal change then skips the big-picture review of the finished code, unless the design changed.
2. **When it is built and your own tests are green**, not earlier, start the reviews from the table at the same time, each in the background:
   - **Codex, bug review:** `codex exec review --uncommitted < /dev/null` (for committed work `--commit <sha>`, for a branch `--base <branch>`; the `< /dev/null` keeps a background run from waiting for input).
   - **Gemini, big picture:** `/gemini:big-picture`. It asks whether this is the right solution, of the right size: best practice, a simpler way, overbuilt parts.
   - **Gemini, bug review:** `/gemini:review`
3. **Check every finding against the code yourself.** Two reviewers agreeing doesn't make a finding right, and a finding only one reviewer has isn't wrong for that. Then:
   - **Fix** real bugs (wrong output, lost data, a security hole, a broken normal path), and take simplifications that keep everything the user asked for.
   - **Ask** the user, in two sentences, about a simplification that would drop something they asked for (say what it saves), and before you build protection they never asked for against a risk that looks real.
   - **Reject** the rest with a one-line reason: what doesn't hold up, extra modes, guards against theoretical edge cases.
4. **Two rounds at most.** If you changed code because of the reviews, run only the Codex review once more, to check those changes; don't run Gemini again. Then stop: if that round still finds real problems, list them for the user in a few lines and ask whether to fix them or ship as is.
5. **Log every round** in which a reviewer finished, the plan review and the second round included: pipe one JSON object to `claudes-angels log` that names each reviewer that finished (not one that failed) and each finding with your decision (`claudes-angels --help` shows the format). When the user asks which reviewer pays off, run `claudes-angels report`.
6. Tell the user briefly what each reviewer found and what you did about it.
