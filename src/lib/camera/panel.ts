/** The Camera panel: is the camera working, how much of the picture has
 * come down, and the pictures that are whole.
 *
 * Left, the frame: the picked picture, or, while it is still coming, how
 * far along it is. There is no partial picture in this format (see
 * camera/v31.ts), so the frame never shows half of one; it shows a number
 * until the file is whole and then the picture.
 *
 * Right, a sentence that answers "is it working", the numbers behind it,
 * and the grid: one square per message id of the picked picture, 372 of
 * them, lit by what became of each. The grid is the honest picture of the
 * downlink. Any 192 or so lit squares make a picture, whichever they are,
 * so its fill is the progress and its dark stretches are the nights and
 * the fades.
 *
 * HTML strings, like lib/render.ts, re-rendered whole on every refresh.
 */
import { fmtDuration } from "../format";
import * as u from "../units";
import type { Units } from "../units";
import { N } from "./v31";
import type { CameraPicture, CameraView } from "./view";

export interface CameraPanelOpts {
  now: number;
  /** A closed flight: nothing more is coming. */
  ended: boolean;
  units: Units;
  /** When the tracker itself was last heard, ms UTC: a camera that is
   * silent while the tracker reports is the thing to notice. */
  trackerHeardMs: number | null;
  /** The picture the reader picked, by key; null follows the newest. */
  pick: string | null;
  /** An address the browser can show a complete picture from. */
  urlFor: (p: CameraPicture) => string | null;
  /** The name a saved picture gets. */
  fileFor: (p: CameraPicture) => string;
  /** The "More details" button, as the other panels draw it. */
  moreButton: string;
  detailsOpen: boolean;
  /** wspr.live could not be reached on the last try. */
  error: boolean;
  /** Set when the rows are a simulation (the dev server's ?camera=demo):
   * whose pictures they are. */
  demoCredit: string | null;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

/** "12-06 14:22 UTC", the form the sidebar uses for a day and time. */
function utc(ms: number): string {
  return `${new Date(ms).toISOString().slice(5, 16).replace("T", " ")} UTC`;
}

function mini(label: string, value: string, cls = ""): string {
  return `<div class="fv-mini${cls ? ` ${cls}` : ""}"><span>${label}</span><b>${value}</b></div>`;
}

/** The picture the panel is about: the picked one, else the one still
 * coming, else the newest. */
export function pickedPicture(view: CameraView | null, pick: string | null): CameraPicture | null {
  if (!view) return null;
  return view.pictures.find((p) => p.key === pick) ?? view.current ?? view.pictures.at(-1) ?? null;
}

export function cameraPanelTitle(view: CameraView | null, pick: string | null): string {
  const p = pickedPicture(view, pick);
  return p && view!.pictures.length > 1
    ? `Camera · picture ${p.index} of ${view!.pictures.length}`
    : p ? `Camera · picture ${p.index}` : "Camera";
}

/** What the panel's info button says: how a picture gets here. */
export function cameraPanelInfo(): string[] {
  return [
    `The camera takes a 96 × 96 pixel grey picture and sends it in the
    tracker's spare WSPR slots, 22 bits at a time. A picture is 372
    messages, and any 192 or so of them rebuild it, whichever ones were
    lost on the way. That takes days, not minutes.`,
    `There is no partial picture: it appears when enough messages are in
    and the file passes its check. Each square in the grid is one message.
    Bright: heard by two or more stations. Dim: by one only, which counts
    once the others agree with it. Dark: sent and not heard. Empty: not
    sent yet.`,
    `Everything here is decoded in your browser from wspr.live, with the
    same rules as the flight's own ground decoder.`,
  ];
}

/** One sentence on whether the camera is working, and how sure. */
export function cameraVerdict(
  view: CameraView | null, opts: Pick<CameraPanelOpts, "now" | "ended" | "trackerHeardMs" | "error">,
): { tone: "good" | "warn" | "off"; text: string } {
  if (!view) {
    return {
      tone: "off",
      text: opts.error ? "Can’t reach wspr.live to ask about the camera."
        : "Asking wspr.live for the camera’s messages…",
    };
  }
  const done = view.pictures.filter((p) => p.state === "complete").length;
  const all = view.pictures.length;
  if (view.lastHeardMs === null) {
    return {
      tone: "off",
      text: opts.ended ? "No camera message was heard on this flight."
        : "No camera message heard yet. The camera sends in three slots of each "
          + "10-minute cycle, once the tracker has sun and a GPS fix.",
    };
  }
  if (opts.ended) {
    return {
      tone: done ? "good" : "off",
      text: all
        ? `${done} of ${all} picture${all === 1 ? "" : "s"} came down whole.`
        : "The camera was heard, but it never had a picture to send.",
    };
  }
  // The tracker is being heard and the camera is not: every cycle carries
  // two or three camera messages, so an hour without one is not luck.
  const t = opts.trackerHeardMs;
  if (t !== null && opts.now - t < 40 * 60_000 && t - view.lastHeardMs > 60 * 60_000) {
    return {
      tone: "warn",
      text: `The tracker was heard ${fmtDuration(opts.now - t)} ago, but no camera message for `
        + `${fmtDuration(opts.now - view.lastHeardMs)}.`,
    };
  }
  const cur = view.current;
  // Longer than a night with nothing: say so, and not "coming down". Not
  // a fault by itself (over an ocean nobody hears the tracker either), so
  // it is grey and not amber.
  const quiet = opts.now - view.lastHeardMs;
  if (quiet > 20 * 60 * 60_000) {
    return {
      tone: "off",
      text: `No camera message for ${fmtDuration(quiet)}.`
        + (cur ? ` Picture ${cur.index} stands at ${cur.arrived} of about ${cur.needed} messages.` : ""),
    };
  }
  if (cur) {
    const lead = `Picture ${cur.index} is coming down: ${cur.arrived} of about ${cur.needed} messages.`;
    if (cur.position === null && cur.unplaced) {
      // The first hours of a picture: heard, and not numbered yet.
      return {
        tone: "good",
        text: `${lead} They get their place on the grid with the first status message, `
          + "which the camera sends once in every 47.",
      };
    }
    if (cur.projected !== null && cur.projected < cur.needed) {
      return {
        tone: "warn",
        text: `${lead} At the rate heard so far it will end about `
          + `${Math.ceil(cur.needed - cur.projected)} short.`,
      };
    }
    return {
      tone: "good",
      text: cur.etaMs !== null
        ? `${lead} At the last day’s pace it is whole in about ${fmtDuration(cur.etaMs - opts.now)}.`
        : lead,
    };
  }
  const newest = view.pictures.at(-1);
  if (!newest) {
    return { tone: "good", text: "The camera is awake and has no picture to send yet." };
  }
  if (newest.state === "complete") {
    return {
      tone: "good",
      text: view.idle
        ? `Picture ${newest.index} is whole. The camera is waiting to take the next one.`
        : `Picture ${newest.index} is whole.`,
    };
  }
  return {
    tone: "warn",
    text: newest.state === "failed"
      ? `Picture ${newest.index} cannot be rebuilt: its messages contradict each other.`
      : `Picture ${newest.index} ended ${Math.max(1, newest.needed - newest.arrived)} messages short.`,
  };
}

// ---------- the frame ----------

const RING = 2 * Math.PI * 42;

function frame(p: CameraPicture | null, opts: CameraPanelOpts): string {
  if (!p) {
    return `<div class="cam-frame cam-frame-empty"><span class="cam-frame-word">No picture yet</span></div>`;
  }
  const url = p.state === "complete" ? opts.urlFor(p) : null;
  if (url) {
    return `<div class="cam-frame cam-frame-whole">
      <img src="${esc(url)}" width="96" height="96" alt="Picture ${p.index} from the balloon's camera">
      <a class="cam-save" href="${esc(url)}" download="${esc(opts.fileFor(p))}"
        title="Save the picture (JPEG, 96 × 96)" aria-label="Save the picture">
        <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true">
          <path d="M8 2.5v8M4.5 7.5 8 11l3.5-3.5M3 13.5h10" fill="none" stroke="currentColor"
            stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg></a>
    </div>`;
  }
  const frac = Math.min(1, p.arrived / p.needed);
  const pct = p.state === "complete" ? 100 : Math.min(99, Math.floor(100 * frac));
  const word = p.state === "coming" ? `${p.arrived} of ~${p.needed}`
    : p.state === "failed" ? "cannot be rebuilt" : `${p.arrived} of ~${p.needed} · fell short`;
  return `<div class="cam-frame cam-frame-${p.state}">
    <svg class="cam-ring" viewBox="0 0 100 100" aria-hidden="true">
      <circle cx="50" cy="50" r="42" class="cam-ring-track"/>
      <circle cx="50" cy="50" r="42" class="cam-ring-fill"
        stroke-dasharray="${(RING * frac).toFixed(1)} ${RING.toFixed(1)}"/>
    </svg>
    <span class="cam-frame-pct">${pct}%</span>
    <span class="cam-frame-word">${word}</span>
  </div>`;
}

function roll(view: CameraView, picked: CameraPicture | null, opts: CameraPanelOpts): string {
  if (view.pictures.length < 2) return "";
  const thumbs = view.pictures.map((p) => {
    const url = p.state === "complete" ? opts.urlFor(p) : null;
    const inner = url
      ? `<img src="${esc(url)}" width="96" height="96" alt="">`
      : `<span>${p.state === "coming"
        ? `${Math.min(99, Math.floor((100 * p.arrived) / p.needed))}%` : "–"}</span>`;
    const what = p.state === "complete" ? "whole" : p.state === "coming" ? "coming down"
      : p.state === "failed" ? "cannot be rebuilt" : "fell short";
    return `<button type="button" class="cam-thumb cam-thumb-${p.state}" data-cam-pick="${esc(p.key)}"
      aria-pressed="${p === picked}" title="Picture ${p.index}: ${what}, first heard ${utc(p.firstMs)}"
      >${inner}<i>${p.index}</i></button>`;
  });
  return `<div class="cam-roll" role="group" aria-label="Pictures">${thumbs.join("")}</div>`;
}

// ---------- the numbers ----------

function minis(view: CameraView, p: CameraPicture | null, opts: CameraPanelOpts): string {
  if (!p) {
    return [
      mini("Camera messages", `${view.counts.usable}`),
      mini("Last heard", view.lastHeardMs === null ? "–" : utc(view.lastHeardMs)),
      mini("Picture", view.lastHeardMs === null ? "–" : "none to send yet", "fv-wide-only"),
    ].join("");
  }
  const rate = p.hearRate === null ? "–" : `${Math.round(100 * p.hearRate)}%`;
  if (p.state === "complete") {
    return [
      mini("Taken at", p.altitudeM == null ? "not recorded" : u.altitude(p.altitudeM, opts.units).text),
      mini("First heard", utc(p.firstMs)),
      mini("Quality", `${p.quality} of 100`, "fv-wide-only"),
      mini("Messages", `${p.arrived} used`, "fv-wide-only"),
    ].join("");
  }
  if (p.state === "coming") {
    return [
      mini("Arrived", `${p.arrived} of ~${p.needed}`),
      mini("Sent so far", p.position === null ? "–" : `${p.position + 1} of ${N}`),
      mini("Heard", rate, "fv-wide-only"),
      mini("Whole in", p.etaMs === null ? "–" : `~${fmtDuration(p.etaMs - opts.now)}`, "fv-wide-only"),
    ].join("");
  }
  return [
    mini("Arrived", `${p.arrived} of ~${p.needed}`),
    mini("Short by", `${Math.max(1, p.needed - p.arrived)}`),
    mini("Heard", rate, "fv-wide-only"),
  ].join("");
}

function details(view: CameraView, p: CameraPicture | null): string {
  const h = view.helper;
  const capped = (n: number | null, cap: number, unit = "") =>
    n === null ? null : `${n}${n >= cap ? "+" : ""}${unit}`;
  const [s1, s2, s3] = view.counts.bySlot;
  const rows: [string, string | null][] = [
    ["Last camera message", view.lastHeardMs === null ? null : utc(view.lastHeardMs)],
    ["Heard", p && p.hearRate !== null ? `${Math.round(100 * p.hearRate)}% of those sent` : null],
    ["Picture data", p?.bytes !== undefined ? `${p.bytes} bytes` : null],
    ["Exposure", p?.exposureIndex !== undefined ? `step ${p.exposureIndex}`
      : h.exposureIndex !== null ? `step ${h.exposureIndex}` : null],
    ["Camera starts", capped(h.boots, 15)],
    ["Forced sleeps", capped(h.forcedSleeps, 15)],
    ["Awake time", h.awakeS === null ? null : `${h.awakeS} s`],
    ["White in frame", capped(h.whitePercent, 7, "%")],
    ["Status reports", p ? `${p.statusCount} heard` : null],
    ["By slot", `${s1} · ${s2} · ${s3}`],
    ["One station only", `${view.counts.tentative} of ${view.counts.usable}`],
    ["False decodes", p && p.falseCount ? `${p.falseCount} left out` : null],
    ["Not numbered yet", p && p.unplaced ? `${p.unplaced} messages` : null],
  ];
  return rows.filter(([, v]) => v !== null).map(([k, v]) => mini(k, v!)).join("");
}

// ---------- the meter and the grid ----------

function meter(p: CameraPicture): string {
  if (p.state === "complete") return "";
  const frac = Math.min(1, p.arrived / p.needed);
  const proj = p.projected === null ? null : Math.min(1, p.projected / p.needed);
  const note = p.state !== "coming" ? ""
    : p.projected === null ? ""
    : p.projected >= p.needed
      ? `heading for about ${Math.round(p.projected)}`
      : `heading for about ${Math.round(p.projected)}, ${Math.ceil(p.needed - p.projected)} short`;
  return `<div class="cam-meter${p.state === "coming" ? "" : " cam-meter-over"}">
    <div class="cam-meter-bar" role="img"
      aria-label="${p.arrived} of about ${p.needed} messages needed">
      ${proj !== null && proj > frac
        ? `<span class="cam-meter-proj" style="width:${(100 * proj).toFixed(1)}%"></span>` : ""}
      <span class="cam-meter-fill" style="width:${(100 * frac).toFixed(1)}%"></span>
    </div>
    <div class="cam-meter-text"><span>${p.arrived} of about ${p.needed} needed</span><span>${note}</span></div>
  </div>`;
}

const CELL_CLASS = { confirmed: "c", tentative: "t", false: "f", missed: "m", pending: "p" };

function grid(p: CameraPicture, opts: CameraPanelOpts): string {
  const fresh = opts.now - 30 * 60_000;
  const cells = p.cells.map((c, i) => {
    const what = c.state === "confirmed" ? `heard ${utc(c.t!)} by ${c.receivers} stations`
      : c.state === "tentative" ? `heard ${utc(c.t!)} by one station`
      : c.state === "false" ? "a false decode, left out"
      : c.state === "missed" ? "sent, not heard" : "not sent yet";
    const isNew = !opts.ended && c.t !== undefined && c.t > fresh;
    return `<i class="${CELL_CLASS[c.state]}${isNew ? " n" : ""}" title="Message ${i}: ${what}"></i>`;
  });
  const heard = p.cells.filter((c) => c.state === "confirmed" || c.state === "tentative").length;
  return `<div class="cam-grid" role="img"
    aria-label="The picture's ${N} messages: ${heard} heard">${cells.join("")}</div>
  <div class="cam-legend">
    <span><i class="c"></i>heard by 2+ stations</span>
    <span><i class="t"></i>by one</span>
    <span><i class="m"></i>sent, not heard</span>
    <span><i class="p"></i>not sent yet</span>
    ${p.cells.some((c) => c.state === "false") ? '<span><i class="f"></i>false decode</span>' : ""}
    ${p.unplaced && p.state !== "complete"
      ? `<span class="cam-legend-note">+ ${p.unplaced} heard, not numbered yet</span>` : ""}
  </div>`;
}

/** The whole panel body. */
export function cameraPanelHtml(view: CameraView | null, opts: CameraPanelOpts): string {
  const v = cameraVerdict(view, opts);
  const verdict = `<p class="cam-verdict cam-${v.tone}"><span class="cam-dot"></span>${esc(v.text)}</p>`;
  const demo = opts.demoCredit
    ? `<p class="cam-demo"><b>Demo</b> Simulated messages, not a flight. ${esc(opts.demoCredit)}.</p>`
    : "";
  if (!view) return `<div class="cam cam-bare">${verdict}</div>${demo}`;
  const p = pickedPicture(view, opts.pick);
  const stale = opts.error
    ? `<p class="cam-stale">Can’t reach wspr.live — showing what was heard before.</p>` : "";
  return `${demo}<div class="cam">
    <div class="cam-side">${frame(p, opts)}${roll(view, p, opts)}</div>
    <div class="cam-main">
      ${verdict}${stale}
      <div class="fv-minis">${minis(view, p, opts)}${opts.moreButton}</div>
      <div class="fv-minis fv-more-body" id="panel-more" ${opts.detailsOpen ? "" : "hidden"}>${
        details(view, p)}</div>
      ${p ? meter(p) + grid(p, opts) : ""}
    </div>
  </div>`;
}
