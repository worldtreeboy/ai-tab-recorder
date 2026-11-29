"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {createHash, randomUUID} = require("node:crypto");
const {spawnSync} = require("node:child_process");

const pipVersion = "26.3";
const whisperVersion = "1.2.1";

function run(executable, args) {
  const result = spawnSync(executable, args, {stdio: "inherit"});
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Setup command failed (${path.basename(executable)}).`);
}

function findPython() {
  const versionCheck = "import sys, struct; sys.exit(sys.version_info[:2] != (3, 12) or struct.calcsize('P') != 8)";
  for (const [file, args] of [["py.exe", ["-3.12"]], ["python.exe", []]]) {
    for (const dir of process.env.PATH.split(path.delimiter)) {
      const candidate = path.join(dir.replace(/^"|"$/g, ""), file);
      if (!path.isAbsolute(candidate) || !fs.existsSync(candidate)) continue;
      if (spawnSync(candidate, [...args, "-c", versionCheck], {stdio: "ignore"}).status === 0) {
        return {file: candidate, args};
      }
    }
  }
  throw new Error("Install 64-bit Python 3.12 from https://www.python.org/downloads/windows/ with the Windows Python launcher or add python.exe to PATH.");
}

function writeAtomically(destination, content) {
  const pending = path.join(path.dirname(destination), randomUUID() + ".tmp");
  try {
    fs.writeFileSync(pending, content, {flag: "wx"});
    fs.renameSync(pending, destination);
  } finally {
    fs.rmSync(pending, {force: true});
  }
}

function setup() {
  if (process.platform !== "win32" || !process.env.LOCALAPPDATA) throw new Error("Setup requires Windows.");
  const runtime = path.join(process.env.LOCALAPPDATA, "AI Tab Recorder");
  const integration = path.join(runtime, "integration");
  const entry = path.join(integration, "recorder-mcp.cjs");
  const interpreter = path.join(runtime, "venv", "Scripts", "python.exe");
  if (process.argv[2] === "--check") {
    try {
      const installed = fs.readFileSync(entry, "utf8").match(/^\/\/ Snapshot ([a-f0-9]{64})$/m);
      const required = require("./package.json").dependencies.playwright;
      const packages = path.join(runtime, "venv", "Lib", "site-packages");
      return installed && fs.existsSync(interpreter)
        && fs.existsSync(path.join(packages, `pip-${pipVersion}.dist-info`, "METADATA"))
        && fs.existsSync(path.join(packages, `faster_whisper-${whisperVersion}.dist-info`, "METADATA"))
        && ["recorder-mcp.cjs", "control-pipe.cjs"].every(name => fs.existsSync(path.join(integration, installed[1], name)))
        && require("./node_modules/playwright/package.json").version === required
        && require("./node_modules/playwright-core/package.json").version === required;
    } catch {
      return false;
    }
  }
  const relative = path.relative(__dirname, integration);
  if (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(".." + path.sep)) {
    throw new Error("Move the source folder outside the local application data directory before running setup.");
  }
  fs.mkdirSync(runtime, {recursive: true});
  const venv = path.join(runtime, "venv");
  if (!fs.existsSync(interpreter)) {
    const python = findPython();
    run(python.file, [...python.args, "-m", "venv", venv]);
  }
  run(interpreter, ["-m", "pip", "install", "--only-binary=:all:", `pip==${pipVersion}`]);
  run(interpreter, ["-m", "pip", "install", "--only-binary=:all:", `faster-whisper==${whisperVersion}`]);
  run(interpreter, ["-c", "from faster_whisper import WhisperModel"]);
  const files = ["recorder-mcp.cjs", "control-pipe.cjs"].map(name =>
    [name, fs.readFileSync(path.join(__dirname, name))]);
  const hash = createHash("sha256");
  for (const [name, content] of files) hash.update(name + "\0" + content.length + "\0").update(content);
  const version = hash.digest("hex");
  const snapshot = path.join(integration, version);
  fs.mkdirSync(snapshot, {recursive: true});
  for (const [name, content] of files) {
    writeAtomically(path.join(snapshot, name), content);
  }
  writeAtomically(entry, `// Snapshot ${version}\nrequire("./${version}/recorder-mcp.cjs");\n`);
  console.log("Ready. Open Choose AI.cmd or Start recorder.cmd.");
  return true;
}

try {
  if (!setup()) process.exitCode = 1;
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
