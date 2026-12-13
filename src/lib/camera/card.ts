/** The Camera card: the one line the sidebar says about a camera flight's
 * pictures, and the button that opens the Camera panel.
 *
 * Only a flight whose flights.toml entry says `camera = "v31"` has one.
 * Kept apart from the decoder on purpose: the sidebar is rendered at build
 * time and on every page, and this is all of the camera it needs. The
 * decoder itself (camera/v31.ts) is fetched only by a page that is showing
 * a camera flight.
 */
import type { CameraView } from "./view";

export interface CameraCard {
  value: string;
  sub: string;
  /** The sub line for a phone, where a card is half the width. */
  subShort?: string;
  /** good: the camera is doing what it should. warn: something to look
   * at. off: nothing heard, or nothing known yet. */
  tone: "good" | "warn" | "off";
}

/** The camera's own colour: the teal the Signal chart already uses for
 * "heard", which no metric's ramp has taken. */
export const CAMERA_COLOR = "#5eead4";

const CAMERA_ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor"' +
  ' stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M4 8.5h3l1.6-2.5h6.8L17 8.5h3a1 1 0 0 1 1 1V18a1 1 0 0 1-1 1H4' +
  'a1 1 0 0 1-1-1V9.5a1 1 0 0 1 1-1z"/><circle cx="12" cy="13.5" r="3.4"/></svg>';

/** Before the first answer from wspr.live: the page knows the flight has a
 * camera and nothing else. */
export const CAMERA_PENDING: CameraCard = {
  value: "Listening…", sub: "for picture messages", subShort: "for pictures", tone: "off",
};

const esc = (s: string) => s.replace(/[&<>"']/g, (c) =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

/** What the card says for a decoded view. `ended` is a closed flight. */
export function cameraCard(
  view: CameraView | null, opts: { ended: boolean; error?: boolean },
): CameraCard {
  if (!view) {
    return opts.error
      ? { value: "No answer", sub: "can’t reach wspr.live", tone: "off" }
      : CAMERA_PENDING;
  }
  const done = view.pictures.filter((p) => p.state === "complete").length;
  const cur = view.current;
  if (cur) {
    const pct = Math.min(99, Math.floor((100 * cur.arrived) / cur.needed));
    const short = cur.projected !== null && cur.projected < cur.needed;
    return {
      value: `Picture ${cur.index} · ${pct}%`,
      sub: `${cur.arrived} of ~${cur.needed} messages${done ? ` · ${done} whole` : ""}`,
      subShort: `${cur.arrived} of ~${cur.needed}`,
      tone: short ? "warn" : "good",
    };
  }
  const newest = view.pictures.at(-1);
  if (done) {
    return {
      value: `${plural(done, "picture")}`,
      sub: opts.ended ? "came down whole"
        : newest?.state === "complete" ? `picture ${newest.index} is whole`
        : `picture ${newest!.index} fell short`,
      subShort: opts.ended ? "received" : "received so far",
      tone: "good",
    };
  }
  if (view.pictures.length) {
    return {
      value: "No picture yet",
      sub: `${plural(view.pictures.length, "picture")} fell short`,
      subShort: "fell short", tone: "warn",
    };
  }
  if (view.lastHeardMs !== null) {
    return {
      value: opts.ended ? "No picture" : "Waiting for a photo",
      sub: "camera heard, nothing to send", subShort: "camera heard", tone: "good",
    };
  }
  return {
    value: opts.ended ? "Never heard" : "Not heard yet",
    sub: "no camera message so far", subShort: "no message", tone: "off",
  };
}

/** The card as the sidebar draws it: wide, like the tracker and status
 * cards, since it is about the payload and not a reading to color the map
 * by. */
export function cameraCardHtml(card: CameraCard, active: boolean): string {
  const color = card.tone === "warn" ? "#fbbf24" : card.tone === "off" ? "#94a3b8" : CAMERA_COLOR;
  return `<button type="button" class="fv-card fv-card-wide fv-card-camera"
    data-panel="camera" aria-pressed="${active}">
    <span class="fv-card-icon" style="color:${color}">${CAMERA_ICON}</span>
    <span class="fv-card-text">
      <span class="fv-card-label">Camera</span>
      <span class="fv-card-value">${esc(card.value)}</span>
      <span class="fv-card-sub">${card.subShort === undefined ? esc(card.sub)
        : `<span class="fv-card-lead">${esc(card.sub)}</span><span
          class="fv-card-short">${esc(card.subShort)}</span>`}</span>
    </span>
    <span class="fv-card-chevron" aria-hidden="true">&rsaquo;</span>
  </button>`;
}
