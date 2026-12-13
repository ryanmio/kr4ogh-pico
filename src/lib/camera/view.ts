/** What the Camera card and panel show, worked out from the grouped spots.
 *
 * Everything here is derived, on every refresh, from the rows wspr.live
 * returned: the messages judged (camera/messages.ts), their ids rebuilt
 * and each picture solved (camera/v31.ts). Nothing is remembered between
 * refreshes but the rows themselves, so a late report that turns a
 * tentative message into a confirmed one, or completes a picture, is just
 * the next refresh.
 *
 * The questions the panel has to answer after a launch, in order: is the
 * camera's helper alive at all; has it taken a picture; how much of the
 * picture has arrived and will the rest be enough; and, once one is whole,
 * what does it show.
 */
import type { Channel } from "../wspr/channels";
import {
  buildMessages, cycleTime, heardOf, usable, type CameraMessage, type CameraRow,
} from "./messages";
import {
  ALT_UNKNOWN, decodeRun, N, NEEDED, NOTHING, recover, wrapJpeg,
  type PictureResult, type Run, type Status,
} from "./v31";

/** One message id of a picture, as the grid draws it. */
export interface CameraCell {
  /** confirmed: heard by two receivers or more. tentative: by one. false:
   * heard, and found to contradict the others (a false decode). missed:
   * sent by now, never heard. pending: not sent yet. */
  state: "confirmed" | "tentative" | "false" | "missed" | "pending";
  /** When it was heard, ms UTC. */
  t?: number;
  receivers?: number;
}

export interface CameraPicture {
  /** Stable across refreshes: the cycle its first message was heard in. */
  key: string;
  /** 1 for the first picture heard on the flight, and so on. */
  index: number;
  /** The helper's own picture number, mod 4, when a status carried it. */
  number: number | null;
  /** complete: whole, and its file check passes. coming: still being
   * sent. missed: its sending is over and too little arrived. failed: the
   * messages contradict each other. */
  state: "complete" | "coming" | "missed" | "failed";
  firstMs: number;
  lastMs: number;
  /** Messages that count toward the picture. */
  heard: number;
  /** Messages heard for it: those that count, and those heard but not
   * numbered yet. A message carries only the last six bits of its number;
   * the rest comes from a status message (one in every 47) or a change of
   * picture, so the first hours of a flight are all of the second kind.
   * This is the count to show: `heard` alone says 0 for those hours. */
  arrived: number;
  /** How many it takes, about: NEEDED. */
  needed: number;
  /** The highest id known to have been sent, or null. */
  position: number | null;
  /** One per message id, 0 .. N-1. */
  cells: CameraCell[];
  /** Of the ids sent so far, the share heard; null before any is known. */
  hearRate: number | null;
  /** For a picture still coming: the count it is heading for if the rest
   * is heard at the same rate. */
  projected: number | null;
  /** For a picture still coming: when it should be whole at the pace of
   * the last day, ms UTC; null when there is no pace to go by. */
  etaMs: number | null;
  /** Status messages heard during it. */
  statusCount: number;
  /** Single-receiver messages found false and left out. */
  falseCount: number;
  /** Messages heard whose id could not be placed. */
  unplaced: number;
  /** The decoder's own sentence about it. */
  text: string;
  notes: string[];
  // Once complete:
  quality?: number;
  exposureIndex?: number;
  /** Where it was taken, metres, or null when the helper did not know. */
  altitudeM?: number | null;
  /** Bytes of picture data that came down. */
  bytes?: number;
  /** The picture as a JPEG file. */
  jpeg?: Uint8Array;
}

/** The helper's last word on its own health, from the status messages. */
export interface HelperVitals {
  /** Times the helper has started (stops counting at 15). */
  boots: number | null;
  exposureIndex: number | null;
  /** Percent of the last frame that was white (stops at 7). */
  whitePercent: number | null;
  /** Its awake time, seconds, wrapping at 1,024. */
  awakeS: number | null;
  /** Times its guard put it back to sleep (stops at 15). */
  forcedSleeps: number | null;
  /** When the newer of the two status kinds was heard, ms UTC. */
  atMs: number | null;
}

export interface CameraView {
  /** Every picture heard, oldest first. */
  pictures: CameraPicture[];
  /** The newest picture, when it is still coming. */
  current: CameraPicture | null;
  /** The last camera message of any kind, ms UTC; null when none. */
  lastHeardMs: number | null;
  /** The newest message says the helper has no picture to send. */
  idle: boolean;
  helper: HelperVitals;
  counts: {
    /** Camera messages in all, and of them heard by one receiver only. */
    usable: number;
    tentative: number;
    /** Basic Telemetry heard in the shared slot. */
    basicTelemetry: number;
    /** Spots in the camera's slots that were something else. */
    leftOut: number;
    /** Camera messages by slot: [slot 1, slot 2, slot 3]. */
    bySlot: [number, number, number];
  };
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** A run with no picture message in it is the helper saying it has
 * nothing to send: a sign of life, not a picture. */
function isPicture(run: Run): boolean {
  return run.msgs.length > 0 || run.ambiguous.length > 0 || run.unresolved > 0;
}

function picture(
  run: Run, res: PictureResult, index: number, over: boolean, ch: Channel, now: number,
): CameraPicture {
  const at = (m: { cycle: number; slot: number }) =>
    cycleTime(m.cycle, ch.startMinute) + 2 * m.slot * 60_000;
  const falses = new Set(res.false.map(([i, d]) => `${i},${d}`));
  const cells: CameraCell[] = Array.from({ length: N }, () => ({ state: "pending" }));
  const rank = { pending: 0, missed: 0, false: 1, tentative: 2, confirmed: 3 };
  let position: number | null = null;
  for (const m of run.msgs) {
    if (m.id < 0 || m.id >= N) continue;
    position = Math.max(position ?? -1, m.id);
    const state = falses.has(`${m.id},${m.data}`) ? "false"
      : m.receivers >= 2 ? "confirmed" : "tentative";
    // An id heard twice (the helper handed it over again after a restart)
    // keeps its better copy.
    if (rank[state] > rank[cells[m.id]!.state]) {
      cells[m.id] = { state, t: at(m), receivers: m.receivers };
    }
  }
  for (const s of run.status) {
    // A status names the id that follows it, so everything before has gone.
    position = Math.max(position ?? -1, s.next_id === NOTHING ? N - 1 : s.next_id - 1);
  }
  if (over) position = N - 1;
  for (let i = 0; i <= (position ?? -1); i++) {
    if (cells[i]!.state === "pending") cells[i] = { state: "missed" };
  }
  const heardCells = cells.filter((c) => c.state === "confirmed" || c.state === "tentative").length;
  const hearRate = position === null ? null : heardCells / (position + 1);
  const sendingOver = position === N - 1;
  const state = res.status === "complete" ? "complete"
    : res.status === "failed" ? "failed"
    : sendingOver ? "missed" : "coming";

  const arrived = res.status === "complete" ? res.heard : res.heard + run.unresolved;
  const firstMs = cycleTime(run.first_cycle, ch.startMinute);
  const lastMs = cycleTime(run.last_cycle, ch.startMinute);
  let projected: number | null = null;
  let etaMs: number | null = null;
  if (state === "coming" && position !== null && hearRate !== null) {
    projected = arrived + (N - 1 - position) * hearRate;
    // The pace of the last day, nights and all: the tracker only sends in
    // sunlight, so an hour's rate would promise the picture by midnight.
    const span = Math.min(DAY_MS, now - firstMs);
    const recent = run.msgs.filter((m) => at(m) > now - span).length;
    if (span >= 2 * 60 * 60 * 1000 && recent > 0) {
      etaMs = now + (Math.max(1, NEEDED - arrived) / recent) * span;
    }
  }
  const numbers = run.status.filter((s) => s.kind === "A").map((s) => s.picture_number!);
  const out: CameraPicture = {
    key: `${run.first_cycle}`, index, number: numbers.at(-1) ?? null, state,
    firstMs, lastMs, heard: res.heard, arrived, needed: NEEDED, position, cells, hearRate,
    projected, etaMs, statusCount: run.status.length, falseCount: res.false.length,
    unplaced: run.unresolved, text: res.text, notes: res.notes,
  };
  if (res.status === "complete") {
    out.quality = res.quality!;
    out.exposureIndex = res.exposure!;
    out.altitudeM = res.altitude === ALT_UNKNOWN ? null : res.altitude! * 100;
    out.bytes = res.data!.length;
    out.jpeg = wrapJpeg(res.quality!, res.data!);
  }
  return out;
}

function vitals(runs: Run[], ch: Channel): HelperVitals {
  const all = runs.flatMap((r) => r.status).sort((a, b) => a.cycle! - b.cycle!);
  const a = all.findLast((s: Status) => s.kind === "A");
  const b = all.findLast((s: Status) => s.kind === "B");
  const newest = all.at(-1);
  return {
    boots: a?.boots ?? null,
    exposureIndex: a?.exposure_index ?? null,
    whitePercent: a?.white_percent ?? null,
    awakeS: b ? b.awake_4s! * 4 : null,
    forcedSleeps: b?.forced_sleeps ?? null,
    atMs: newest ? cycleTime(newest.cycle!, ch.startMinute) : null,
  };
}

/** The whole view from the rows. `ended` says the flight is closed, so
 * nothing more will be sent; `now` is taken as given so this stays pure. */
export function cameraView(
  rows: CameraRow[], ch: Channel, opts: { now: number; ended: boolean },
): CameraView {
  const msgs = buildMessages(rows, ch);
  const good = usable(msgs);
  const runs = recover(heardOf(msgs));
  const pics = runs.filter(isPicture);
  const pictures = pics.map((run, i) =>
    picture(run, decodeRun(run), i + 1, opts.ended || i < pics.length - 1, ch, opts.now));
  const last = good.at(-1);
  const lastStatus = runs.flatMap((r) => r.status).sort((a, b) => a.cycle! - b.cycle!).at(-1);
  const newestIsStatus = last !== undefined && last.tag! >= 128;
  const bySlot: [number, number, number] = [0, 0, 0];
  for (const m of good) bySlot[m.slot! - 1]!++;
  const count = (f: (m: CameraMessage) => boolean) => msgs.filter(f).length;
  const newest = pictures.at(-1) ?? null;
  return {
    pictures,
    current: newest && newest.state === "coming" ? newest : null,
    lastHeardMs: last ? last.t : null,
    idle: newestIsStatus && lastStatus?.next_id === NOTHING,
    helper: vitals(runs, ch),
    counts: {
      usable: good.length,
      tentative: count((m) => m.verdict === "tentative"),
      basicTelemetry: count((m) => m.verdict === "basic telemetry"),
      leftOut: count((m) => m.verdict.startsWith("left out")),
      bySlot,
    },
  };
}
