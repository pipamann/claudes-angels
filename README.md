# Claude's Angels

![Claude's Angels as a 1970s TV title card: two winged tin robots with the OpenAI and Gemini logos on their chests strike the finger-gun pose, and a telephone with the Claude logo stands by. Starring Codex and Gemini, with Claude as Charlie.](images/claudes-angels.jpg)

**Claude Code writes the code. Codex and Gemini review it. Claude checks what they find.**

This is how I have Claude Code work with OpenAI's Codex and Google's Gemini. When a change is done, Claude
asks for reviews on its own, more of them the riskier the change. It checks each finding against the code, fixes
what holds up and gives a reason for what it rejects. This repository holds the two pieces that takes: a Gemini
plugin for Claude Code, and the rules that tell Claude when to use it.

## Hand it to your agent

Paste this into Claude Code:

> Set up https://github.com/pipamann/claudes-angels for me. Follow its SETUP.md.

Claude installs what is missing, asks you to sign in where that is needed, and shows you the rules before it adds
them to your `CLAUDE.md`. To do it by hand, follow [SETUP.md](SETUP.md) yourself.

## How it works

```text
Claude Code makes a change, then starts the reviews it needs
   │   at once, in the background:
   ├──► Codex    bug review           every code change
   ├──► Gemini   big-picture review   normal and important changes
   └──► Gemini   bug review           important changes
   ▼
Claude checks every finding against the code: fixes what holds up,
rejects the rest with a reason, has Codex check the fixes once,
logs who found what, and tells you what came up.
```

Why it works this way:

- **Different models miss different bugs.** A second lab's model looks at the same diff with different blind
  spots.
- **Bug reviews don't ask whether the code should exist.** The big-picture review does: is there an established
  way to do this, a simpler design, a built-in feature, parts nobody asked for? On one of my changes it estimated
  that 350 to 400 lines could go; the rework removed 354, and the tests and outputs stayed the same.
- **Claude stays in charge.** Reviewers are wrong sometimes. Claude checks each finding in the code before acting
  on it, so you get a short list of real problems instead of three reports to read.
- **Two rounds, then you decide.** A reviewer asked again and again keeps finding something, ever further from
  what you asked for, and each round costs time and quota. So Codex checks the fixes once, and if real problems
  are left, Claude asks you whether to fix them or ship as is.

The rules are in [rules.md](rules.md): which change gets which review, what to rerun after a fix, and when to
ask you.

## Which reviewer pays off

Claude logs every review round: which reviewers ran, who reported each finding, and what came of it (fixed,
deferred, or rejected with a reason). Ask Claude which reviewer pays off, and it runs `claudes-angels report`,
which sums the log up per reviewer and model: findings, how many held up, how many were rejected, and how many
real problems a reviewer found that no other reviewer in the same round reported. That last number tells you
whether a reviewer is worth its time and quota on your code; the average minutes and tokens per round stand next
to it.

The log is a JSON Lines file in `~/.local/state/claudes-angels/` on your machine. The report also lists the
findings only one reviewer reported, with their titles and project folders, so the Claude session that runs it
sees those from all your projects.

## What is in here

| Path | What it is |
| --- | --- |
| `commands/`, `scripts/`, `prompts/`, `bin/` | The plugin: `/gemini:review`, `/gemini:big-picture`, and the `claudes-angels` command for the finding log |
| `rules.md` | The workflow, for your `~/.claude/CLAUDE.md` |
| `SETUP.md` | Step-by-step setup, written for your agent |

Codex needs no plugin for the workflow: Claude calls the Codex CLI itself (`codex exec review`). OpenAI's
[Codex plugin](https://github.com/openai/codex-plugin-cc) adds `/codex:review` and more for when you want to start
a review yourself.

## The Gemini plugin

```text
/gemini:review                          bugs in your uncommitted changes (else the branch, else the last commit)
/gemini:review --base main              bugs in everything since main
/gemini:big-picture                     right solution, right size? A simpler way? What is overbuilt?
/gemini:big-picture --file PLAN.md --file src/cache.ts
                                        a plan before you build it, with the code it touches
/gemini:review --help                   every option
```

Gemini 4 Neon runs as an agent in Google's Antigravity CLI (`agy`): it gets the diff, then opens and follows the
code around it the way a human reviewer would. In my tests that matters: on the same commit, Gemini 4 Carbon as an
agent found three real problems where a single API call to it found one, and Neon at `xhigh` found 6 of 11 known
bugs in two old commits, against 3 and 4 at `high`. A review takes from under a minute for a small change to about
20 minutes for a large one, so Claude runs it in the background.

**Cost.** On a Google AI plan it costs quota, not money: on AI Ultra, one review used about 1 % of the weekly
quota. With a Gemini API key it is billed per token: about 0.10 USD for a small change, 0.50 to 2 USD for a
typical one. Set `GEMINI_REVIEW_API_KEY` to use a key; `GEMINI_REVIEW_MODEL` and `GEMINI_REVIEW_EFFORT` change the
model (default `gemini-4-neon`) and the thinking level (default `xhigh` on a plan, `high` on a key).

## What Gemini can see and do

The reviewer reads code you may not trust yet, such as a stranger's pull request, so it runs boxed in:

- **A throwaway copy.** It works on a copy of the files git tracks, plus your new files when uncommitted work is
  reviewed. Git-ignored files such as `.env`, the `.git` folder, symlinks and files over 2 MB never go in, and the
  copy is deleted afterwards. When part of a change stayed out of the reviewer's sight (a diff cut off at 300 KB,
  a changed symlink or large file, a nested repository), the report ends with a "Not fully reviewed" line.
- **Read-only, and only the copy.** It reads the files in that copy and agy's own built-in files. agy refuses any
  other read, which ends the run: the plugin runs it in its standard mode, because the auto mode agy would pick
  on its own reads anywhere. Shell commands, Python scripts (agy's `run_workflow` tool), file changes, fetching
  URLs and MCP tools are blocked.
- **None of your Antigravity setup.** It starts with an empty agy home folder, so your MCP servers, plugins,
  skills and hooks don't load. On a plan, agy reads its login from the macOS keychain as usual; the plugin never
  touches the token.
- **No Antigravity configuration from the reviewed code.** agy runs hooks from a project's `.agents/` folder as
  shell commands, outside all permission rules, so those folders stay out of the copy. A change to them is quoted
  in the prompt instead and still gets reviewed.
- **No surprise bills.** On a plan, paid AI credits stay off: a used-up quota stops the review.
- **Not blockable: web search.** agy's search tool cannot be switched off. The big-picture review may search for
  current best practice and is told to keep details of your code out of its queries; the bug review is told not to
  search.

These limits rest on agy's own settings and were tested with agy 1.5.25 (December 2026). agy changes quickly: in
1.5.14 its auto mode began reading outside the workspace without asking, which is why the plugin sets the
standard mode.

What leaves your machine: the copy and the prompt go to Google. On a consumer plan, Antigravity's terms let Google
use them to improve its products, and people may read them, unless you switch Telemetry off in the Antigravity
app's settings (it belongs to your Google account; the CLI has no switch for it). Google does not use paid API
traffic for that.

## Requirements

- Claude Code 2.1.91 or newer, Node 20 or newer, git
- The Codex CLI, logged in with a ChatGPT plan or an OpenAI API key
- The Antigravity CLI: signed in to a Google AI plan (macOS for now), or with a Gemini API key on macOS or Linux
  (reviews tested on macOS; the tests run on both). Not on Windows.

## Tests

`node --test` checks the parts that keep the reviewer boxed in and decide what it sees: what goes into the copy,
symlinks, Antigravity configuration in any spelling, git edge cases (staged changes, shallow clones, unrelated
branches, a folder replaced by a file), what the report names as not fully reviewed, how a run's outcome is read,
and, with a stand-in for agy, what agy gets: its own HOME, only absolute PATH entries, the prompt on stdin, and the
standard mode. They also check what the finding log accepts and how its report counts.

## License

Apache-2.0. The review output schema and the shape of the review prompts are adapted from OpenAI's
[codex-plugin-cc](https://github.com/openai/codex-plugin-cc), also Apache-2.0; see [NOTICE](NOTICE).
