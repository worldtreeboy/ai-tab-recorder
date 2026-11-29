"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {spawnSync} = require("node:child_process");

const clients = {
  codex: "@openai/codex",
  claude: "@anthropic-ai/claude-code",
  grok: "@xai-official/grok",
  opencode: "opencode-ai"
};
const accounts = {
  kimi: [["Kimi Code Plan", "kimi-code-plan-global", "kimi-for-coding"], ["Moonshot API", "moonshotai", "kimi-k3.1-pro"]],
  glm: [["Z.AI Coding Plan", "zai-coding-plan", "glm-5.3-flash"], ["Z.AI API", "zai", "glm-5.3-flash"]]
};

function choice(keys, labels) {
  console.log(labels.map((label, index) => `[${keys[index]}] ${label}`).join("\n"));
  const selected = spawnSync(path.join(process.env.SystemRoot, "System32", "choice.exe"),
    ["/c", keys, "/n", "/m", "Choose an option "], {stdio: "inherit"});
  if (!selected.status || selected.status > keys.length) throw new Error("Selection cancelled.");
  return selected.status - 1;
}

// Resolve native clients and the actual program behind an official npm shim.
// All launches use argument arrays, including paths containing spaces or shell characters.
function findClient(name) {
  const paths = [...process.env.PATH.split(path.delimiter), path.join(os.homedir(), ".local", "bin"),
    path.join(process.env.APPDATA, "npm"), path.join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Links")];
  for (const raw of paths) {
    const dir = raw.replace(/^"|"$/g, "");
    if (!path.isAbsolute(dir)) continue;
    const relative = path.relative(__dirname, dir);
    if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) continue;
    const executable = path.join(dir, name + ".exe");
    if (fs.existsSync(executable)) return {file: executable, args: []};
    if (!fs.existsSync(path.join(dir, name + ".cmd"))) continue;
    const modules = path.basename(dir) === ".bin" ? path.dirname(dir) : path.join(dir, "node_modules");
    const pkg = path.join(modules, clients[name]);
    if (!fs.existsSync(path.join(pkg, "package.json"))) continue;
    const {bin} = JSON.parse(fs.readFileSync(path.join(pkg, "package.json"), "utf8"));
    const entry = typeof bin === "string" ? bin : bin?.[name];
    if (!entry || !fs.existsSync(path.join(pkg, entry))) continue;
    const file = path.join(pkg, entry);
    return path.extname(file).toLowerCase() === ".exe" ? {file, args: []} : {file: process.execPath, args: [file]};
  }
  const install = clients[name] + (name === "opencode" ? "@1.19.6" : "");
  throw new Error(`Install ${name} and reopen the chooser. npm install -g ${install}`);
}

function run(client, args) {
  const result = spawnSync(client.file, [...client.args, ...args], {cwd: __dirname, stdio: "inherit"});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error("The command ended before completing. See the client message above.");
}

function modelArgs(client, name) {
  const options = accounts[name];
  const [, provider, preferred] = options[choice("PA", options.map(([label]) => label))];
  function list() {
    const result = spawnSync(client.file, [...client.args, "models", provider],
      {cwd: __dirname, encoding: "utf8", env: {...process.env, NO_COLOR: "1"}});
    if (result.error) throw result.error;
    return result.status === 0 ? result.stdout.split(/\r?\n/).map(line => line.trim())
      .filter(line => line.startsWith(provider + "/") && /^[a-zA-Z0-9._\/-]+$/.test(line)) : [];
  }
  let models = list();
  if (!models.length) {
    run(client, ["auth", "login", "--provider", provider]);
    models = list();
  }
  if (!models.length) throw new Error(`OpenCode did not list models for ${provider}. Check your account in OpenCode.`);
  const model = models.includes(provider + "/" + preferred) ? provider + "/" + preferred : models[0];
  console.log(`Opening OpenCode with ${model}. Use /models to switch.`);
  return ["--model", model];
}

function main() {
  const runtime = path.join(process.env.LOCALAPPDATA, "AI Tab Recorder");
  if (!fs.existsSync(path.join(runtime, "venv", "Scripts", "python.exe"))) throw new Error("Run Setup.cmd first.");
  const node = {file: process.execPath, args: []};
  const controller = (command) => run(node, [path.join(__dirname, "lesson.cjs"), command]);
  const names = ["codex", "kimi", "claude", "grok", "glm", "signin", "manual"];
  const selected = process.argv[2] || names[choice("CKAXZSM",
    ["Codex", "Kimi", "Claude Code", "Grok Build", "GLM", "Sign into a website in regular Chrome", "Manual recording"])];
  if (!names.includes(selected)) throw new Error("Choose a client listed in the menu.");
  if (selected === "manual") return run({file: path.join(runtime, "venv", "Scripts", "python.exe"), args: []},
    [path.join(__dirname, "lesson_server.py")]);
  const chromeFolders = ["ProgramW6432", "ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"];
  if (!chromeFolders.some(key => process.env[key] &&
      fs.existsSync(path.join(process.env[key], "Google", "Chrome", "Application", "chrome.exe")))) {
    throw new Error("Install desktop Google Chrome from https://www.google.com/chrome/ and reopen the chooser.");
  }
  if (selected === "signin") {
    controller("signin");
    console.log("After signing in, close the dedicated Chrome window and reopen Choose AI.cmd.");
    return;
  }
  const client = findClient(accounts[selected] ? "opencode" : selected);
  let args = [];
  if (accounts[selected]) args = modelArgs(client, selected);
  if (selected === "codex") {
    const integration = path.join(runtime, "integration");
    if (!fs.existsSync(path.join(integration, "recorder-mcp.cjs"))) throw new Error("Run Setup.cmd to install the Codex adapter.");
    const config = {
      command: process.execPath,
      args: ["recorder-mcp.cjs"],
      cwd: integration,
      env_vars: ["LOCALAPPDATA", "AI_TAB_RECORDER_HOME"],
      tool_timeout_sec: 18000
    };
    args = Object.entries(config).flatMap(([key, value]) =>
      ["-c", "mcp_servers.lesson_recorder." + key + "=" + JSON.stringify(value)]);
  }
  const check = spawnSync(node.file, [path.join(__dirname, "lesson.cjs"), "status"], {encoding: "utf8"});
  if (check.error) throw check.error;
  const existing = check.status === 0 ? JSON.parse(check.stdout) : null;
  let action = "open";
  if (existing?.canChooseWebsite) {
    if (choice("KN", ["Keep the current website", "Enter a new website address"]) === 1) action = "website";
  }
  controller(action);
  console.log("Use the dedicated tab for your website. Ask your assistant to start recording when ready.");
  run(client, args);
}

try {
  main();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
