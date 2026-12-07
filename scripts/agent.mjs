// Runs Gemini as a read-only agent in Google's Antigravity CLI (agy) on a throwaway copy of the files
// under review:
//   const sandbox = makeSandbox({ model, apiKey });       // checks agy, writes its settings
//   try {
//     const copy = stageWorkspace(sandbox.workspace, files); // what went in, what stayed out and why
//     const outcome = await runAgent(sandbox, { effort, timeoutMin, prompt, schema });
//   } finally {
//     sandbox.remove();
//   }
//
// The agent reads code that may not be trustworthy, so it is boxed in:
// - It gets an empty HOME of its own, so none of your agy setup loads (MCP servers, plugins, skills,
//   hooks, history). On your Google plan that HOME links one folder, ~/Library/Keychains, where agy
//   keeps its login on macOS; no token is read or copied. With an API key, the key goes into agy's
//   environment instead.
// - Its workspace is a copy of the files, never the repository: no .git folder, no git-ignored files
//   (.env), no symlinks, nothing over 2 MB.
// - No agy configuration from the reviewed code goes into the copy: agy loads hooks from a workspace's
//   .agents/ folder and runs them as shell commands outside every permission rule.
// - It reads only inside the copy and agy's own files: agy runs in its standard mode, which refuses
//   every other read in a headless run (the auto mode it would pick reads anywhere), and that ends the run.
// - Deny rules block shell commands, file writes, URL fetches and MCP tools; a denied call only
//   returns an error to the model. agy counts its Python tool (run_workflow) as a command, so that is
//   refused too (tested with agy 1.5.25). agy's web search cannot be switched off: its queries go to Google,
//   like the code itself.
// - Paid AI credits stay off, so a used-up plan stops instead of costing money.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const API_MODEL_ALIAS = "review"; // the model's name in agy's settings when it runs on an API key
const MAX_OUTPUT_CHARS = 8 * 1024 * 1024;
const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "ALL_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "all_proxy", "no_proxy"];

// agy's customization folders (refused at any depth) and the config files it reads at a workspace root.
const CONFIG_DIRS = [".agents", ".agent", "_agents", "_agent", ".gemini", ".antigravity"];
const CONFIG_FILES = ["hooks.json", "mcp_config.json", "skills.json", "plugins.json", "sidecar.json", "sidecars.json"];

// macOS file systems ignore case, so ".AGENTS" is the same folder as ".agents" to agy; NFKC also maps
// look-alike letters (such as the long s) onto plain ones, and HFS+ ignores invisible format characters
// such as the zero-width joiner.
const fold = (name) => name.normalize("NFKC").replace(/\p{Cf}/gu, "").toLowerCase();
export function isAgentConfig(relativePath) {
  const parts = relativePath.split(/[\\/]/).map(fold);
  return parts.some((part) => CONFIG_DIRS.includes(part)) || (parts.length === 1 && CONFIG_FILES.includes(parts[0]));
}

// The entry itself, or null where the path leads to none: deleted, under a folder that a file
// replaced, or through a symlink loop. Any other failure (such as a folder without permission) is an
// error, not a deleted file.
function lstatOrNull(file) {
  try {
    return fs.lstatSync(file);
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "ELOOP"].includes(error.code)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------------------------------------
// The sandbox

function agySettings({ home, model, onPlan }) {
  return {
    // agy -p runs in "auto" mode wherever that mode is available (since agy 1.5.7), and auto reads files
    // outside the workspace without asking (since 1.5.14). The standard mode ("") asks instead, and a
    // headless run cannot answer, so such a read is refused.
    agentMode: "",
    allowNonWorkspaceAccess: false,
    useG1Credits: false,
    // On an API key, agy reaches Gemini 4 models only as custom models, and it puts everything after
    // "gemini-api://" into the request path, so that must be the bare model id.
    ...(onPlan ? {} : { modelProvider: "gemini", customModelsConfig: { customModels: { [API_MODEL_ALIAS]: { modelName: `gemini-api://${model}` } } } }),
    permissions: {
      // agy points the model at its built-in skills in HOME/.gemini and tells it to read them; a read
      // outside the allowed paths would end the run. Nothing else in HOME is allowed, so the keychain
      // link in Library stays out of reach in any spelling, and the deny rule repeats that.
      allow: [`read_file(${path.join(home, ".gemini")})`],
      deny: [`read_file(${path.join(home, "Library")})`, "command(*)", "write_file(*)", "read_url(*)", "execute_url(*)", "mcp(*)"]
    }
  };
}

const killGroup = (child, signal) => {
  try {
    process.kill(-child.pid, signal);
  } catch {
    // the group is gone already
  }
};

// The sandbox in use, so Ctrl-C or a kill from Claude Code still stops agy and deletes the copy.
let active = null;
let handlersInstalled = false;
function installSignalHandlers() {
  if (handlersInstalled) return;
  handlersInstalled = true;
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.once(signal, () => {
      if (active?.child) killGroup(active.child, "SIGKILL");
      if (active) fs.rmSync(active.base, { recursive: true, force: true });
      process.exit(signal === "SIGINT" ? 130 : 143);
    });
  }
}

// agy is looked up by absolute path before it starts inside the copied repository: a relative PATH
// entry such as "." would otherwise find a program that the reviewed code brought along.
function findAgy() {
  const dirs = (process.env.PATH ?? "").split(path.delimiter).filter((dir) => path.isAbsolute(dir));
  for (const dir of dirs) {
    const file = path.join(dir, "agy");
    try {
      fs.accessSync(file, fs.constants.X_OK);
      if (fs.statSync(file).isFile()) return { file, searchPath: dirs.join(path.delimiter) };
    } catch {
      // not in this folder
    }
  }
  throw new Error("agy, the Antigravity CLI, is not installed or not on PATH (macOS: brew install --cask antigravity-cli). See SETUP.md.");
}

// A throwaway folder for one run: an empty HOME with agy's settings, and an empty workspace. apiKey:
// run on that Gemini API key; without one, on the Google plan agy is signed in to.
export function makeSandbox({ model, apiKey }) {
  if (!/^[a-z0-9][a-z0-9.-]*$/.test(model)) throw new Error(`"${model}" is not a Gemini model id.`);
  // A timeout stops agy and its helpers as one POSIX process group, which Windows does not have.
  if (process.platform === "win32") throw new Error("Windows is not supported (macOS and Linux are).");
  const onPlan = !apiKey;
  if (onPlan && process.platform !== "darwin") {
    throw new Error("reviews on a Google plan run on macOS only for now (agy keeps its login in the macOS keychain). Set GEMINI_REVIEW_API_KEY to review on an API key.");
  }
  const agy = findAgy();
  installSignalHandlers();
  // The real path: on macOS /var is really /private/var, and agy resolves the workspace that way.
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "gemini-review-")));
  const sandbox = {
    model,
    apiKey,
    agy,
    base,
    home: path.join(base, "home"),
    workspace: path.join(base, "workspace"),
    child: null,
    remove() {
      if (active === sandbox) active = null;
      fs.rmSync(base, { recursive: true, force: true });
    }
  };
  active = sandbox;
  try {
    const configDir = path.join(sandbox.home, ".gemini", "antigravity-cli");
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(sandbox.workspace);
    if (onPlan) {
      // macOS finds the login keychain through $HOME. The real home comes from the user database, so
      // a changed environment cannot point the link elsewhere.
      fs.mkdirSync(path.join(sandbox.home, "Library"));
      fs.symlinkSync(path.join(os.userInfo().homedir, "Library", "Keychains"), path.join(sandbox.home, "Library", "Keychains"));
    }
    fs.writeFileSync(path.join(configDir, "settings.json"), JSON.stringify(agySettings({ home: sandbox.home, model, onPlan })));
    return sandbox;
  } catch (error) {
    sandbox.remove();
    throw error;
  }
}

// Why a file stays out of the copy: agy would load it as configuration; a symlink, or a path through
// one, is never followed (a dangling one included); a folder is a nested repository or submodule.
function leftOutReason(relative, from, stat, total) {
  if (isAgentConfig(relative)) return "config";
  if (stat.isSymbolicLink()) return "symlink";
  if (stat.isDirectory()) return "folder";
  if (!stat.isFile()) return "special";
  if (fs.realpathSync(from) !== from) return "symlink";
  if (stat.size > MAX_FILE_BYTES) return "size";
  if (total + stat.size > MAX_TOTAL_BYTES) return "budget";
  return null;
}

// Copies files ([{ from, to }]: from an absolute real path, to the path inside the workspace) into the
// workspace. The most important come first: they get the size budget first, and the first entry for a
// path wins. Returns the paths copied, in that order, and those left out with the reason (config,
// symlink, folder, special, size, budget). A deleted file is in neither.
export function stageWorkspace(workspace, files) {
  const copied = [];
  const omitted = [];
  const folders = new Set([workspace]);
  const seen = new Set();
  let total = 0;
  for (const { from, to } of files) {
    const dest = path.resolve(workspace, to);
    if (seen.has(dest) || !dest.startsWith(workspace + path.sep)) continue;
    seen.add(dest);
    const stat = lstatOrNull(from);
    if (!stat) continue; // deleted in the working tree
    const reason = leftOutReason(path.relative(workspace, dest), from, stat, total); // "./hooks.json" is "hooks.json"
    if (reason) {
      omitted.push({ to, reason });
      continue;
    }
    for (let dir = path.dirname(dest); !folders.has(dir); dir = path.dirname(dir)) folders.add(dir);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(from, dest, fs.constants.COPYFILE_FICLONE); // copy-on-write where the disk supports it
    total += stat.size;
    copied.push(to);
  }
  // The file system has the last word: a name it treats as one of agy's, in any spelling, stops the run.
  for (const dir of folders) {
    for (const name of dir === workspace ? [...CONFIG_DIRS, ...CONFIG_FILES] : CONFIG_DIRS) {
      const found = path.join(dir, name);
      if (fs.existsSync(found)) throw new Error(`"${path.relative(workspace, found)}" (agy configuration) ended up in the copy, so agy was not started.`);
    }
  }
  return { copied, omitted };
}

// ---------------------------------------------------------------------------------------------
// The run

function run(command, args, { cwd, env, input, timeoutMs, sandbox }) {
  return new Promise((resolve) => {
    // A process group of its own, so the helpers agy starts stop with it.
    const child = spawn(command, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], detached: true });
    sandbox.child = child;
    child.stdin.on("error", () => {}); // agy quit before reading the prompt: its exit code and output say why
    child.stdin.end(input);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const timers = [];
    // Only the end of agy's output is kept, however long a run talks: the result event comes last.
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout = (stdout + chunk).slice(-MAX_OUTPUT_CHARS)));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr = (stderr + chunk).slice(-MAX_OUTPUT_CHARS)));
    const finish = (code, signal, error = null) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      killGroup(child, "SIGKILL"); // whatever agy left running
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({ code, signal, stdout, stderr, timedOut, error });
    };
    timers.push(
      setTimeout(() => {
        timedOut = true;
        killGroup(child, "SIGTERM");
        timers.push(setTimeout(() => finish(null, null), 5000));
      }, timeoutMs)
    );
    // A helper that outlives agy can hold the pipes open, so "close" might never come.
    child.on("exit", (code, signal) => settled || timers.push(setTimeout(() => finish(code, signal), 5000)));
    child.on("close", (code, signal) => finish(code, signal));
    child.on("error", (error) => finish(null, null, error));
  });
}

// agy reports progress as one JSON event per line and ends with a "result" event; any other line is
// something it said.
function readOutput(stdout) {
  const events = [];
  const other = [];
  for (const line of stdout.split("\n")) {
    let event = null;
    try {
      event = JSON.parse(line);
    } catch {
      // not an event
    }
    if (event?.event) events.push(event);
    else if (line.trim()) other.push(line);
  }
  return { result: events.findLast((event) => event.event === "result")?.result ?? null, other };
}

// What became of a run: { ok: true, result } when agy finished it, else { ok: false, message } with
// timedOut when it ran out of time, or with reported, the error agy's result event names, and said, all
// agy said about the failure (message quotes its end).
// Both carry the token usage and the actions agy refused.
export function runOutcome({ code, signal = null, stdout, stderr, timedOut = false, error = null }) {
  const { result, other } = readOutput(stdout);
  const outcome = { usage: result?.usage ?? null, denied: (result?.denied_actions ?? []).map((action) => `${action.action} (${action.display_name})`) };
  if (error) return { ...outcome, ok: false, message: `agy could not be started: ${error.message}` };
  if (timedOut || result?.finished_reason === "print_timeout") return { ...outcome, ok: false, timedOut: true, message: "agy ran out of time." };
  if (code === 0 && !signal && result?.status === "SUCCESS") return { ...outcome, ok: true, result };
  const how = signal ? `stopped by ${signal}` : `exit code ${code}`;
  const status = result ? `, status ${result.status}${result.finished_reason ? ` (${result.finished_reason})` : ""}` : "";
  // Its stderr, the output lines that are no progress events, and last, where the quote's cut keeps it,
  // the error its result event reports (agy 1.5.25 puts an unknown model there and on stderr).
  const reported = typeof result?.error === "string" ? result.error : result?.error ? JSON.stringify(result.error) : "";
  const said = [stderr.trim(), ...other, reported].filter(Boolean).join("\n");
  const quote = said ? `\n\n\`\`\`text\n${said.split("\n").slice(-15).join("\n").slice(-3000)}\n\`\`\`` : "";
  const blocked = outcome.denied.length ? `\n\nBlocked along the way: ${outcome.denied.join(", ")}.` : "";
  return { ...outcome, ok: false, reported, said, message: `agy stopped without finishing the run (${how}${status}).${quote}${blocked}` };
}

// Runs agy once in a staged sandbox (see makeSandbox and stageWorkspace) and returns runOutcome.
export async function runAgent(sandbox, { effort, timeoutMin, prompt, schema }) {
  const schemaFile = path.join(sandbox.base, "schema.json");
  fs.writeFileSync(schemaFile, JSON.stringify(schema));
  const timeoutMs = timeoutMin * 60 * 1000;
  const args = [
    // The prompt goes in on stdin, where no process list shows it and no argument length limit applies.
    "--input-format",
    "stream-json",
    "--output-format",
    "stream-json",
    "--model",
    sandbox.apiKey ? API_MODEL_ALIAS : sandbox.model,
    "--effort",
    effort,
    "--json-schema",
    schemaFile,
    "--disable-slash-commands",
    // agy stops itself and reports why 30 seconds before the hard stop above.
    "--print-timeout",
    `${Math.max(60, Math.round(timeoutMs / 1000) - 30)}s`
  ];
  const env = {
    PATH: sandbox.agy.searchPath,
    HOME: sandbox.home,
    TMPDIR: os.tmpdir(),
    LANG: process.env.LANG ?? "en_US.UTF-8",
    USER: os.userInfo().username,
    // Where Google is reachable only through a proxy.
    ...Object.fromEntries(PROXY_VARIABLES.filter((name) => process.env[name]).map((name) => [name, process.env[name]])),
    ...(sandbox.apiKey ? { GEMINI_API_KEY: sandbox.apiKey } : {})
  };
  const input = `${JSON.stringify({ event: "user", message: { content: prompt } })}\n`;
  return runOutcome(await run(sandbox.agy.file, args, { cwd: sandbox.workspace, env, input, timeoutMs, sandbox }));
}
