#!/usr/bin/env node
// Has Gemini review your local git changes, or named files, as a read-only agent in Google's
// Antigravity CLI (see agent.mjs), and prints a markdown report.
//   review       bugs that would matter if the change shipped
//   big-picture  is it the right solution, of the right size: best practice, a simpler way, overbuilt parts
// It runs on the Google plan agy is signed in to, or on an API key when GEMINI_REVIEW_API_KEY is set.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isAgentConfig, MAX_FILE_BYTES, runAgent } from "./agent.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TITLES = { review: "Gemini Review", "big-picture": "Gemini Big-Picture Review" };
const SCOPES = ["auto", "working-tree", "branch", "last-commit"];
const EFFORTS = ["low", "medium", "high", "xhigh"];
const SEVERITIES = ["critical", "high", "medium", "low"];
// Caps that keep a review well inside the model's context: about 75k tokens per diff, 200k in all.
const MAX_DIFF_BYTES = 300 * 1024;
const MAX_PROMPT_BYTES = 800 * 1024;
const MAX_LISTED_FILES = 2000;
const MAX_QUOTED_BYTES = 100 * 1024;

const USAGE = `Usage: node review.mjs review|big-picture [options] [focus text]

Reviews your local git changes, or with --file the named files as they stand.
  review              bugs that would matter if the change shipped
  big-picture         is it the right solution, of the right size? Best practice, a simpler way, overbuilt parts
Options:
  --scope <scope>     auto (default: uncommitted changes, else the branch, else the last commit),
                      working-tree, branch or last-commit
  --base <ref>        review the current branch against this ref
  --file <path>       review this file instead of a diff (repeatable; works outside git).
                      For a plan, also name the source files it touches.
  --model <id>        default gemini-4-neon, or $GEMINI_REVIEW_MODEL
  --effort <level>    low, medium, high or xhigh; default xhigh for Neon and Hydrogen on a Google plan,
                      high otherwise, or $GEMINI_REVIEW_EFFORT
  --timeout-min <n>   default 30
Everything after the options is focus text for the reviewer.
Runs on the Google plan agy is signed in to; set GEMINI_REVIEW_API_KEY to run on an API key instead.`;

// ---------------------------------------------------------------------------------------------
// Arguments

// The slash commands pass their raw arguments on stdin through a quoted heredoc, so the shell never
// runs backticks or $(...) in focus text; "--args-stdin" marks where they go.
export function readArgs(argv) {
  if (argv.at(-1) !== "--args-stdin") return argv;
  return [...argv.slice(0, -1), ...splitWords(fs.readFileSync(0, "utf8"))];
}

// Splits like a shell does for quotes: "a b", 'a b' and --file="a b" stay one word. A quote inside a
// word, such as the apostrophe in don't, stays text.
export function splitWords(text) {
  return [...text.matchAll(/(--[\w-]+=)?(["'])([\s\S]*?)\2|\S+/g)].map(([word, flag = "", quote, inner]) => (quote ? flag + inner : word));
}

const FLAGS = { "--scope": "scope", "--base": "base", "--file": "files", "--model": "model", "--effort": "effort", "--timeout-min": "timeoutMin" };

// Flags come first; the first other word starts the focus text, so a flag-like word inside it stays
// text. An unknown --option is refused, not read as focus text: a mistyped --file must not turn into a
// review of the whole repository.
export function parseArgs(words) {
  const [mode, ...rest] = words;
  if (!mode || ["--help", "-h", "help"].includes(mode) || ["--help", "-h"].includes(rest[0])) return { help: true };
  if (!TITLES[mode]) throw new Error(`unknown mode "${mode}". Use review or big-picture (see --help).`);
  const options = { mode, scope: "auto", base: null, files: [], model: null, effort: null, timeoutMin: 30 };
  let i = 0;
  for (; i < rest.length && rest[i].startsWith("--"); i++) {
    if (rest[i] === "--") {
      i++;
      break;
    }
    const [flag, inline] = rest[i].split(/=(.*)/s); // --file=PLAN.md works too
    if (!Object.hasOwn(FLAGS, flag)) throw new Error(`unknown option ${flag} (see --help). Focus text that starts with "--" goes after a lone "--".`);
    const value = inline ?? rest[++i];
    if (value === undefined) throw new Error(`${flag} needs a value.`);
    if (flag === "--file") options.files.push(value);
    else options[FLAGS[flag]] = value;
  }
  options.focus = rest.slice(i).join(" ");
  options.timeoutMin = Number(options.timeoutMin);
  if (!(options.timeoutMin > 0)) throw new Error("--timeout-min needs a positive number of minutes.");
  if (!SCOPES.includes(options.scope)) throw new Error(`unknown scope "${options.scope}". Use ${SCOPES.join(", ")}.`);
  // git would read a ref that starts with "-" as one of its own options.
  if (options.base?.startsWith("-")) throw new Error(`--base ${options.base} is not a git ref.`);
  if (options.base) options.scope = "branch";
  return options;
}

// A Google plan by default; an API key only when one is set for this tool on purpose, so a
// GEMINI_API_KEY kept for other projects never turns a review into a bill.
export function resolveModel(options, env = process.env) {
  const apiKey = env.GEMINI_REVIEW_API_KEY || null;
  const model = options.model ?? env.GEMINI_REVIEW_MODEL ?? "gemini-4-neon";
  // xhigh found clearly more bugs than high in our tests, but agy offers it only for Neon and
  // Hydrogen, and only on a plan.
  const effort = options.effort ?? env.GEMINI_REVIEW_EFFORT ?? (!apiKey && /^gemini-4-(neon|hydrogen)$/.test(model) ? "xhigh" : "high");
  if (!EFFORTS.includes(effort)) throw new Error(`unknown effort "${effort}". Use ${EFFORTS.join(", ")}.`);
  return { apiKey, model, effort };
}

// ---------------------------------------------------------------------------------------------
// What to review

// With maxBuffer, output past it is cut off instead of failing: a diff is never read whole.
function git(cwd, args, maxBuffer) {
  // core.quotePath=false keeps names such as "Übersicht.md" readable.
  const result = spawnSync("git", ["-c", "core.quotePath=false", ...args], { cwd, encoding: "utf8", maxBuffer: maxBuffer ?? 256 * 1024 * 1024 });
  if (maxBuffer && result.error?.code === "ENOBUFS") return result.stdout;
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${(result.stderr || result.error?.message || "").trim()}`);
  return result.stdout;
}
// The output without its final newline (a folder name may end in a space), or null where git fails:
// an unknown ref, no merge base, no parent.
function gitTry(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  return result.status === 0 ? result.stdout.replace(/\n$/, "") : null;
}
// NUL-separated, because line output quotes unusual names and a quoted name cannot be opened.
const gitPaths = (cwd, [command, ...args]) => git(cwd, [command, "-z", ...args]).split("\0").filter(Boolean);

const repoRoot = (dir) => {
  const root = gitTry(dir, ["rev-parse", "--show-toplevel"]);
  return root ? fs.realpathSync(root) : null;
};

const isInside = (root, file) => {
  const relative = path.relative(root, file);
  return relative !== "" && !relative.startsWith("..") && !path.isAbsolute(relative);
};

function defaultBranch(root) {
  const candidates = [gitTry(root, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]), "origin/main", "origin/master", "main", "master"];
  return candidates.find((ref) => ref && gitTry(root, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])) ?? null;
}

// The last commit's parent, or the empty tree for a first commit. A shallow clone cuts parents off,
// and its oldest commit must not pass for a first one.
function lastCommitBase(root) {
  const parent = gitTry(root, ["rev-parse", "--verify", "--quiet", "HEAD^"]);
  if (parent) return parent;
  const header = git(root, ["cat-file", "commit", "HEAD"]).split("\n\n")[0]; // not the message
  if (/^parent /m.test(header)) {
    throw new Error("the last commit's parent is not in this shallow clone. Fetch it with git fetch --deepen=1, then review again.");
  }
  return git(root, ["hash-object", "-t", "tree", "/dev/null"]).trim();
}

const section = (heading, body) => `## ${heading}\n\n${body.trim() || "(none)"}\n`;

function capText(text, maxBytes, what) {
  return Buffer.byteLength(text) <= maxBytes ? text : `${Buffer.from(text).subarray(0, maxBytes).toString()}\n\n[${what} cut off at ${maxBytes / 1024} KB; read the files in the workspace]`;
}
// The bytes that changed, read only up to the cap, so a huge generated change never has to fit in
// memory. No diff helper the repository names runs (external diff, textconv).
const PLAIN_DIFF = ["--no-ext-diff", "--no-textconv"];
function readDiff(root, args) {
  const text = git(root, ["diff", ...PLAIN_DIFF, ...args, "--"], MAX_DIFF_BYTES);
  return { text: capText(text, MAX_DIFF_BYTES, "diff"), cut: Buffer.byteLength(text) > MAX_DIFF_BYTES };
}

// In the order given, changed files first, so a long list never pushes them out.
function fileList(paths) {
  const shown = [...new Set(paths)];
  return shown.slice(0, MAX_LISTED_FILES).join("\n") + (shown.length > MAX_LISTED_FILES ? `\n[${shown.length - MAX_LISTED_FILES} more files not listed]` : "");
}

function readQuotable(file) {
  try {
    if (fs.realpathSync(file) !== file) return null;
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_QUOTED_BYTES) return null;
    const text = fs.readFileSync(file, "utf8");
    return text.includes("\0") ? null : text;
  } catch {
    return null;
  }
}

// Changed agy configuration stays out of the workspace (agy would load it), so its text goes into the
// prompt instead: an untracked file of that kind has no diff either. Only files of the reviewed
// snapshot count, so a git-ignored local file of the same name never leaves the machine; a deleted one
// shows in the diff. Returns the prompt section and the files that could not be quoted.
function quoteAgentConfig(changed, files) {
  const snapshot = new Map(files.map((file) => [file.to, file.from]));
  const quoted = [];
  const unquoted = [];
  for (const file of changed.filter((file) => isAgentConfig(file) && snapshot.has(file) && fs.existsSync(snapshot.get(file)))) {
    const text = readQuotable(snapshot.get(file));
    if (text === null) unquoted.push(file);
    else quoted.push(`### ${file}\n\`\`\`\n${text.trimEnd()}\n\`\`\``);
  }
  const sections = quoted.length ? [section("Changed agy configuration (kept out of the workspace, where agy would load it; current text)", quoted.join("\n\n"))] : [];
  return { sections, unquoted };
}

// What the reviewer cannot have seen, so the report does not pass it off as reviewed.
function coverageGaps(root, changed, diffs, config) {
  const gaps = [];
  if (diffs.some((diff) => diff.cut)) gaps.push(`the diff is longer than ${MAX_DIFF_BYTES / 1024} KB and was cut off`);
  if (changed.length > MAX_LISTED_FILES) gaps.push(`${changed.length} changed files, and the reviewer's file list stops at ${MAX_LISTED_FILES}`);
  if (config.unquoted.length) gaps.push(`agy configuration too large or unreadable to quote: ${config.unquoted.join(", ")}`);
  // A changed path that is a folder on disk is a submodule or a repository of its own. Under a folder
  // that a file replaced, lstat fails with ENOTDIR, which throwIfNoEntry does not cover.
  const isFolder = (file) => {
    try {
      return fs.lstatSync(path.join(root, file)).isDirectory();
    } catch {
      return false;
    }
  };
  const nested = changed.filter(isFolder);
  if (nested.length) gaps.push(`changes inside submodules or nested repositories (review them from inside): ${nested.join(", ")}`);
  return gaps;
}

// The tracked files as they are on disk (and the untracked ones, when uncommitted work is under
// review), changed files first so they get the size budget first. Git-ignored files never go in, nor
// do files git was told to stop watching (assume-unchanged, skip-worktree): what is on disk there may
// be local, such as credentials, and belongs to no change git reports.
function repositoryFiles(root, changed, { untracked }) {
  const listed = gitPaths(root, ["ls-files", "-v", "--cached", ...(untracked ? ["--others", "--exclude-standard"] : [])]);
  const all = listed.filter((entry) => !/^[a-zS] /.test(entry)).map((entry) => entry.slice(2));
  const first = new Set(changed);
  return [...all.filter((file) => first.has(file)), ...all.filter((file) => !first.has(file))].map((file) => ({ from: path.join(root, file), to: file }));
}

const DIFF_EVIDENCE = "The diff below is the change under review and your primary evidence. Read the code around each hunk in the workspace before judging it.";
const FILE_EVIDENCE =
  "There is no diff. Review the files listed below as they stand, at the workspace paths given; they may be code, a plan, a spec or another document. " +
  "For a plan or spec, check whether it is correct and complete and would actually work, and test its claims against the source files in the workspace.";

function workingTreeTarget(root) {
  const untracked = gitPaths(root, ["ls-files", "--others", "--exclude-standard"]);
  const changed = [...new Set([...gitPaths(root, ["diff", "--name-only", "--cached", "--"]), ...gitPaths(root, ["diff", "--name-only", "--"]), ...untracked])];
  const files = repositoryFiles(root, changed, { untracked: true });
  // Apart, because a staged change that the working tree undoes again still goes into the next commit.
  const staged = readDiff(root, ["--cached"]);
  const unstaged = readDiff(root, []);
  const config = quoteAgentConfig(changed, files);
  return {
    label: "uncommitted changes",
    evidence: DIFF_EVIDENCE,
    files,
    changed,
    gaps: coverageGaps(root, changed, [staged, unstaged], config),
    content: [
      section("Git Status", capText(git(root, ["status", "--short", "--untracked-files=all"]), 50 * 1024, "status")),
      section("Staged Diff (the index against the last commit)", staged.text),
      section("Unstaged Diff (the working tree against the index; untracked files are not in it: read them in the workspace)", unstaged.text),
      ...config.sections,
      section("Files In The Workspace (as in the working tree)", fileList(files.map((file) => file.to)))
    ].join("\n")
  };
}

export function diffTarget(options, cwd = process.cwd()) {
  const root = repoRoot(cwd);
  if (!root) throw new Error("this folder is not in a git repository, so there is no diff to review. To review a plan, a document or other files, name them with --file <path>.");
  if (root === fs.realpathSync(os.homedir()) || root === path.parse(root).root) {
    throw new Error(`the git repository is ${root}, and the agent would get a copy of all of it. Name the files with --file instead.`);
  }
  // --untracked-files=all, so a status.showUntrackedFiles setting cannot hide new files.
  const status = git(root, ["status", "--porcelain", "--untracked-files=all"]);
  if (options.scope === "working-tree" || (options.scope === "auto" && status.trim())) {
    if (!status.trim()) throw new Error("there are no uncommitted changes. Use --scope last-commit, or --base <ref> for a branch.");
    return workingTreeTarget(root);
  }
  if (!gitTry(root, ["rev-parse", "--verify", "--quiet", "HEAD"])) throw new Error("the repository has no commits yet. Review uncommitted changes with --scope working-tree.");
  // The copy comes from the files on disk, so for committed work they must be the committed ones.
  if (status.split("\n").some((line) => line && !line.startsWith("??"))) {
    throw new Error("tracked files have uncommitted edits, and the reviewer would see those instead of the committed code. Commit or stash them first, or review them with --scope working-tree.");
  }

  const ref = options.scope === "last-commit" ? null : (options.base ?? defaultBranch(root));
  const mergeBase = ref && gitTry(root, ["merge-base", "HEAD", ref]);
  if (options.scope === "branch" && !mergeBase) {
    throw new Error(`found no ${ref ? `merge base with ${ref}` : "default branch"}. Pass --base <ref> or use --scope last-commit; in a shallow clone, fetch more history first (git fetch --unshallow).`);
  }
  // auto: the branch when it has changes of its own, else the last commit
  const branch = Boolean(mergeBase) && (options.scope === "branch" || gitPaths(root, ["diff", "--name-only", mergeBase, "HEAD", "--"]).length > 0);
  const base = branch ? mergeBase : lastCommitBase(root);
  const label = branch ? `branch changes since ${ref}` : `last commit ${git(root, ["log", "-1", "--format=%h %s"]).trim()}`;
  const changed = gitPaths(root, ["diff", "--name-only", base, "HEAD", "--"]);
  if (changed.length === 0) throw new Error(`there are no changes in ${label}. Use --scope last-commit, or --base <ref> for an older starting point.`);
  const files = repositoryFiles(root, changed, { untracked: false });
  const diff = readDiff(root, [base, "HEAD"]);
  const config = quoteAgentConfig(changed, files);
  return {
    label,
    evidence: DIFF_EVIDENCE,
    files,
    changed,
    gaps: coverageGaps(root, changed, [diff], config),
    content: [
      section("Commits", git(root, ["log", "--oneline", ...(branch ? [`${base}..HEAD`] : ["-1"]), "--"])),
      section("Diff Stat", git(root, ["diff", "--stat", ...PLAIN_DIFF, base, "HEAD", "--"])),
      section("Diff", diff.text),
      ...config.sections,
      section("Files In The Workspace", fileList(files.map((file) => file.to)))
    ].join("\n")
  };
}

// Named files keep their path inside the current repository; any other file (or one agy would load
// as configuration) gets a folder of its own, and pathMap turns findings back into the given paths.
export function fileTarget(paths, cwd = process.cwd()) {
  const root = repoRoot(cwd);
  const named = paths.map((given) => {
    const literal = path.resolve(cwd, given);
    let real;
    try {
      real = fs.realpathSync(literal);
    } catch {
      throw new Error(`cannot read --file ${given}.`);
    }
    // A symlink anywhere on the path could quietly send a secret from elsewhere to Google.
    if (real !== literal) throw new Error(`--file ${given} goes through a symlink. Pass the real path instead: ${real}`);
    const stat = fs.statSync(real);
    if (!stat.isFile()) throw new Error(`--file ${given} is not a regular file.`);
    if (stat.size > MAX_FILE_BYTES) throw new Error(`--file ${given} is larger than ${MAX_FILE_BYTES / 1024 / 1024} MB.`);
    const inRepo = root && isInside(root, real) ? path.relative(root, real) : null;
    return { given, real, inRepo, keepPath: Boolean(inRepo) && !isAgentConfig(inRepo) };
  });
  // The other files go into a folder that no kept repository path starts with, in any case.
  const tops = new Set(named.filter((file) => file.keepPath).map((file) => file.inRepo.split(path.sep)[0].toLowerCase()));
  let folder = "files";
  for (let k = 2; tops.has(folder); k++) folder = `files-${k}`;
  const pathMap = {};
  let n = 0;
  const files = named.map(({ given, real, inRepo, keepPath }) => {
    const to = keepPath ? inRepo : path.join(folder, `${++n}-${path.basename(real)}`);
    pathMap[to] = inRepo ?? given;
    return { from: real, to };
  });
  return {
    label: `files as they stand: ${paths.join(", ")}`,
    evidence: FILE_EVIDENCE,
    files,
    changed: files.map((file) => file.to),
    gaps: [],
    pathMap,
    content: section("Files Under Review (all of the workspace)", fileList(files.map((file) => file.to)))
  };
}

// ---------------------------------------------------------------------------------------------
// Prompt and report

// One pass, so text from the code under review is never read as a placeholder or a replacement pattern.
export function fillTemplate(template, values) {
  return template.replace(/\{\{(\w+)\}\}/g, (match, key) => (Object.hasOwn(values, key) ? values[key] : match));
}

function buildPrompt(mode, target, focus) {
  const read = (name) => fs.readFileSync(path.join(ROOT, "prompts", name), "utf8");
  return fillTemplate(`${read("agent.md")}\n${read(`${mode}.md`)}`, {
    TARGET: target.label,
    FOCUS: focus || "(none)",
    EVIDENCE: target.evidence,
    INPUT: target.content
  });
}

// The fields the report cannot do without; render() copes when the others are missing.
const isReview = (review) =>
  ["approve", "needs-attention"].includes(review?.verdict) &&
  typeof review.summary === "string" &&
  Array.isArray(review.findings) &&
  review.findings.every((f) => SEVERITIES.includes(f?.severity) && [f.title, f.body, f.file].every((text) => typeof text === "string"));

// agy checks the reply against the schema and returns it as structured_output. Should that check
// fail on a small slip, the review is taken from the reply's text, so the run is not lost.
export function parseReview(result) {
  let review = result?.structured_output;
  if (!review) {
    const text = result?.response ?? "";
    try {
      review = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
    } catch {
      return null;
    }
  }
  return isReview(review) ? review : null;
}

function render(title, label, review) {
  const lines = [`# ${title}`, "", `Target: ${label}`, `Verdict: ${review.verdict}`, "", review.summary, ""];
  const findings = [...review.findings].sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
  lines.push(findings.length ? "Findings:" : "No material findings.");
  for (const f of findings) {
    const at = Number.isInteger(f.line_start) ? `:${f.line_start}${f.line_end > f.line_start ? `-${f.line_end}` : ""}` : "";
    const confidence = typeof f.confidence === "number" ? `, confidence ${f.confidence}` : "";
    lines.push(`- [${f.severity}] ${f.title} (${f.file}${at}${confidence})`, `  ${f.body}`);
    if (f.recommendation) lines.push(`  Recommendation: ${f.recommendation}`);
  }
  if (Array.isArray(review.next_steps) && review.next_steps.length) lines.push("", "Next steps:", ...review.next_steps.map((step) => `- ${step}`));
  return lines.join("\n");
}

function usageLine({ model, effort, apiKey }, usage, minutes) {
  const via = apiKey ? "on your Gemini API key (billed per token)" : "on your Google plan (counts against its quota)";
  const count = (n) => (n ?? 0).toLocaleString("en");
  const tokens = usage ? `${count(usage.input_tokens)} tokens in, ${count(usage.cache_read_tokens)} cached, ${count(usage.output_tokens)} out (incl. thinking)` : "agy reported no token usage";
  return `Model: ${model} at ${effort}, as an agent in Antigravity ${via} · ${tokens} · ${minutes} min`;
}

// What to do about the usual failures.
function hint(text, apiKey) {
  if (/not logged in|sign in|log in|unauthenticated|authentication/i.test(text)) {
    return apiKey ? "\n\nThe API key was refused: check GEMINI_REVIEW_API_KEY." : "\n\nagy is not signed in: run `agy` once in a terminal and sign in, or set GEMINI_REVIEW_API_KEY.";
  }
  if (/quota|usage limit|rate.?limit|resource.?exhausted|\b429\b/i.test(text)) {
    return "\n\nThe quota looks used up: `agy usage` shows when it refills. Or set GEMINI_REVIEW_API_KEY to run on an API key.";
  }
  if (/unknown model|model not found|not available|invalid model/i.test(text)) {
    return "\n\n`agy models` lists the models your plan offers: pass one with --model, or set GEMINI_REVIEW_MODEL.";
  }
  return "";
}

async function main() {
  let title = TITLES.review;
  try {
    const options = parseArgs(readArgs(process.argv.slice(2)));
    if (options.help) return void process.stdout.write(`${USAGE}\n`);
    title = TITLES[options.mode];
    const config = resolveModel(options);
    const target = options.files.length ? fileTarget(options.files) : diffTarget(options);
    const prompt = buildPrompt(options.mode, target, options.focus);
    if (Buffer.byteLength(prompt) > MAX_PROMPT_BYTES) throw new Error("the review input is too large for one prompt. Narrow it with --scope or --base, or name fewer files.");
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, "schemas", "review.schema.json"), "utf8"));

    const started = Date.now();
    const run = await runAgent({ ...config, timeoutMin: options.timeoutMin, prompt, schema, files: target.files });
    const footer = usageLine(config, run.result?.usage, ((Date.now() - started) / 60000).toFixed(1));
    const fail = (message) => {
      throw new Error(`${message}\n\n${footer}`);
    };
    if (run.error) fail(`agy could not be started: ${run.error.message}`);
    if (run.timedOut || run.result?.finished_reason === "print_timeout") {
      fail(`Gemini did not finish within ${options.timeoutMin} minutes. Give it more time with --timeout-min, or less to review with --scope, --base or --file.`);
    }
    // Only a run that agy reports as finished counts, even if a failed one left a review-shaped reply.
    const finished = run.code === 0 && run.result?.status === "SUCCESS";
    const review = finished ? parseReview(run.result) : null;
    if (!review) {
      const reply = finished && run.result.response?.trim();
      if (reply) fail(`Gemini's reply is not a review in the expected form:\n\n\`\`\`text\n${reply}\n\`\`\``);
      const denied = (run.result?.denied_actions ?? []).map((action) => `${action.action} (${action.display_name})`);
      if (finished && denied.length) fail(`Gemini tried a blocked action (${denied.join(", ")}), which ends a headless agy run. Running the review again usually works.`);
      const output = `${run.result?.error ? JSON.stringify(run.result.error) : ""}\n${run.stderr || run.stdout}`.trim();
      const status = run.result ? `, status ${run.result.status}${run.result.finished_reason ? ` (${run.result.finished_reason})` : ""}` : "";
      fail(`agy stopped without a review (exit code ${run.code}${status}).\n\n\`\`\`text\n${output.split("\n").slice(-15).join("\n").slice(-3000)}\n\`\`\`${hint(output, config.apiKey)}`);
    }
    // The workspace is gone by now: its paths become relative again, and copies of named files outside
    // the repository get the path they were given.
    const realPath = (file) => {
      const relative = String(file).startsWith(`${run.workspace}/`) ? String(file).slice(run.workspace.length + 1) : String(file).replace(/^\.\//, "");
      return target.pathMap?.[relative] ?? relative;
    };
    review.findings = review.findings.map((finding) => ({ ...finding, file: realPath(finding.file) }));
    // The verdict covers only what the reviewer could see.
    const unseen = [...run.left.size, ...run.left.links].filter((file) => target.changed.includes(file)).map(realPath);
    const gaps = [...target.gaps, ...(unseen.length ? [`changed files the reviewer's copy left out (over 2 MB, or symlinks), seen in the diff at most: ${unseen.join(", ")}`] : [])];
    const coverage = gaps.length ? `\n\nNot fully reviewed: ${gaps.join("; ")}.` : "";
    process.stdout.write(`${render(title, target.label, review)}${coverage}\n\n${footer}\n`);
  } catch (error) {
    // No process.exit(): Node finishes writing the report into the pipe before it exits.
    process.stdout.write(`# ${title}\n\n${title} failed: ${error.message}\n`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) await main();
