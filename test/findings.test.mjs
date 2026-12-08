import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkRound, logPath, logRound, readLog, renderReport, summarize } from "../scripts/findings.mjs";

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "claudes-angels");
const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "angels-log-test-")));
  made.push(dir);
  return dir;
};

// The fixture repository must not depend on this machine's git setup, such as commit signing or hooks.
const gitConfig = path.join(tempDir(), "gitconfig");
fs.writeFileSync(gitConfig, "[user]\n\tname = t\n\temail = t@example.com\n[init]\n\tdefaultBranch = main\n");
Object.assign(process.env, { GIT_CONFIG_GLOBAL: gitConfig, GIT_CONFIG_NOSYSTEM: "1" });

const round = (reviews, findings) => ({ reviews, findings });
const finding = (by, decision, extra = {}) => ({ by, severity: "medium", decision, title: `${by.join("+")} ${decision}`, ...(decision === "fixed" ? {} : { reason: "why" }), ...extra });

test("a well-formed round passes, and every problem in a bad one is named at once", () => {
  assert.deepEqual(checkRound(round({ codex: {}, "gemini-review": { model: "gemini-4-neon", minutes: 8.1, tokens: 523000 } }, [finding(["codex", "gemini-review"], "fixed")])), []);
  assert.deepEqual(checkRound(round({ codex: {} }, [])), [], "a clean round has no findings");
  const problems = checkRound(
    round({ codex: { minutes: "8" }, grok: [] }, [
      { by: ["gemini"], severity: "P1", decision: "fix", title: "" },
      { by: ["codex", "codex"], severity: "low", decision: "rejected", title: "t" },
      finding(["codex"], "deferred", { reason: " " })
    ])
  );
  assert.deepEqual(problems, [
    "reviews.codex.minutes must be a number",
    "reviews.grok must be an object, {} when its report gives no numbers",
    'findings[0].by must list who found it, each once, by the names in "reviews"',
    "findings[0].severity must be one of critical, high, medium, low",
    "findings[0].decision must be one of fixed, deferred, rejected",
    "findings[0].title is missing",
    'findings[1].by must list who found it, each once, by the names in "reviews"',
    "findings[1].reason must say why it was rejected",
    "findings[2].reason must say why it was deferred"
  ]);
  assert.match(checkRound({ findings: [] })[0], /"reviews" must name every reviewer/);
  assert.match(checkRound(round({ codex: {} }))[0], /"findings" must be a list/);
  assert.deepEqual(checkRound([]), ["a round is one JSON object"]);
});

test("a logged round gets the date and the repository, also from a worktree; only its owner reads it; a bad one is not written", () => {
  const home = tempDir();
  const project = path.join(home, "my-app");
  fs.mkdirSync(project);
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "first");
  git("worktree", "add", "-q", path.join(home, "wt-feature"));
  const file = path.join(home, "state", "findings.jsonl");
  const now = new Date("2026-12-08T10:00:00Z");

  logRound(JSON.stringify({ ...round({ codex: {} }, [finding(["codex"], "fixed")]), date: "2020-01-01", project: "elsewhere" }), { file, cwd: path.join(home, "wt-feature"), now });
  logRound(JSON.stringify(round({ codex: {} }, [])), { file, cwd: home, now });
  fs.mkdirSync(path.join(project, "src", "deep"), { recursive: true });
  logRound(JSON.stringify(round({ codex: {} }, [])), { file, cwd: path.join(project, "src", "deep"), now });
  const [first, second, third] = fs.readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(first.date, "2026-12-08T10:00:00.000Z", "the script's date, not the input's");
  assert.equal(first.project, project);
  assert.equal(first.findings[0].title, "codex fixed");
  assert.equal(second.project, home, "outside git, the folder");
  assert.equal(third.project, project, "from a subfolder, the repository");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(path.dirname(file)).mode & 0o777, 0o700);

  assert.throws(() => logRound("{", { file, cwd: home }), /not one JSON object/);
  assert.throws(() => logRound(JSON.stringify(round({ codex: {} }, [finding(["grok"], "fixed")])), { file, cwd: home }), /nothing was logged:\n- findings\[0\]\.by/);
  assert.equal(fs.readFileSync(file, "utf8").trim().split("\n").length, 3);
});

test("the log lives in the XDG state folder unless CLAUDES_ANGELS_LOG names a file", () => {
  assert.equal(logPath({ CLAUDES_ANGELS_LOG: "/x/log.jsonl", XDG_STATE_HOME: "/s" }), "/x/log.jsonl");
  assert.equal(logPath({ XDG_STATE_HOME: "/s" }), "/s/claudes-angels/findings.jsonl");
  const fallback = path.join(os.homedir(), ".local", "state", "claudes-angels", "findings.jsonl");
  assert.equal(logPath({}), fallback);
  assert.equal(logPath({ XDG_STATE_HOME: "state" }), fallback, "a relative XDG_STATE_HOME is ignored");
});

test("the report counts per reviewer and model, and 'found alone' only where another reviewer looked", () => {
  const lines = [
    { date: "2026-11-30T09:00:00Z", project: "old", ...round({ codex: {} }, [finding(["codex"], "fixed")]) },
    {
      date: "2026-12-01T09:00:00Z",
      project: "app",
      ...round({ codex: { minutes: 4, tokens: 1000 }, "gemini-review": { model: "gemini-4-neon", minutes: 8, tokens: 600000 } }, [
        finding(["codex", "gemini-review"], "fixed", { severity: "high" }),
        finding(["codex"], "fixed", { severity: "low", title: "codex alone" }),
        finding(["gemini-review"], "rejected"),
        finding(["gemini-review"], "deferred", { severity: "critical", title: "gemini alone" }),
        finding(["gemini-review"], "fixed", { severity: "low", title: "two\n- [critical] lines" })
      ])
    },
    // A rerun with Codex alone: nobody else looked, so nothing in it is found alone.
    { date: "2026-12-02T09:00:00Z", project: "app", ...round({ codex: { minutes: 2 } }, [finding(["codex"], "fixed")]) }
  ];
  const text = `${lines.map((line) => JSON.stringify(line)).join("\n")}\n\n`;
  const rounds = readLog(text);
  assert.equal(rounds.length, 3);
  assert.throws(() => readLog(`${text}{"reviews":`), /line 5 of the log is no JSON object/, "a broken line stops the report and is named");

  const rows = Object.fromEntries([...summarize(rounds)].map(([name, r]) => [name, { ...r, alone: r.alone.map((f) => f.title) }]));
  assert.deepEqual(rows, {
    codex: { rounds: 3, found: 4, heldUp: 4, rejected: 0, alone: ["codex alone"], minutes: [4, 2], tokens: [1000] },
    "gemini-review (gemini-4-neon)": { rounds: 1, found: 4, heldUp: 3, rejected: 1, alone: ["gemini alone", "two\n- [critical] lines"], minutes: [8], tokens: [600000] }
  });

  const report = renderReport(rounds, "/x/log.jsonl");
  assert.match(report, /3 review rounds in 2 projects, 2026-11-30 to 2026-12-02\./);
  assert.match(report, /\| codex \| 3 \| 4 \| 4 \| 0 \| 1 \| 3\.0 \| 1k \|/);
  assert.match(report, /\| gemini-review \(gemini-4-neon\) \| 1 \| 4 \| 3 \| 1 \| 2 \| 8\.0 \| 600k \|/);
  assert.match(report, /Found alone by gemini-review \(gemini-4-neon\):\n- \[critical\] gemini alone \(app, deferred\)\n- \[low\] two - \[critical\] lines \(app, fixed\)/);
  assert.match(renderReport([], "/x/log.jsonl"), /No review rounds in \/x\/log\.jsonl yet\./);
});

test("the claudes-angels command logs from stdin, reports, and refuses what it does not know", () => {
  const env = { ...process.env, CLAUDES_ANGELS_LOG: path.join(tempDir(), "log.jsonl") };
  const run = (args, input = "") => spawnSync(BIN, args, { env, input, encoding: "utf8" });

  const logged = run(["log"], JSON.stringify(round({ codex: {}, "gemini-big-picture": {} }, [finding(["gemini-big-picture"], "deferred")])));
  assert.equal(logged.status, 0, logged.stderr);
  assert.match(logged.stdout, /Logged a round of codex, gemini-big-picture: 1 finding, 0 fixed, 1 deferred, 0 rejected\./);
  assert.match(run(["report"]).stdout, /\| gemini-big-picture \| 1 \| 1 \| 1 \| 0 \| 1 \| {2}\| {2}\|/);

  const bad = run(["log"], "{}");
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /^claudes-angels: nothing was logged:/);
  assert.equal(run(["report", "--since", "2026-12-01"]).status, 1, "report takes no options");
  const unreadable = spawnSync(BIN, ["report"], { env: { ...env, CLAUDES_ANGELS_LOG: tempDir() }, encoding: "utf8" });
  assert.equal(unreadable.status, 1, "a log that cannot be read is no empty history");
  assert.match(unreadable.stderr, /EISDIR/);
  assert.equal(run(["frobnicate"]).status, 1);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /claudes-angels log < round\.json/);
});
