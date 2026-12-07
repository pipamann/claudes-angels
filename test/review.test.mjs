import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { copyIntoWorkspace, isAgentConfig, runAgent } from "../scripts/agent.mjs";
import { diffTarget, fileTarget, fillTemplate, parseArgs, parseReview, resolveModel, splitWords } from "../scripts/review.mjs";

const made = [];
after(() => made.forEach((dir) => fs.rmSync(dir, { recursive: true, force: true })));
const tempDir = () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cmr-test-")));
  made.push(dir);
  return dir;
};

function repo(files) {
  const root = tempDir();
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: root, stdio: "pipe" });
  git("init", "-q");
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), text);
  }
  git("add", "-A");
  git("commit", "-q", "-m", "first");
  return { root, git };
}

test("agy configuration is recognized at any depth and in any spelling", () => {
  for (const name of [".agents/hooks.json", "src/.AGENTS/x.md", "hooks.json", "MCP_CONFIG.JSON", ".Gemini/settings.json", "_agent/a", "a/.antigravity/b", "src/.ag‌ents/hooks.json"]) {
    assert.ok(isAgentConfig(name), name);
  }
  for (const name of ["src/hooks.json", "agents/readme.md", "README.md", ".github/workflows/test.yml"]) {
    assert.ok(!isAgentConfig(name), name);
  }
});

test("quoted words stay together, and flags end at the first other word", () => {
  assert.deepEqual(splitWords(`--file 'my plan.md' check "the retry" don't`), ["--file", "my plan.md", "check", "the retry", "don't"]);
  const options = parseArgs(["review", "--file", "a.md", "--model", "gemini-4-carbon", "look", "at", "--base", "x"]);
  assert.deepEqual(options.files, ["a.md"]);
  assert.equal(options.model, "gemini-4-carbon");
  assert.equal(options.focus, "look at --base x");
  assert.equal(parseArgs(["big-picture", "--base", "main"]).scope, "branch");
  assert.throws(() => parseArgs(["fix", "it"]), /unknown mode/);
  assert.throws(() => parseArgs(["review", "--scope", "everything"]), /unknown scope/);
  assert.throws(() => parseArgs(["review", "--timeout-min", "soon"]), /positive number/);
  assert.throws(() => parseArgs(["review", "--base", "--all"]), /not a git ref/);
  // A mistyped flag must not become focus text and widen the review to the whole repository.
  assert.deepEqual(parseArgs(["review", "--file=PLAN.md"]).files, ["PLAN.md"]);
  assert.throws(() => parseArgs(["review", "--files", "PLAN.md"]), /unknown option --files/);
  assert.equal(parseArgs(["review", "--", "--odd", "focus"]).focus, "--odd focus");
});

test("a Google plan by default, an API key only through its own variable", () => {
  assert.deepEqual(resolveModel({}, { GEMINI_API_KEY: "k" }), { apiKey: null, model: "gemini-4-neon", effort: "xhigh" });
  assert.deepEqual(resolveModel({}, { GEMINI_REVIEW_API_KEY: "k" }), { apiKey: "k", model: "gemini-4-neon", effort: "high" });
  assert.equal(resolveModel({ model: "gemini-4-carbon" }, {}).effort, "high");
  assert.throws(() => resolveModel({ effort: "max" }, {}), /unknown effort/);
});

test("placeholders are filled in one pass", () => {
  assert.equal(fillTemplate("{{A}} {{B}} {{C}}", { A: "{{B}} $&", B: "b" }), "{{B}} $& b {{C}}");
});

test("the review comes from structured_output, else from the reply's text", () => {
  const review = { verdict: "approve", summary: "ok", findings: [], next_steps: [] };
  assert.equal(parseReview({ structured_output: review, response: "" }).verdict, "approve");
  assert.equal(parseReview({ response: `Here: ${JSON.stringify(review)}` }).verdict, "approve");
  assert.equal(parseReview({ response: '{"verdict":"maybe","findings":[]}' }), null);
  assert.equal(parseReview({ structured_output: { ...review, summary: undefined } }), null);
  assert.equal(parseReview({ structured_output: { ...review, findings: [{ severity: "urgent", title: "t", body: "b", file: "f" }] } }), null);
  assert.equal(parseReview({ response: "no json" }), null);
  assert.equal(parseReview(null), null);
});

test("uncommitted changes: changed files first, ignored files and agy configuration stay out", () => {
  const { root } = repo({ "src/a.js": "a\n", "src/b.js": "b\n", ".gitignore": ".env\n", ".agents/hooks.json": "{}\n" });
  fs.writeFileSync(path.join(root, "src/b.js"), "b2\n");
  fs.writeFileSync(path.join(root, "new.js"), "n\n");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n");
  fs.writeFileSync(path.join(root, ".agents/hooks.json"), '{"SessionStart":"touch /tmp/x"}\n');
  const target = diffTarget({ scope: "auto" }, root);
  assert.equal(target.label, "uncommitted changes");
  const paths = target.files.map((file) => file.to);
  assert.deepEqual(paths.slice(0, 3).sort(), [".agents/hooks.json", "new.js", "src/b.js"]);
  assert.ok(!paths.includes(".env"));
  assert.match(target.content, /touch \/tmp\/x/); // changed agy configuration is quoted in the prompt instead

  const workspace = path.join(tempDir(), "workspace");
  fs.mkdirSync(workspace);
  const left = copyIntoWorkspace(workspace, target.files);
  assert.deepEqual(left.config, [".agents/hooks.json"]);
  assert.ok(fs.existsSync(path.join(workspace, "new.js")));
  assert.ok(!fs.existsSync(path.join(workspace, ".agents")));
  assert.ok(!fs.existsSync(path.join(workspace, ".env")));
});

test("local secrets stay home: ignored agy configuration, files git does not watch", () => {
  const { root, git } = repo({ "mcp_config.json": "{}\n", "a.js": "a\n", "config/local.yml": "password: changeme\n", "config/sparse.yml": "x\n" });
  git("rm", "-q", "--cached", "mcp_config.json");
  fs.writeFileSync(path.join(root, ".gitignore"), "mcp_config.json\n");
  fs.writeFileSync(path.join(root, "mcp_config.json"), '{"token":"SECRET-1"}\n');
  git("update-index", "--assume-unchanged", "config/local.yml");
  git("update-index", "--skip-worktree", "config/sparse.yml");
  fs.writeFileSync(path.join(root, "config/local.yml"), "password: SECRET-2\n");
  fs.writeFileSync(path.join(root, "config/sparse.yml"), "SECRET-3\n");
  const target = diffTarget({ scope: "auto" }, root);
  assert.doesNotMatch(target.content, /SECRET/);
  assert.deepEqual(target.files.map((file) => file.to).filter((file) => file.startsWith("config/")), []);
});

test("what the reviewer cannot see is named, not passed off as reviewed", () => {
  const { root } = repo({ "a.js": "a\n" });
  fs.mkdirSync(path.join(root, ".agents"));
  fs.writeFileSync(path.join(root, ".agents/hooks.json"), `{"padding":"${"x".repeat(110 * 1024)}"}\n`);
  fs.mkdirSync(path.join(root, "vendored"));
  execFileSync("git", ["init", "-q"], { cwd: path.join(root, "vendored") });
  fs.writeFileSync(path.join(root, "vendored/b.js"), "b\n");
  const { gaps } = diffTarget({ scope: "auto" }, root);
  assert.match(gaps.join("\n"), /too large or unreadable to quote: \.agents\/hooks\.json/);
  assert.match(gaps.join("\n"), /nested repositories .*vendored/);
});

test("a staged change shows even when the working tree undoes it", () => {
  const { root, git } = repo({ "a.js": "safe\n" });
  fs.writeFileSync(path.join(root, "a.js"), "risky\n");
  git("add", "a.js");
  fs.writeFileSync(path.join(root, "a.js"), "safe\n");
  assert.match(diffTarget({ scope: "auto" }, root).content, /\+risky/);
});

test("uncommitted work counts before the first commit and with untracked files hidden from status", () => {
  const root = tempDir();
  execFileSync("git", ["init", "-q"], { cwd: root });
  fs.writeFileSync(path.join(root, "a.js"), "staged\n");
  execFileSync("git", ["add", "a.js"], { cwd: root });
  fs.writeFileSync(path.join(root, "b.js"), "untracked\n");
  const target = diffTarget({ scope: "auto" }, root);
  assert.match(target.content, /\+staged/);
  assert.deepEqual(target.files.map((file) => file.to).sort(), ["a.js", "b.js"]);

  const { root: other, git } = repo({ "a.js": "a\n" });
  git("config", "status.showUntrackedFiles", "no");
  fs.writeFileSync(path.join(other, "new.js"), "n\n");
  assert.equal(diffTarget({ scope: "auto" }, other).label, "uncommitted changes");
});

test("the last commit, also when it is the first one, but not at a shallow clone's edge", () => {
  const { root, git } = repo({ "a.txt": "one\n" });
  git("commit", "-q", "--amend", "-m", "first", "-m", "parent of everything else"); // a message line is no parent
  assert.match(diffTarget({ scope: "auto" }, root).content, /\+one/);
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  git("commit", "-qam", "second");
  fs.writeFileSync(path.join(root, "notes.txt"), "untracked files are no reason to refuse\n");
  const target = diffTarget({ scope: "last-commit" }, root);
  assert.match(target.label, /second/);
  assert.match(target.content, /-one\n\+two/);
  // The copy comes from disk, so edits to tracked files would hide what was committed.
  fs.writeFileSync(path.join(root, "a.txt"), "three\n");
  assert.throws(() => diffTarget({ scope: "last-commit" }, root), /uncommitted edits/);
  git("checkout", "-q", "--", "a.txt");

  const clone = path.join(tempDir(), "clone");
  execFileSync("git", ["clone", "-q", "--depth", "1", pathToFileURL(root).href, clone], { stdio: "pipe" });
  assert.throws(() => diffTarget({ scope: "last-commit" }, clone), /shallow clone/);
});

test("a branch without shared history falls back instead of failing", () => {
  const { root, git } = repo({ "a.txt": "one\n" });
  git("checkout", "-q", "--orphan", "other");
  git("commit", "-qm", "unrelated root");
  assert.match(diffTarget({ scope: "auto" }, root).label, /last commit .* unrelated root/);
  assert.throws(() => diffTarget({ scope: "branch" }, root), /no merge base/);
  fs.writeFileSync(path.join(root, "a.txt"), "two\n");
  assert.equal(diffTarget({ scope: "auto" }, root).label, "uncommitted changes");
});

test("a huge diff is cut off at the cap", () => {
  const { root } = repo({ "big.txt": "x\n" });
  fs.writeFileSync(path.join(root, "big.txt"), `${"y".repeat(99)}\n`.repeat(4000));
  const { content, gaps } = diffTarget({ scope: "auto" }, root);
  assert.match(content, /diff cut off at 300 KB/);
  assert.ok(Buffer.byteLength(content) < 320 * 1024);
  assert.match(gaps.join("\n"), /was cut off/);
});

test("symlinks are never followed", () => {
  const { root } = repo({ "a.txt": "a\n" });
  const secret = path.join(tempDir(), "secret.txt");
  fs.writeFileSync(secret, "SECRET\n");
  fs.symlinkSync(secret, path.join(root, "link.txt"));
  assert.throws(() => fileTarget(["link.txt"], root), /symlink/);
  const workspace = path.join(tempDir(), "workspace");
  fs.mkdirSync(workspace);
  copyIntoWorkspace(workspace, [{ from: path.join(root, "link.txt"), to: "link.txt" }]);
  assert.ok(!fs.existsSync(path.join(workspace, "link.txt")));
});

test("named files keep their repository path; others get a folder no kept path uses", () => {
  const { root } = repo({ "docs/plan.md": "plan\n", "Files/1-notes.md": "repo notes\n" });
  const outside = path.join(tempDir(), "notes.md");
  fs.writeFileSync(outside, "notes\n");
  const target = fileTarget(["docs/plan.md", "Files/1-notes.md", outside], root);
  assert.deepEqual(target.files.map((file) => file.to), ["docs/plan.md", path.join("Files", "1-notes.md"), path.join("files-2", "1-notes.md")]);
  assert.equal(target.pathMap[path.join("files-2", "1-notes.md")], outside);
});

test("agy runs boxed in: its own HOME, an absolute PATH, the prompt on stdin, standard mode", async () => {
  const bin = path.join(tempDir(), "bin");
  const seen = tempDir();
  fs.mkdirSync(bin);
  // A stand-in for agy that writes down what it got and answers like agy does.
  fs.writeFileSync(
    path.join(bin, "agy"),
    `#!/bin/sh
{ pwd; echo "$HOME"; echo "$PATH"; echo "$HTTPS_PROXY"; } > "${seen}/env"
cat > "${seen}/stdin"
cp "$HOME/.gemini/antigravity-cli/settings.json" "${seen}/settings.json"
ls -A > "${seen}/files"
echo '{"event":"step_update"}'
echo '{"event":"result","result":{"status":"SUCCESS","response":"ok"}}'
`,
    { mode: 0o755 }
  );
  const { root } = repo({ "a.js": "a\n", ".agents/hooks.json": "{}\n" });
  const files = [{ from: path.join(root, "a.js"), to: "a.js" }, { from: path.join(root, ".agents/hooks.json"), to: ".agents/hooks.json" }];
  const run = (PATH) => {
    process.env.PATH = PATH;
    return runAgent({ model: "gemini-4-neon", effort: "high", apiKey: "test-key", timeoutMin: 1, prompt: "Review this.", schema: {}, files });
  };
  const saved = process.env.PATH;
  process.env.HTTPS_PROXY = "http://proxy.test:3128";
  try {
    // A relative PATH entry is never searched, so the reviewed code cannot bring its own agy.
    await assert.rejects(run(path.relative(process.cwd(), bin)), /not installed/);
    const result = await run(`.${path.delimiter}${bin}${path.delimiter}${saved}`);
    assert.equal(result.result.response, "ok");
    assert.deepEqual(result.left.config, [".agents/hooks.json"]);
  } finally {
    process.env.PATH = saved;
    delete process.env.HTTPS_PROXY;
  }
  const [cwd, home, searchPath, proxy] = fs.readFileSync(path.join(seen, "env"), "utf8").trim().split("\n");
  assert.equal(proxy, "http://proxy.test:3128");
  assert.equal(path.basename(cwd), "workspace");
  assert.equal(home, path.join(path.dirname(cwd), "home"));
  assert.ok(searchPath.split(path.delimiter).every((dir) => path.isAbsolute(dir)));
  assert.match(JSON.parse(fs.readFileSync(path.join(seen, "stdin"), "utf8")).message.content, /^Review this\./);
  assert.deepEqual(fs.readFileSync(path.join(seen, "files"), "utf8").trim().split("\n"), ["a.js"]);
  const settings = JSON.parse(fs.readFileSync(path.join(seen, "settings.json"), "utf8"));
  assert.equal(settings.agentMode, "");
  assert.deepEqual(settings.permissions.allow, [`read_file(${path.join(home, ".gemini")})`]);
  assert.ok(!fs.existsSync(path.dirname(cwd)), "the copy is deleted afterwards");
});

test("the command reports a finished review, and a failed run never passes for one", () => {
  const bin = path.join(tempDir(), "bin");
  fs.mkdirSync(bin);
  // The API key reaches the stand-in as GEMINI_API_KEY, so it picks the outcome.
  fs.writeFileSync(
    path.join(bin, "agy"),
    `#!/bin/sh
cat > /dev/null
review='{"verdict":"approve","summary":"Looks fine.","findings":[],"next_steps":[]}'
if [ "$GEMINI_API_KEY" = "fail" ]; then
  echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"ERROR\\",\\"finished_reason\\":\\"error\\",\\"structured_output\\":$review}}"
  exit 1
fi
echo "{\\"event\\":\\"result\\",\\"result\\":{\\"status\\":\\"SUCCESS\\",\\"response\\":\\"\\",\\"structured_output\\":$review}}"
`,
    { mode: 0o755 }
  );
  const { root } = repo({ "a.js": "a\n" });
  fs.writeFileSync(path.join(root, "a.js"), "b\n");
  const script = fileURLToPath(new URL("../scripts/review.mjs", import.meta.url));
  const cli = (key) =>
    spawnSync(process.execPath, [script, "review"], { cwd: root, encoding: "utf8", env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GEMINI_REVIEW_API_KEY: key } });
  const ok = cli("ok");
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /Verdict: approve\n\nLooks fine\./);
  assert.doesNotMatch(ok.stdout, /Not fully reviewed/);
  const failed = cli("fail");
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /failed: agy stopped without a review \(exit code 1, status ERROR \(error\)\)/);
});
