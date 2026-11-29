// The AI clients share one local browser session for this Windows user.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const {spawn} = require("node:child_process");
const {setTimeout: delay} = require("node:timers/promises");
const {chromium} = require("playwright");
const {pipeAddress, createControlServer, connectControl} = require("./control-pipe.cjs");
const {actOnPage, playback, courseAddress, displayUrl} = require("./browser-actions.cjs");
const {inspectCourse, isWebsite, youtubeVideoId} = require("./course-state.cjs");
const {runMonitor, readProgress, eventsSince} = require("./course-monitor.cjs");

const runtime = path.join(process.env.LOCALAPPDATA, "AI Tab Recorder");
const home = process.env.AI_TAB_RECORDER_HOME || runtime;
const lessonProfile = path.join(home, "Lesson browser");
const secretPath = path.join(home, "control.key");
const progressDir = path.join(home, "Course progress");
const help = `Control the dedicated lesson browser from Codex, Kimi, Claude, Grok or GLM.
  signin [url]   Switch the idle lesson browser to regular Chrome for manual sign-in
  open [url]     Choose a website or return to the current lesson
  website        Show the website address field when the recorder is idle
  go <url>       Navigate the lesson tab
  inspect        List visible headings, links and buttons
  click <label>  Click a named link or button in the lesson
  play | pause   Control the lesson player
  player         Check elapsed time, duration and whether the lesson has ended
  track          Attach the live course monitor to the lesson browser
  progress       Read the current lesson, playback state and recent transitions
  events [seq]   Read observed transitions after a sequence number
  wait-next      Wait for the following lesson's video to begin playing
  start          Record tab audio (select the lesson tab on first use)
  stop           Finish recording and wait for the locally saved transcript
  status         Show recording state and saved file paths
  close          Close the dedicated browser after saving`;

async function getKey() {
  fs.mkdirSync(home, {recursive: true});
  try {
    const key = crypto.randomBytes(32).toString("hex");
    fs.writeFileSync(secretPath, key, {flag: "wx", mode: 0o600});
    return key;
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  // Concurrent first launches can observe the new file before its creator finishes writing.
  for (let attempt = 0; attempt < 8; attempt++) {
    const key = fs.readFileSync(secretPath, "utf8");
    if (/^[0-9a-f]{64}$/.test(key)) return key;
    if (key.length) break;
    await delay(25);
  }
  throw new Error("Could not read the local recorder session key.");
}

async function createBrowser(onClosed) {
  const python = path.join(runtime, "venv", "Scripts", "python.exe");
  if (!fs.existsSync(python)) throw new Error("Run Start recorder.cmd once to set up local speech recognition.");
  const connectionFile = path.join(home, "connection-" + crypto.randomUUID() + ".json");
  const backend = spawn(python, [path.join(__dirname, "lesson_server.py"), "--no-browser",
    "--connection-file", connectionFile, "--stop-on-stdin-close", "--lesson-profile", lessonProfile], {
    windowsHide: true, stdio: ["pipe", "ignore", "pipe"]
  });
  let diagnostic = "";
  backend.stderr.on("data", chunk => { diagnostic = (diagnostic + chunk).slice(-1600); });
  backend.on("error", error => { diagnostic = error.message; });
  backend.stdin.on("error", () => {});
  let context, connection;
  try {
    for (let attempt = 0; attempt < 150; attempt++) {
      try {
        const data = JSON.parse(fs.readFileSync(connectionFile, "utf8"));
        if (Number.isInteger(data?.port) && data.port > 0 && data.port < 65536 &&
            typeof data.token === "string" && /^[a-zA-Z0-9_-]{32,128}$/.test(data.token)) {
          connection = data;
          break;
        }
      } catch (error) {
        if (error.code !== "ENOENT" && !(error instanceof SyntaxError)) throw error;
      }
      if (backend.exitCode !== null || !backend.pid) throw new Error("Recorder server failed. " + diagnostic);
      await delay(100);
    }
    if (!connection) throw new Error("Timed out starting the local recorder server. " + diagnostic);
    fs.rmSync(connectionFile);
    const origin = "http://127.0.0.1:" + connection.port;
    context = await chromium.launchPersistentContext(lessonProfile, {
      channel: "chrome", headless: false, viewport: null, acceptDownloads: true, chromiumSandbox: true,
      ignoreDefaultArgs: ["--disable-popup-blocking", "--disable-ipc-flooding-protection",
        "--enable-unsafe-swiftshader", "--unsafely-disable-devtools-self-xss-warnings"]
    });
    const lesson = context.pages()[0] || await context.newPage();
    const handle = crypto.randomUUID();
    await lesson.addInitScript(({handle, origin}) => {
      if (self === top && navigator.mediaDevices?.setCaptureHandleConfig) {
        navigator.mediaDevices.setCaptureHandleConfig({handle, permittedOrigins: [origin]});
      }
    }, {handle, origin});
    const recorder = await context.newPage();
    const recorderUrl = origin + "/recorder.html?control=1&handle=" + handle;
    await recorder.exposeBinding("lessonRecordingContext", async ({frame}) => {
      if (frame !== recorder.mainFrame() || frame.url() !== recorderUrl) return null;
      const {course, section, lesson: title, lessonKey, hasPlayer, ended} = await sampleLesson(lesson, origin);
      return title ? {course, section, lesson: title, lessonKey, hasPlayer, ended} : null;
    });
    // Preserve a manual recovery download if the local upload fails.
    recorder.on("download", async download => {
      const url = URL.canParse(download.url()) ? new URL(download.url()) : null;
      if (url?.protocol !== "blob:" || url.origin !== origin || recorder.url() !== recorderUrl) {
        await download.cancel().catch(() => {});
        return;
      }
      const root = await recorderDocument(recorder, recorderUrl).catch(() => null);
      if (!root) {
        await download.cancel().catch(() => {});
        return;
      }
      try {
        const folder = path.join(os.homedir(), "Downloads", "AI Tab Recorder");
        await fs.promises.mkdir(folder, {recursive: true});
        const file = path.join(folder, "Recovered lesson " + crypto.randomUUID() + ".webm");
        await download.saveAs(file);
        await root.evaluate((root, file) => {
          root.querySelector("#status").textContent = "Audio saved to " + file;
        }, file);
      } catch (error) {
        await root.evaluate((root, message) => {
          root.querySelector("#status").textContent = "Could not save audio. " + message;
        }, error.message).catch(() => {});
      } finally { await root.dispose().catch(() => {}); }
    });
    await recorder.goto(recorderUrl + "#key=" + connection.token);
    await recorder.waitForFunction(() => typeof window.lessonControl?.status === "function");
    context.once("close", () => { backend.stdin.end(); onClosed(); });
    return {context, lesson, recorder, recorderUrl, origin};
  } catch (error) {
    if (context) await context.close().catch(() => {});
    backend.stdin.end();
    if (connection && error.message.includes(connection.token)) {
      throw new Error(error.message.replaceAll(connection.token, "[redacted]"));
    }
    throw error;
  } finally {
    fs.rmSync(connectionFile, {force: true});
  }
}

// Pin controls to this document. A navigation invalidates its handles instead of
// silently resolving a selector or a status message in the next website.
async function recorderDocument(recorder, expectedUrl) {
  if (!recorder.isClosed() && recorder.url() === expectedUrl) {
    const handle = await recorder.evaluateHandle(url => location.href === url ? document.documentElement : null, expectedUrl);
    if (handle.asElement()) return handle.asElement();
    await handle.dispose();
  }
  throw new Error("The recorder page changed. Run close, then open to start a new session.");
}

const current = root => root.evaluate(element => element.ownerDocument.defaultView.lessonControl.status());

async function clickRecorder(root, selector) {
  const button = await root.$(selector);
  if (!button) throw new Error("The recorder control is unavailable.");
  try { await button.click(); } finally { await button.dispose(); }
}

const commandArity = {open: 1, website: 0, go: 1, click: 1, inspect: 0, play: 0, pause: 0, player: 0,
  start: 0, stop: 0, close: 0, status: 0, sample: 0};

function validateCommand(command, args) {
  if (typeof command !== "string" || !Object.hasOwn(commandArity, command)) {
    throw new Error("Unknown lesson browser action.");
  }
  const count = commandArity[command];
  if (!Array.isArray(args) || (args.length !== count && !(command === "open" && !args.length)) ||
      !args.every(arg => typeof arg === "string" && arg.trim())) {
    throw new Error("Invalid arguments for " + command + ". See --help.");
  }
  if ((command === "go" || command === "open") && args.length) courseAddress(args[0]);
}

async function serve() {
  const key = await getKey();
  let browser, working = false;
  const server = createControlServer(key, socket => {
    socket.on("error", () => {});
    const handshake = setTimeout(() => socket.destroy(), 5000);
    socket.once("close", () => clearTimeout(handshake));
    let message = "";
    socket.setEncoding("utf8");
    socket.on("data", async chunk => {
      message += chunk;
      if (message.length > 16000) { socket.destroy(); return; }
      if (!message.includes("\n")) return;
      clearTimeout(handshake);
      socket.removeAllListeners("data");
      let ownsLock = false;
      let root;
      try {
        let request;
        try { request = JSON.parse(message.trim()); }
        catch { throw new Error("Invalid recorder request."); }
        const {command, args} = request;
        validateCommand(command, args);
        const opensBrowser = command === "open" || command === "website";
        if (command !== "status" && command !== "sample") {
          if (working && browser && opensBrowser && !args.length) {
            socket.end(JSON.stringify({result: {url: displayUrl(browser.lesson.url())}}) + "\n");
            return;
          }
          if (working) throw new Error("A browser command is in progress. Use status to check it.");
          ownsLock = working = true;
        }
        const firstOpen = !browser && opensBrowser;
        if (firstOpen) browser = await createBrowser(() => server.close());
        if (!browser) throw new Error("Open the lesson browser first.");
        const {recorder, lesson, context, recorderUrl, origin} = browser;
        if (command !== "close" && (recorder.isClosed() || lesson.isClosed())) {
          throw new Error("One of the dedicated tabs was closed. Run close, then open to start a new session.");
        }
        if (command !== "close" || (!recorder.isClosed() && recorder.url() === recorderUrl)) {
          root = await recorderDocument(recorder, recorderUrl);
        }
        let result;
        switch (command) {
          case "open":
          case "website": {
            const state = await current(root);
            const empty = ["about:blank", "chrome://newtab/", "chrome://new-tab-page/"].includes(lesson.url());
            if (args.length) await actOnPage(lesson, "go", args);
            else if ((empty || command === "website") && !state.recording && !state.busy) {
              await actOnPage(lesson, "go", [origin + "/lesson"]);
            }
            if (!state.busy) await lesson.bringToFront();
            result = {title: await lesson.evaluate(() => document.title.slice(0, 240)), url: displayUrl(lesson.url())};
            break;
          }
          case "status": {
            const state = await current(root);
            const url = lesson.url();
            result = {...state, url: displayUrl(url),
              canChooseWebsite: !working && !state.recording && !state.busy && isWebsite(url) && new URL(url).origin !== origin};
            break;
          }
          case "sample": result = await sampleLesson(lesson, origin); break;
          case "start": {
            let state = await current(root);
            if (state.recording || state.busy) throw new Error("Recorder is busy. Check status.");
            if (!state.connected) {
              await recorder.bringToFront();
              await clickRecorder(root, "#connect");
              await recorder.waitForFunction(element => !element.ownerDocument.defaultView.lessonControl.status().busy, root, {timeout: 120000});
              state = await current(root);
              if (!state.connected) throw new Error(state.error || state.status);
            }
            await clickRecorder(root, "#record");
            state = await current(root);
            if (!state.recording) throw new Error(state.error || state.status);
            await lesson.bringToFront();
            result = state;
            break;
          }
          case "stop": {
            if (!(await current(root)).recording) throw new Error("There is no active recording. Check status for saved paths.");
            await clickRecorder(root, "#stop");
            await recorder.waitForFunction(element => {
              const s = element.ownerDocument.defaultView.lessonControl.status();
              return !s.busy && !s.recording;
            }, root, {timeout: 0});
            result = await current(root);
            if (result.error) throw new Error(result.error + (result.audioPath ? " Audio: " + result.audioPath : ""));
            break;
          }
          case "close": {
            const state = root ? await current(root) : {};
            if (state.busy || state.recording) throw new Error("Finish the active recording and wait for the transcript before closing.");
            await context.close();
            result = {status: "Browser closed."};
            break;
          }
          default:
            result = await actOnPage(lesson, command, args);
        }
        socket.end(JSON.stringify({result}) + "\n");
      } catch (error) {
        socket.end(JSON.stringify({error: error.message}) + "\n");
        if (!browser && ownsLock) server.close();
      } finally {
        if (ownsLock) working = false;
        if (root) await root.dispose().catch(() => {});
      }
    });
  });
  server.on("error", error => {
    if (error.code !== "EADDRINUSE") console.error(error.message);
    process.exitCode = 1;
  });
  server.maxConnections = 64;
  server.listen(pipeAddress(key));
}

function request(command, args, key) {
  return new Promise((resolve, reject) => {
    let response = "";
    const socket = connectControl(key);
    socket.setEncoding("utf8");
    socket.once("secureConnect", () => socket.write(JSON.stringify({command, args}) + "\n"));
    socket.on("data", chunk => { response += chunk; });
    socket.on("error", reject);
    socket.on("end", () => {
      try {
        const reply = JSON.parse(response);
        if (reply.error) throw new Error(reply.error);
        resolve(reply.result);
      } catch (error) { reject(error); }
    });
  });
}

async function signIn(args, key) {
  if (args.length > 1) {
    throw new Error("Use signin with one full course URL.");
  }
  const url = args.length ? courseAddress(args[0]).href : "chrome://newtab/";
  const roots = [process.env.ProgramW6432, process.env.ProgramFiles,
    process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter(Boolean);
  const chrome = roots.map(root => path.join(root, "Google", "Chrome", "Application", "chrome.exe"))
    .find(file => fs.existsSync(file));
  if (!chrome) throw new Error("Could not find the installed Google Chrome browser.");

  // The existing close command checks for a recording or pending transcription.
  try {
    await request("close", [], key);
  } catch (error) {
    if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
  }
  const child = spawn(chrome, ["--user-data-dir=" + lessonProfile, "--profile-directory=Default",
    "--new-window", url], {detached: true, stdio: "ignore"});
  await new Promise((resolve, reject) => { child.once("spawn", resolve); child.once("error", reject); });
  child.unref();
  console.log("Enter your website in the dedicated Chrome window and complete sign-in.");
  console.log("Close that window, run node lesson.cjs open, and enter your website there to record.");
}

async function optionalPlayer(read) {
  try { return await read(); }
  catch (error) {
    if (/Could not find a visible|More than one visible/.test(error.message)) return null;
    throw error;
  }
}

function identityAddress(input) {
  if (!URL.canParse(input)) return "";
  const url = new URL(input);
  // Ignore rotating signed URLs and tracking parameters when recognizing a lesson.
  const ids = ["v", "id", "unit", "lesson", "video", "episode", "chapter"].map(key => url.searchParams.get(key));
  return JSON.stringify([url.origin, url.pathname, ...ids]);
}

async function sampleLesson(page, recorderOrigin) {
  const url = page.url();
  if (!isWebsite(url) || new URL(url).origin === recorderOrigin) return {outsideCourse: true, hasPlayer: false};
  const readTitle = () => page.evaluate(() => document.title.slice(0, 240));
  const title = await readTitle();
  const media = await optionalPlayer(() => playback(page, "sample"));
  const {source, mediaTitle, ...state} = media || {};
  const identity = await inspectCourse(page, mediaTitle);
  if (page.url() !== url || await readTitle() !== title) throw new Error("Lesson is changing.");
  const digest = value => crypto.createHash("sha256").update(value).digest("hex");
  const videoId = youtubeVideoId(url);
  const mediaKey = videoId ? digest("youtube:" + videoId) : source ? digest(identityAddress(source)) : null;
  const lessonKey = videoId ? mediaKey : digest(JSON.stringify([identityAddress(url), identity.lesson, mediaKey]));
  return {...identity, ...state, mediaKey, lessonKey, hasPlayer: !!media};
}

async function monitorBrowser(key, resumeSessionId) {
  await runMonitor({directory: progressDir, resumeSessionId, readState: () => request("sample", [], key)});
}

async function attachMonitor(key) {
  await request("status", [], key);
  const previous = await readProgress(progressDir);
  if (previous?.active && !previous.stale) return previous;
  const worker = spawn(process.execPath, [__filename, "__monitor"], {
    detached: true, windowsHide: true, stdio: "ignore"
  });
  await new Promise((resolve, reject) => { worker.once("spawn", resolve); worker.once("error", reject); });
  worker.unref();
  for (let attempt = 0; attempt < 40; attempt++) {
    await delay(250);
    const latest = await readProgress(progressDir);
    if (latest?.active && !latest.stale) return latest;
  }
  throw new Error("The monitor has not received a course sample yet. Run progress to check.");
}

async function waitForNextLesson(key) {
  const initial = await attachMonitor(key);
  let sequence = initial.sequence;
  let nextSelected = false;
  for (;;) {
    await delay(1000);
    const progress = await readProgress(progressDir);
    if (!progress?.active || progress.sessionId !== initial.sessionId) throw new Error("The monitored session ended.");
    if (Date.now() - Date.parse(progress.checkedAt) > 30000) {
      throw new Error("The monitor stopped responding. Run track again to reconnect.");
    }
    for (const event of await eventsSince(progressDir, sequence, initial.sessionId)) {
      sequence = event.sequence;
      if (event.kind === "lesson_selected") nextSelected = true;
      if (nextSelected && event.kind === "playback_started") return event;
    }
  }
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || ["-h", "--help", "help"].includes(command)) return console.log(help);
  if (command === "__serve") return serve();
  const key = await getKey();
  if (command === "__monitor") return monitorBrowser(key, args[0]);
  if (command === "track") return console.log(JSON.stringify(await attachMonitor(key), null, 2));
  if (command === "wait-next") return console.log(JSON.stringify(await waitForNextLesson(key), null, 2));
  if (command === "progress") {
    const latest = await readProgress(progressDir);
    if (!latest) throw new Error("Monitoring has not started. Run track in the open lesson browser.");
    return console.log(JSON.stringify(latest, null, 2));
  }
  if (command === "events") {
    const cursor = Number(args[0] || 0);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error("Use a nonnegative event sequence number.");
    return console.log(JSON.stringify(await eventsSince(progressDir, cursor, args[1]), null, 2));
  }
  if (command === "signin") return signIn(args, key);
  for (let attempt = 0; attempt < 50; attempt++) {
    try {
      const result = await request(command, args, key);
      if (command === "open" || command === "website" || (command === "start" && result.recording)) {
        try { await attachMonitor(key); }
        catch (error) { console.error("Course monitor: " + error.message); }
      }
      console.log(JSON.stringify(result, null, 2));
      return;
    } catch (error) {
      if (error.message.startsWith("A browser command is in progress") && attempt < 15) {
        await delay(180);
        continue;
      }
      if (!["ENOENT", "ECONNREFUSED"].includes(error.code)) throw error;
      if (command !== "open" && command !== "website") throw new Error("The lesson browser is closed. Run open first.");
      if (!attempt) {
        const worker = spawn(process.execPath, [__filename, "__serve"], {
          detached: true, windowsHide: true, stdio: "ignore"
        });
        worker.unref();
      }
      await delay(150);
    }
  }
  throw new Error("The local browser controller did not start.");
}
main().catch(error => { console.error(error.message); process.exitCode = 1; });
