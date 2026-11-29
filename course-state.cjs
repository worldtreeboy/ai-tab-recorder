"use strict";

const lessonType = /,\s*(?:video|audio|ebook|pdf|url|quiz|exam|assignment|survey|scorm|certificate|live session)(?:\s*,|\s*$)/i;
const clean = value => (value || "").replace(/\s+/g, " ").trim();

function isWebsite(url) {
  return URL.canParse(url) && ["http:", "https:"].includes(new URL(url).protocol);
}

function youtubeVideoId(input) {
  if (!isWebsite(input)) return null;
  const url = new URL(input);
  if (!/(?:^|\.)(?:youtube\.com|youtube-nocookie\.com)$/.test(url.hostname)) return null;
  const id = url.pathname === "/watch" ? url.searchParams.get("v") :
    /^\/(?:embed|shorts|live)\/([^/]+)/.exec(url.pathname)?.[1];
  return id && /^[\w-]{1,80}$/.test(id) ? id : null;
}

function listedDuration(label) {
  const field = /\bDuration:\s*(.*)/i.exec(label);
  if (!field) return null;
  const clock = /^(\d+(?::\d{2}){1,2})(?=\s*(?:,|$))/.exec(field[1]);
  if (clock) return clock[1].split(":").reduce((total, part) => total * 60 + Number(part), 0);
  const units = /^(?:(\d+)\s*(?:hours?|hrs?|h)\b[\s,]*)?(?:(\d+)\s*(?:minutes?|mins?|m)\b[\s,]*)?(?:(?:and\s+)?(\d+)\s*(?:seconds?|secs?|s)\b)?/i.exec(field[1]);
  if (!units[0]) return null;
  return Number(units[1] || 0) * 3600 + Number(units[2] || 0) * 60 + Number(units[3] || 0);
}

function identifyCourse(view) {
  const unknown = {course: null, section: null, lesson: null};
  if (!isWebsite(view?.url)) return unknown;
  const title = clean(view.title).slice(0, 240);
  const mediaTitle = clean(view.mediaTitle).slice(0, 240);
  const items = (view.items || []).filter(item => !item.frame);
  let course = null, section = null;
  const matches = [];
  for (const [index, item] of items.entries()) {
    const label = clean(item.label);
    if (!label) continue;
    if (item.role === "heading") {
      const next = items[index + 1];
      // The course outline repeats each section heading as a disclosure button.
      if ((next?.role === "button" && clean(next.label) === label) || /^(?:section\s+)?\d+\s+\S/i.test(label)) {
        section = label;
      } else if (!course && !section && label !== title) {
        course = label;
      }
      continue;
    }
    if (item.role !== "button" && item.role !== "link") continue;
    const type = lessonType.exec(label);
    const lesson = type ? label.slice(0, type.index).trim() : label;
    if (lesson === section || !lesson) continue;
    if (lesson.toLowerCase() === title.toLowerCase() || (type && item.current)) {
      matches.push({lesson, section, current: !!item.current, duration: listedDuration(label)});
    }
  }
  const current = matches.filter(item => item.current);
  const candidates = current.length ? current : matches;
  const names = new Set(candidates.map(item => item.lesson));
  const sections = new Set(candidates.map(item => item.section));
  const durations = new Set(candidates.map(item => item.duration));
  return {
    course: matches.length && course ? course : new URL(view.url).hostname,
    section: sections.size === 1 ? candidates[0].section : null,
    lesson: names.size === 1 ? candidates[0].lesson :
      (/^(?:audio|video|media)(?: player)?$/i.test(mediaTitle) ? title : mediaTitle || title) || null,
    ...(names.size === 1 && durations.size === 1 && candidates[0].duration !== null
      ? {expectedDurationSeconds: candidates[0].duration} : {})
  };
}

async function inspectCourse(page, mediaTitle) {
  if (youtubeVideoId(page.url())) {
    const title = await page.evaluate(() => {
      const watchTitle = document.querySelector("ytd-watch-metadata h1, ytd-video-primary-info-renderer h1");
      return (watchTitle?.textContent?.trim() || document.title).slice(0, 300);
    });
    return {course: null, section: null, lesson: clean(title).replace(/^\(\d+\)\s*/, "").replace(/\s+[-–]\s+YouTube$/i, "") || mediaTitle || null};
  }
  const outline = page.getByRole("heading").or(page.getByRole("button")).or(page.getByRole("link"));
  const view = await outline.filter({visible: true}).evaluateAll(elements => {
    const items = elements.slice(0, 500).map(element => {
      const explicitRole = element.getAttribute("role");
      const role = explicitRole || (/^H[1-6]$/.test(element.tagName) ? "heading" :
        element.tagName === "A" ? "link" : "button");
      const ids = (element.getAttribute("aria-labelledby") || "").slice(0, 512).trim().split(/\s+/).filter(Boolean).slice(0, 8);
      const namedBy = ids.map(id => document.getElementById(id)?.textContent?.slice(0, 240)).filter(Boolean).join(" ");
      const label = (namedBy || element.getAttribute("aria-label") || element.innerText || "").slice(0, 400);
      const current = !!element.closest('[aria-current]:not([aria-current="false"]):not([aria-current=""]), [aria-selected="true"]');
      return {role, label, current};
    });
    return {title: document.title.slice(0, 240), url: location.origin, items};
  });
  return identifyCourse({...view, mediaTitle});
}

module.exports = {identifyCourse, inspectCourse, isWebsite, youtubeVideoId};
