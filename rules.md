## Second opinions from Codex and Gemini

After any code change that is more than a typo or a doc fix, have other models review it before you call it done, commit it or push it.

1. Start all three at the same time, each in the background:
   - **Codex, bug review:** `codex exec review --uncommitted < /dev/null` (for committed work `--commit <sha>`, for a branch `--base <branch>`; the `< /dev/null` keeps a background run from waiting for input).
   - **Gemini, bug review:** `/gemini:review`
   - **Gemini, big picture:** `/gemini:big-picture`. It asks whether this is the right solution, of the right size: best practice, a simpler way, overbuilt parts.
2. Check every finding against the code yourself. Fix what holds up, and reject the rest with a one-line reason. Two reviewers agreeing doesn't make a finding right, and a finding only one reviewer has isn't wrong for that.
3. Take a simplification from the big-picture review when it keeps everything the user asked for. When it would drop something they asked for, ask them first and say what it saves.
4. Log every round in which a reviewer finished, reruns included: pipe one JSON object to `claudes-angels log` that names each reviewer that finished (not one that failed) and each finding with your decision (`claudes-angels --help` shows the format). When the user asks which reviewer pays off, run `claudes-angels report`.
5. After fixing, run only the Codex review again, until it comes back clean or with findings you rejected. Run the Gemini reviews again only when the design changes, or when Codex still finds real problems in its third round: by then the design is often the cause.
6. Before building something sizeable from a plan, run `/gemini:big-picture --file <plan>` with the source files the plan touches.
7. Tell the user briefly what each reviewer found and what you did about it.
