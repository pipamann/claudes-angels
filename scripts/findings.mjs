#!/usr/bin/env node
// The finding log. After each review round, Claude logs which reviewers ran, what they found and what came
// of each finding; `report` sums it up per reviewer, so you see which reviewer pays off on your code.
// Claude runs it as `claudes-angels`: the plugin's bin/ is on the PATH of its Bash tool.

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

const SEVERITIES = ["critical", "high", "medium", "low"];
const DECISIONS = ["fixed", "deferred", "rejected"];

export function logPath(env = process.env) {
  // The XDG spec has a relative XDG_STATE_HOME ignored: it would put the log wherever Claude happens to be.
  const state = path.isAbsolute(env.XDG_STATE_HOME ?? "") ? env.XDG_STATE_HOME : path.join(os.homedir(), ".local", "state");
  return env.CLAUDES_ANGELS_LOG || path.join(state, "claudes-angels", "findings.jsonl");
}

const usage = (file) => `Usage: claudes-angels log < round.json
       claudes-angels report

log      appends one review round, read from stdin as one JSON object:
         {"reviews": {"codex": {"model": "gpt-6.2-astra"},
                      "gemini-review": {"model": "gemini-4-neon", "minutes": 8.1, "tokens": 523000}},
          "findings": [{"by": ["codex", "gemini-review"], "severity": "high", "decision": "fixed", "title": "..."},
                       {"by": ["gemini-review"], "severity": "low", "decision": "rejected", "title": "...", "reason": "..."}]}
  reviews   every reviewer that finished its review in the round, also one that found nothing, but not
            one that failed (when none finished, log nothing); named the same way every time (codex,
            gemini-review, gemini-big-picture); with its model, minutes and tokens (in + out) where its
            report gives them
  findings  one entry per problem, naming every reviewer that reported it; [] when nobody found anything
  severity  critical, high, medium or low, as the reviewer gave it (Codex's P0 to P3); the highest if
            reviewers differ
  decision  fixed; deferred: it holds up, but you left it; rejected: it does not hold up. For deferred and
            rejected, say why in "reason".
report   sums the log up per reviewer.

The log is ${file}; set CLAUDES_ANGELS_LOG to use another file.`;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const isText = (value) => typeof value === "string" && value.trim() !== "";
const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

// Everything wrong with a round at once, so one correction fixes it.
export function checkRound(round) {
  if (!isObject(round)) return ["a round is one JSON object"];
  const problems = [];
  const reviews = isObject(round.reviews) ? round.reviews : {};
  if (!Object.keys(reviews).length) problems.push(`"reviews" must name every reviewer that ran, such as {"codex": {}}`);
  for (const [name, run] of Object.entries(reviews)) {
    if (!isText(name)) problems.push(`a reviewer in "reviews" has no name`);
    if (!isObject(run)) {
      problems.push(`reviews.${name} must be an object, {} when its report gives no numbers`);
      continue;
    }
    if (run.model !== undefined && !isText(run.model)) problems.push(`reviews.${name}.model must be text`);
    for (const key of ["minutes", "tokens"]) {
      if (run[key] !== undefined && !(Number.isFinite(run[key]) && run[key] >= 0)) problems.push(`reviews.${name}.${key} must be a number`);
    }
  }
  if (!Array.isArray(round.findings)) return [...problems, `"findings" must be a list, [] when nobody found anything`];
  round.findings.forEach((finding, i) => {
    const at = `findings[${i}]`;
    if (!isObject(finding)) return void problems.push(`${at} must be an object`);
    const { by, severity, decision } = finding;
    if (!Array.isArray(by) || !by.length || new Set(by).size !== by.length || !by.every((name) => typeof name === "string" && Object.hasOwn(reviews, name))) {
      problems.push(`${at}.by must list who found it, each once, by the names in "reviews"`);
    }
    if (!SEVERITIES.includes(severity)) problems.push(`${at}.severity must be one of ${SEVERITIES.join(", ")}`);
    if (!DECISIONS.includes(decision)) problems.push(`${at}.decision must be one of ${DECISIONS.join(", ")}`);
    if (!isText(finding.title)) problems.push(`${at}.title is missing`);
    if ((decision === "deferred" || decision === "rejected") && !isText(finding.reason)) problems.push(`${at}.reason must say why it was ${decision}`);
  });
  return problems;
}

// The repository's folder, the same from inside any of its worktrees; else the current folder.
function projectPath(cwd) {
  const git = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" });
  const common = path.resolve(cwd, git.status === 0 ? git.stdout.trim() : ".");
  return path.basename(common) === ".git" ? path.dirname(common) : common;
}

export function logRound(text, { file = logPath(), cwd = process.cwd(), now = new Date() } = {}) {
  let round;
  try {
    round = JSON.parse(text);
  } catch (error) {
    throw new Error(`stdin is not one JSON object (${error.message}). Nothing was logged.`);
  }
  const problems = checkRound(round);
  if (problems.length) throw new Error(`nothing was logged:\n- ${problems.join("\n- ")}`);
  // Only you can read the log, which names problems in your code. The date and project are the script's own.
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  fs.appendFileSync(file, `${JSON.stringify({ ...round, date: now.toISOString(), project: projectPath(cwd) })}\n`, { mode: 0o600 });
  return round;
}

// Only this script writes the log, so it is read as written. A line that is no JSON, after a hand edit say,
// stops the report with its number instead of dropping out unnoticed.
export function readLog(text) {
  return text.split("\n").flatMap((line, i) => {
    if (!line.trim()) return [];
    try {
      return [JSON.parse(line)];
    } catch {
      throw new Error(`line ${i + 1} of the log is no JSON object. Fix or delete that line (the file must keep ending in a line break), then report again.`);
    }
  });
}

// Per reviewer, and per model where the round names one, so a new model gets a row of its own.
export function summarize(rounds) {
  const rows = new Map();
  const row = (key) => rows.get(key) ?? rows.set(key, { rounds: 0, found: 0, heldUp: 0, rejected: 0, alone: [], minutes: [], tokens: [] }).get(key);
  for (const round of rounds) {
    const looked = Object.keys(round.reviews);
    const key = (name) => (round.reviews[name].model ? `${name} (${round.reviews[name].model})` : name);
    for (const name of looked) {
      const { minutes, tokens } = round.reviews[name];
      const r = row(key(name));
      r.rounds++;
      if (minutes !== undefined) r.minutes.push(minutes);
      if (tokens !== undefined) r.tokens.push(tokens);
    }
    for (const finding of round.findings) {
      for (const name of finding.by) {
        const r = row(key(name));
        r.found++;
        if (finding.decision === "rejected") r.rejected++;
        else r.heldUp++;
        // Alone counts only in rounds where another reviewer finished too.
        if (finding.decision !== "rejected" && finding.by.length === 1 && looked.length > 1) r.alone.push({ ...finding, project: round.project });
      }
    }
  }
  return rows;
}

const average = (values) => (values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null);
const minutesText = (n) => (n === null ? "" : n.toFixed(1));
const tokensText = (n) => (n === null ? "" : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : `${Math.round(n)}`);
// One line per value, so no title can start a row or a finding of its own in the report.
const oneLine = (text) => String(text).replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
const cell = (text) => oneLine(text).replaceAll("|", "\\|");

export function renderReport(rounds, file) {
  const lines = ["# Review findings", ""];
  if (!rounds.length) lines.push(`No review rounds in ${file} yet.`);
  else {
    const dates = rounds.map((round) => round.date.slice(0, 10)).sort();
    const projects = new Set(rounds.map((round) => round.project)).size;
    lines.push(`${plural(rounds.length, "review round")} in ${plural(projects, "project")}, ${dates[0]} to ${dates.at(-1)}.`, "");
    lines.push("| Reviewer | Rounds | Findings | Held up | Rejected | Found alone | Minutes | Tokens |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    const rows = [...summarize(rounds)].sort(([a, x], [b, y]) => y.heldUp - x.heldUp || a.localeCompare(b));
    for (const [name, r] of rows) {
      lines.push(`| ${cell(name)} | ${r.rounds} | ${r.found} | ${r.heldUp} | ${r.rejected} | ${r.alone.length} | ${minutesText(average(r.minutes))} | ${tokensText(average(r.tokens))} |`);
    }
    lines.push(
      "",
      "Held up: fixed, or real but deferred. Found alone: held up, and no other reviewer of the same round reported it. Minutes and tokens: per round, on average, where the reviewer reported them."
    );
    for (const [name, r] of rows.filter(([, r]) => r.alone.length)) {
      const alone = r.alone.sort((a, b) => SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity));
      lines.push("", `Found alone by ${oneLine(name)}:`, ...alone.slice(0, 5).map((f) => `- [${f.severity}] ${oneLine(f.title)} (${oneLine(path.basename(f.project))}, ${f.decision})`));
      if (alone.length > 5) lines.push(`- and ${alone.length - 5} more`);
    }
  }
  return lines.join("\n");
}

function main([command, ...rest]) {
  const file = logPath();
  if (command === "log" && !rest.length) {
    const round = logRound(fs.readFileSync(0, "utf8"), { file });
    const count = (decision) => round.findings.filter((finding) => finding.decision === decision).length;
    return `Logged a round of ${Object.keys(round.reviews).join(", ")}: ${plural(round.findings.length, "finding")}, ${count("fixed")} fixed, ${count("deferred")} deferred, ${count("rejected")} rejected.`;
  }
  if (command === "report" && !rest.length) {
    let text = "";
    try {
      text = fs.readFileSync(file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error; // no log yet is an empty one, an unreadable one is an error
    }
    return renderReport(readLog(text), file);
  }
  if (["--help", "-h", "help"].includes(command)) return usage(file);
  throw new Error(`unknown command: ${[command, ...rest].join(" ") || "(none)"}\n\n${usage(file)}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    process.stdout.write(`${main(process.argv.slice(2))}\n`);
  } catch (error) {
    process.stderr.write(`claudes-angels: ${error.message}\n`);
    process.exitCode = 1;
  }
}
