"use strict";
const {youtubeVideoId} = require("./course-state.cjs");

function courseAddress(input) {
  const url = URL.canParse(input) ? new URL(input) : null;
  if (!url || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("Enter an HTTP or HTTPS lesson URL without embedded credentials.");
  }
  return url;
}

// Query strings and fragments may contain signed links or authentication data.
function displayUrl(input) {
  const url = URL.canParse(input) ? new URL(input) : null;
  if (!url) return "";
  if (!["http:", "https:"].includes(url.protocol)) return url.href === "about:blank" ? url.href : url.protocol;
  const display = new URL(url.origin);
  display.pathname = url.pathname;
  return display.href;
}

// A frame's own locators do not tell us whether an outer iframe is hidden.
async function visibleFrames(page) {
  const frames = [];
  for (const frame of page.frames()) {
    let visible = true;
    for (let current = frame; current.parentFrame(); current = current.parentFrame()) {
      if (current.isDetached()) { visible = false; break; }
      const host = await current.frameElement();
      try {
        visible = await host.isVisible();
      } finally {
        await host.dispose();
      }
      if (!visible) break;
    }
    if (visible && !frame.isDetached()) frames.push(frame);
  }
  return frames;
}

async function uniqueControl(page, makeLocator, description) {
  let match;
  for (const frame of await visibleFrames(page)) {
    const locator = makeLocator(frame).filter({visible: true});
    const count = await locator.count();
    if (count > 1 || (count && match)) {
      throw new Error("More than one visible " + description + " matches. Use the lesson tab to choose one.");
    }
    if (count) match = locator;
  }
  if (!match) throw new Error("Could not find a visible " + description + ". Inspect the lesson tab to see its controls.");
  return match;
}

async function inspect(page) {
  const items = [];
  let truncated = false;
  const frames = await visibleFrames(page);
  for (const [index, frame] of frames.entries()) {
    const elements = frame.getByRole("heading").or(frame.getByRole("link"))
      .or(frame.getByRole("button")).filter({visible: true});
    const count = await elements.count();
    const limit = Math.min(count, 60 - items.length);
    for (let i = 0; i < limit; i++) {
      const [node] = await elements.nth(i).ariaSnapshotJSON({depth: 1, timeout: 2000});
      if (node) items.push({frame: index, role: node.role, label: (node.name || "").slice(0, 200)});
    }
    if (limit < count) { truncated = true; break; }
  }
  return {title: (await page.title()).slice(0, 240), url: displayUrl(page.url()).slice(0, 2000), items, truncated};
}

async function click(page, label) {
  const options = {name: label, exact: true};
  const control = await uniqueControl(page, frame => frame.getByRole("link", options)
    .or(frame.getByRole("button", options)), 'link or button named "' + label + '"');
  const handle = await control.elementHandle({timeout: 3000});
  // A normal click preserves the course's click handlers and navigation history.
  // Direct ordinary new-tab links to the tab the recorder is following.
  try {
    const original = await handle.evaluate(element => {
      const anchor = element.closest("a[href]");
      if (!anchor) return null;
      if (!["http:", "https:"].includes(anchor.protocol) || anchor.username || anchor.password) {
        throw new Error("This link is not an HTTP or HTTPS lesson address.");
      }
      if (anchor !== element) return null;
      const target = element.target || document.querySelector("base[target]")?.target;
      if (target?.toLowerCase() !== "_blank" || element.hasAttribute("download")) return null;
      const previous = element.getAttribute("target");
      element.target = "_top";
      return {previous};
    });
    try {
      await handle.click({timeout: 5000});
    } finally {
      if (original) {
        await handle.evaluate((element, {previous}) => {
          if (element.target !== "_top") return;
          if (previous === null) element.removeAttribute("target");
          else element.setAttribute("target", previous);
        }, original).catch(() => {}); // Successful navigation destroys the old document.
      }
    }
  } finally {
    await handle.dispose();
  }
  return {clicked: label, url: displayUrl(page.url())};
}

async function playback(page, command) {
  const youtubePlayer = youtubeVideoId(page.url()) ?
    page.locator("#movie_player video.html5-main-video").filter({visible:true}) : null;
  const media = youtubePlayer && await youtubePlayer.count() === 1 ? youtubePlayer :
    await uniqueControl(page, frame => frame.locator("audio,video"), "audio or video player");
  return media.evaluate(async (element, action) => {
    if (action === "play") {
      let timer;
      try {
        await Promise.race([
          element.play(),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              element.pause();
              reject(new Error("The player did not start. Check the lesson tab for a sign-in or playback prompt."));
            }, 8000);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    } else if (action === "pause") {
      element.pause();
    }
    const state = {playing: !element.paused, ended: element.ended, positionSeconds: element.currentTime,
      durationSeconds: Number.isFinite(element.duration) ? element.duration : null};
    if (action === "sample") {
      state.source = element.currentSrc.slice(0, 8192);
      state.mediaTitle = (navigator.mediaSession?.metadata?.title ||
        element.getAttribute("title") || element.getAttribute("aria-label") || "").slice(0, 240);
    }
    return state;
  }, command, {timeout: 3000});
}

async function actOnPage(page, command, args = []) {
  const expected = ["go", "click"].includes(command) ? 1 : 0;
  if (args.length !== expected || (expected && !args[0].trim())) {
    throw new Error(command === "go" ? "Use go with one full HTTP or HTTPS URL."
      : command === "click" ? "Use click with one exact link or button label." : command + " takes no arguments.");
  }
  switch (command) {
    case "go": {
      const url = courseAddress(args[0]);
      try {
        await page.goto(url.href, {waitUntil: "domcontentloaded", timeout: 30000});
      } catch (error) {
        const reason = error.message.match(/net::ERR_[A-Z_]+/)?.[0] || error.name;
        throw new Error("Could not open " + displayUrl(url.href) + " (" + reason + ").");
      }
      return {title: await page.evaluate(() => document.title.slice(0, 240)), url: displayUrl(page.url())};
    }
    case "inspect": return inspect(page);
    case "click": return click(page, args[0]);
    case "play":
    case "player":
    case "pause": return playback(page, command);
    default: throw new Error("Unknown lesson browser action: " + command);
  }
}

module.exports = {actOnPage, playback, courseAddress, displayUrl};
