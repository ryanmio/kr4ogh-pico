/** WSPR spots in a camera flight's spare slots, judged one by one: which
 * are camera messages, and what each one says.
 *
 * A camera message is Traquito extended telemetry with a two-field
 * definition, `Tag` 0..144 and `Data` 0..4,194,303, sent in slots 1, 2 and
 * 3 of the 10-minute cycle. Slot 1 is shared: two cycles in six it carries
 * Basic Telemetry as on any tracker, the other four a camera message.
 *
 * The rows come from wspr.live already grouped (camera/fetch.ts): one row
 * per (time, callsign, grid, power), with how many different receivers
 * reported it. Two or more is "confirmed", one is "tentative": a lone
 * receiver's decode can be a false one, and the solver treats it so.
 *
 * A port of decoder/decode3.py's build_messages and decoder/codec.py in
 * the camera repository; dev/camera-check.ts holds it to the same verdict
 * on every row of the simulated flights. The one rule not ported is "off
 * the lane": the query here leaves those spots out before grouping, which
 * is what decode3.py's own fetch does.
 */
import type { Channel } from "../wspr/channels";
import {
  DATA_VALUES, NOTHING, SLOTS, TAG_STATUS, TAG_VALUES, unpackStatus, type Heard,
} from "./v31";

/** One grouped row of camera-slot spots, as the query returns it. */
export interface CameraRow {
  /** "YYYY-MM-DD HH:MM:SS", naive UTC. */
  time: string;
  tx_sign: string;
  tx_loc: string;
  power: number;
  /** Different receivers that reported exactly this message. */
  receivers: number;
  /** The best signal-to-noise ratio among them, dB. */
  snr: number;
}

export type Verdict =
  | "confirmed" | "tentative" | "basic telemetry"
  | "left out: not a telemetry spot of this channel"
  | "left out: minute is not a camera slot"
  | "left out: header (not a camera message)"
  | "left out: HdrSlot does not match the minute"
  | "left out: reserved Tag"
  | "left out: copy of the message 2 minutes earlier";

/** A row with its verdict; the camera fields are set on the usable ones. */
export interface CameraMessage {
  row: CameraRow;
  /** Milliseconds UTC of the slot's start. */
  t: number;
  /** The Traquito slot of its minute, or null when that is no camera slot. */
  slot: number | null;
  verdict: Verdict;
  tag?: number;
  data?: number;
  /** 10-minute cycle number, counted from EPOCH_MS. */
  cycle?: number;
}

const POWERS = [0, 3, 7, 10, 13, 17, 20, 23, 27, 30, 33, 37, 40, 43, 47, 50, 53, 57, 60];
const LETTERS = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const B36 = "0123456789" + LETTERS;
const GRID = "ABCDEFGHIJKLMNOPQR";
/** Header fields every extended message starts with, least significant
 * first: HdrTelemetryType, HdrRESERVED, HdrType, HdrSlot. */
const HEADER = [2, 4, 16, 5] as const;

/** The origin cycles are counted from. Any fixed one would do; this is the
 * reference decoder's, so a cycle number here is the same number there. */
export const EPOCH_MS = Date.UTC(2026, 0, 1);

export interface Unpacked {
  tt: number;
  reserved: number;
  type: number;
  slot: number;
  tag: number;
  data: number;
  /** What is left of the number after every field: 0 for a message that
   * fits the definition. */
  overflow: number;
}

/** A spot's callsign, grid and power as one extended-telemetry message
 * with the camera's two fields, or null when the spot cannot be telemetry
 * at all (wrong callsign shape, grid or power). The callsign's 2nd, 4th,
 * 5th and 6th characters, the grid and the power together carry one
 * number; fields come off it least significant first. It stays far inside
 * a double's exact integers. */
export function unpack(call: string, grid: string, power: number): Unpacked | null {
  const c = call.toUpperCase();
  const g = grid.toUpperCase();
  if (c.length !== 6 || !B36.includes(c[1]!) || [...c.slice(3, 6)].some((x) => !LETTERS.includes(x))
      || g.length < 4 || !GRID.includes(g[0]!) || !GRID.includes(g[1]!)
      || !/^[0-9]{2}$/.test(g.slice(2, 4)) || !POWERS.includes(power)) {
    return null;
  }
  let v = B36.indexOf(c[1]!);
  for (const x of c.slice(3, 6)) v = v * 26 + LETTERS.indexOf(x);
  v = v * 18 + GRID.indexOf(g[0]!);
  v = v * 18 + GRID.indexOf(g[1]!);
  v = v * 10 + Number(g[2]);
  v = v * 10 + Number(g[3]);
  v = v * 19 + POWERS.indexOf(power);
  const take = (n: number) => {
    const x = v % n;
    v = Math.floor(v / n);
    return x;
  };
  const [tt, reserved, type, slot] = HEADER.map(take) as [number, number, number, number];
  const tag = take(TAG_VALUES);
  const data = take(DATA_VALUES);
  return { tt, reserved, type, slot, tag, data, overflow: v };
}

/** "YYYY-MM-DD HH:MM:SS" (naive UTC, as wspr.live stores it) to ms. */
export function rowTime(time: string): number {
  return Date.parse(time.replace(" ", "T") + "Z");
}

/** The 10-minute cycle a camera slot belongs to. */
export function cycleOf(t: number, slot: number, startMinute: number): number {
  const minutes = Math.floor((t - EPOCH_MS) / 60_000);
  return Math.floor((minutes - 2 * slot - startMinute) / 10);
}

/** When a cycle starts (its Regular message's slot), ms UTC. */
export function cycleTime(cycle: number, startMinute: number): number {
  return EPOCH_MS + (cycle * 10 + startMinute) * 60_000;
}

/** Judge every row, oldest first. `rows` must be in time order. */
export function buildMessages(rows: CameraRow[], ch: Channel): CameraMessage[] {
  const slotAt = new Map(SLOTS.map((s) => [(ch.startMinute + 2 * s) % 10, s]));
  const seen = new Map<string, number>();
  const out: CameraMessage[] = [];
  for (const row of rows) {
    const t = rowTime(row.time);
    const slot = slotAt.get(new Date(t).getUTCMinutes() % 10) ?? null;
    const call = row.tx_sign;
    const loc = row.tx_loc ?? "";
    const m: CameraMessage = { row, t, slot, verdict: "left out: not a telemetry spot of this channel" };
    const ours = call.length === 6 && call[0] === ch.id13[0] && call[2] === ch.id13[1];
    const d = ours ? unpack(call, loc, Number(row.power)) : null;
    const key = `${call}|${loc.slice(0, 4)}|${row.power}`;
    const prev = seen.get(key);
    seen.set(key, t);
    if (d === null) {
      // not ours
    } else if (slot === null) {
      m.verdict = "left out: minute is not a camera slot";
    } else if (d.tt === 1) {
      m.verdict = "basic telemetry";
    } else if (d.tt || d.reserved || d.type || d.overflow) {
      m.verdict = "left out: header (not a camera message)";
    } else if (d.slot !== slot) {
      m.verdict = "left out: HdrSlot does not match the minute";
    } else if (d.tag >= TAG_STATUS + 4) {
      m.verdict = "left out: reserved Tag";
    } else {
      // A decoder sometimes reports a message again in the next slot. The
      // helper never repeats one that fast, except "nothing to send".
      const st = unpackStatus(d.tag, d.data);
      const idle = st !== null && st.next_id === NOTHING;
      if (prev !== undefined && t - prev === 120_000 && !idle) {
        m.verdict = "left out: copy of the message 2 minutes earlier";
      } else {
        m.tag = d.tag;
        m.data = d.data;
        m.cycle = cycleOf(t, slot, ch.startMinute);
        m.verdict = Number(row.receivers) >= 2 ? "confirmed" : "tentative";
      }
    }
    out.push(m);
  }
  return out;
}

export function usable(msgs: CameraMessage[]): CameraMessage[] {
  return msgs.filter((m) => m.verdict === "confirmed" || m.verdict === "tentative");
}

/** The usable messages as the id rebuilder takes them. */
export function heardOf(msgs: CameraMessage[]): Heard[] {
  return usable(msgs).map((m) => ({
    cycle: m.cycle!, slot: m.slot!, tag: m.tag!, data: m.data!,
    receivers: Number(m.row.receivers),
  }));
}
