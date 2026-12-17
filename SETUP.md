# Setup, for an AI agent

You are setting up Claude's Angels for your user: Codex and Gemini review the code you write. Go through
these steps in order. Sign-ins and keys belong to the user: ask them to do those steps themselves, and never ask
for a password or key in chat. Before you change one of their files, show them what you will add.

## 1. Check the basics

`node --version` (20 or newer), `git --version` and `claude --version` (2.1.91 or newer, which runs a plugin's
commands from its `bin/` folder) must all work.

## 2. Codex

1. If `codex --version` fails, install the Codex CLI: `npm install -g @openai/codex` (or `brew install codex`
   on macOS).
2. `codex login status` must say the user is logged in. If not, ask them to run `codex login` in their own
   terminal (it signs in with their ChatGPT plan, or takes an OpenAI API key).
3. Recommended, for the user's own slash commands (`/codex:review`, `/codex:rescue` and more):
   `claude plugin marketplace add openai/codex-plugin-cc`, then `claude plugin install codex@openai-codex`.
   The review workflow itself needs only the CLI.

## 3. Gemini, through Google's Antigravity CLI

1. If `agy --version` fails, install it: `brew install --cask antigravity-cli` on macOS; for other systems see
   https://antigravity.google/product/antigravity-cli.
2. Ask the user how Gemini should be paid for:
   - **Their Google AI plan** (quota instead of money; macOS only for now): ask them to run `agy` once in a
     terminal and sign in. Then point out that under Antigravity's consumer terms Google may use what it is sent,
     your code included, to improve its products, and people may read it, unless Telemetry is switched off in the
     Antigravity app's settings. The switch belongs to their Google account and is not in the CLI; if they don't
     have the app, it is at https://antigravity.google. Ask them to switch it off if they don't want that.
   - **A Gemini API key** (billed per token, about 0.10 USD for a small change and 0.50 to 2 USD for a typical one;
     macOS or Linux): they create
     a key at https://aistudio.google.com/apikey and add `export GEMINI_REVIEW_API_KEY=<their key>` to their
     shell profile themselves. Only this variable switches the reviews to a key, so a `GEMINI_API_KEY` they keep
     for other projects never turns a review into a bill.
3. On a plan, run `agy models`. Reviews use `gemini-4-neon` by default. If it is not listed, ask the user which
   Gemini model to use instead and have them add `export GEMINI_REVIEW_MODEL=<model id>` to their shell profile.

## 4. The Gemini plugin

```bash
claude plugin marketplace add pipamann/claudes-angels
claude plugin install gemini@claudes-angels
```

It adds `/gemini:review`, `/gemini:big-picture` and `claudes-angels`, the command you log each review round
with. If the user already has another plugin named `gemini`, tell them: the two would clash.

## 5. The workflow

Show the user [rules.md](rules.md). With their OK, append it to `~/.claude/CLAUDE.md` (create the file if it
does not exist), or to a project's `CLAUDE.md` if they want it only there. This is the part that makes Claude
ask for the reviews on its own: how many a change gets depends on what a bug in it would cost.

## 6. Try it

Claude Code loads new plugins and CLAUDE.md rules at the start of a session, so ask the user to start a new one.
If they added a variable to their shell profile in step 3, they should start it from a new terminal window, so
the variable is set. There, in a git repository with a small uncommitted change, run `/gemini:review`. It takes 2 to 20 minutes and
ends with a report and a line on which model ran and how many tokens it used. If it fails, the report says why
and what to do.
