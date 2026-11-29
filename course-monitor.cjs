"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
const net = require("node:net");
const {createHash, randomUUID} = require("node:crypto");
const {setTimeout: delay} = require("node:timers/promises");

const snapshotName = "course-progress.json";
const seconds = n => Number.isFinite(n) && n >= 0 ? n : null;

function differentMedia(a, b) {
  if (!a || !b) return false;
  if (a.mediaKey && b.mediaKey && a.mediaKey !== b.mediaKey) return true;
  return a.duration !== null && b.duration !== null && Math.abs(a.duration - b.duration) > 0.5;
}

class Timeline {
  constructor() {
    this.reset();
  }

  reset() {
    this.identity = {course: null, section: null, lesson: null};
    this.previous = null;
    this.oldPlayer = null;
    this.phase = null;
    this.lessonKey = null;
    this.lessonRoute = null;
  }

  resume(progress) {
    this.identity = {course: progress.course, section: progress.section, lesson: progress.lesson};
    const event = progress.events.findLast(e => e.kind.startsWith("playback_") &&
      e.lesson === progress.lesson && e.section === progress.section && e.course === progress.course);
    const phases = {playback_started: "playing", playback_resumed: "playing",
      playback_ended: "ended", playback_paused: "paused"};
    this.phase = event ? phases[event.kind] : null;
    if (progress.positionSeconds !== null) {
      this.previous = {position: progress.positionSeconds, duration: progress.durationSeconds,
        playing: progress.playback === "playing", time: Date.parse(progress.sampledAt)};
    }
  }

  sample(state, time) {
    const {course, section, lesson} = state;
    if (state.outsideCourse) {
      this.reset();
      return {identity: this.identity, changes: [], playback: "no-player",
        positionSeconds: null, durationSeconds: null};
    }
    if (state.url && URL.canParse(state.url)) {
      const url = new URL(state.url);
      const route = url.origin + url.pathname;
      if (lesson) this.lessonRoute = route;
      else if (!section && this.lessonRoute && this.lessonRoute !== route) this.reset();
    }
    const before = this.identity;
    const courseChanged = !!course && course !== before.course;
    const sectionChanged = !!section && (courseChanged || section !== before.section);
    const keyChanged = state.lessonKey && this.lessonKey && state.lessonKey !== this.lessonKey;
    const newLesson = !!lesson && (courseChanged || (sectionChanged && !!before.section) ||
      lesson !== before.lesson || keyChanged);
    const identity = {
      course: course || before.course,
      section: section || (courseChanged || newLesson ? null : before.section),
      lesson: lesson || (courseChanged || sectionChanged ? null : before.lesson)
    };
    this.identity = identity;
    const changes = [];
    if (courseChanged) changes.push("course_changed");
    if (sectionChanged) changes.push("section_changed");
    if (newLesson) changes.push("lesson_selected");
    if (newLesson || courseChanged || sectionChanged && !lesson) {
      // A course player can change the sidebar before it replaces the old video.
      this.oldPlayer = this.oldPlayer || this.previous;
      this.previous = null;
      this.phase = null;
      this.lessonKey = null;
    }
    if (lesson && state.lessonKey) this.lessonKey = state.lessonKey;

    const media = {
      position: seconds(state.positionSeconds), duration: seconds(state.durationSeconds),
      mediaKey: state.mediaKey, playing: state.playing, time
    };
    let playback = "waiting";
    let matchedPlayer = false;
    if (!state.hasPlayer) {
      this.previous = null;
      this.oldPlayer = null;
      playback = "no-player";
    } else if (lesson) {
      const old = this.oldPlayer;
      const reset = old?.position != null && media.position !== null && media.position + 0.2 < old.position;
      if (old && (differentMedia(old, media) || reset)) this.oldPlayer = null;
      const expected = seconds(state.expectedDurationSeconds);
      const durationMatches = expected === null || media.duration === null ||
        Math.abs(expected - media.duration) <= 2;
      if (!this.oldPlayer && durationMatches) {
        matchedPlayer = true;
        if (state.ended === true) {
          if (this.phase !== "ended") changes.push("playback_ended");
          this.phase = playback = "ended";
        } else if (state.playing === false) {
          if (this.phase === "playing") {
            changes.push("playback_paused");
            this.phase = "paused";
          }
          playback = "paused";
        } else if (state.playing === true) {
          const prev = this.previous;
          const advance = prev?.position != null && media.position !== null ? media.position - prev.position : 0;
          const moving = prev?.playing && !differentMedia(prev, media) && advance > 0.015 &&
            advance <= Math.max(4, ((time - prev.time) / 1000) * 5 + 1);
          if (moving) {
            if (this.phase !== "playing") {
              changes.push(this.phase === "paused" ? "playback_resumed" : "playback_started");
            }
            this.phase = playback = "playing";
          }
        }
        this.previous = media;
      }
    }
    const observed = lesson ? identity : {course: course || null, section: section || null, lesson: null};
    return {identity: observed, changes, playback, positionSeconds: matchedPlayer ? media.position : null,
      durationSeconds: matchedPlayer ? media.duration : null};
  }
}

async function acquireLock(directory) {
  const id = createHash("sha256").update(process.platform === "win32" ?
    path.resolve(directory).toLowerCase() : path.resolve(directory)).digest("hex").slice(0, 32);
  const name = "ai-tab-recorder-progress-" + id;
  const address = process.platform === "win32" ? "\\\\.\\pipe\\" + name :
    process.platform === "linux" ? "\0" + name : path.join(os.tmpdir(), name + ".sock");
  const server = net.createServer(socket => socket.destroy());
  try {
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(address, resolve);
    });
  } catch (err) {
    if (err.code === "EADDRINUSE") return null;
    throw err;
  }
  return server;
}

async function runMonitor({readState, directory, intervalMs = 2000, resumeSessionId}) {
  await fs.mkdir(directory, {recursive: true});
  const lock = await acquireLock(directory);
  if (!lock) return;
  const timeline = new Timeline();
  const latest = resumeSessionId ? await readProgress(directory) : null;
  const restore = latest?.sessionId === resumeSessionId && latest?.active &&
    Date.now() - Date.parse(latest.checkedAt) < 60000;
  const sessionId = restore ? latest.sessionId : randomUUID();
  const eventFile = "course-events-" + sessionId + ".jsonl";
  const destination = path.join(directory, snapshotName);
  const temporary = destination + "." + sessionId + ".tmp";
  const progress = {version: 1, sessionId, eventFile, active: true, available: false,
    observedBy: "sampling", intervalMs, sampledAt: null, checkedAt: null, sequence: 0,
    ...timeline.identity, playback: "waiting", positionSeconds: null, durationSeconds: null, events: []};
  if (restore) {
    for (const field of ["sequence", "sampledAt", "course", "section", "lesson", "playback",
      "positionSeconds", "durationSeconds", "events"]) progress[field] = latest[field];
    timeline.resume(progress);
  }
  async function publish() {
    await fs.writeFile(temporary, JSON.stringify(progress) + "\n");
    await fs.rename(temporary, destination);
  }
  try {
    for (;;) {
      const began = Date.now();
      let state;
      try {
        state = await readState();
      } catch (err) {
        progress.available = false;
        if (["ENOENT", "ECONNREFUSED"].includes(err.code)) progress.active = false;
      }
      const now = Date.now();
      progress.checkedAt = new Date(now).toISOString();
      if (state) {
        const {identity, changes, playback, positionSeconds, durationSeconds} = timeline.sample(state, now);
        Object.assign(progress, identity, {playback, positionSeconds, durationSeconds,
          available: true, sampledAt: progress.checkedAt});
        const events = changes.map(kind => ({sequence: ++progress.sequence, observedAt: progress.sampledAt,
          kind, ...identity, positionSeconds: kind.startsWith("playback_") ? positionSeconds : null}));
        if (events.length) {
          await fs.appendFile(path.join(directory, eventFile), events.map(e => JSON.stringify(e) + "\n").join(""));
          progress.events = [...progress.events, ...events].slice(-25);
        }
      }
      await publish();
      if (!progress.active) break;
      await delay(Math.max(0, intervalMs - (Date.now() - began)));
    }
  } finally {
    lock.close();
    await fs.rm(temporary, {force: true});
  }
}

async function readProgress(directory) {
  try {
    const data = JSON.parse(await fs.readFile(path.join(directory, snapshotName), "utf8"));
    return {...data, stale: !data.active || !data.available ||
      Date.now() - Date.parse(data.sampledAt) > Math.max(12000, data.intervalMs * 4)};
  } catch (err) {
    if (err.code === "ENOENT") return null;
    throw err;
  }
}

async function eventsSince(directory, afterSequence = 0, sessionId) {
  const progress = await readProgress(directory);
  if (!progress?.sequence) return [];
  const cursor = sessionId && sessionId !== progress.sessionId ? 0 : afterSequence;
  if (cursor >= progress.sequence) return [];
  if (cursor >= progress.events[0].sequence - 1) {
    return progress.events.filter(e => e.sequence > cursor);
  }
  // Snapshot publication follows the append. Ignore subsequent or unfinished rows.
  const log = await fs.readFile(path.join(directory, path.basename(progress.eventFile)), "utf8");
  return log.slice(0, log.lastIndexOf("\n")).split("\n").filter(Boolean).map(line => JSON.parse(line))
    .filter(e => e.sequence > cursor && e.sequence <= progress.sequence);
}

module.exports = {runMonitor, readProgress, eventsSince};
