/** Ask wspr.live for a camera flight's messages, from the browser.
 *
 * One query per refresh, grouped on the server: a camera message is heard
 * by a dozen stations and the page only needs to know that it was heard
 * and by how many, so it asks for one row per message with a count rather
 * than every spot. A day of a camera flight is a few hundred rows.
 *
 * Unlike the telemetry query (lib/wspr/query.ts) this one filters by
 * frequency. Position telemetry is paired with a Regular message by
 * fingerprint, which is what tells it from another balloon's; a camera
 * message has nothing to pair with, so the lane is what keeps a balloon
 * with the same two callsign characters, on another lane, out. The margin
 * either side is for receivers whose dial is a little off.
 *
 * wspr.live is a free community service run by one person. The query is
 * bounded in time and filtered by band, like every other this site makes.
 */
import { parseUtc } from "../format";
import { channel20m, slotMinute, type Channel } from "../wspr/channels";
import { BAND_CODES, ENDPOINT, wsprTime } from "../wspr/query";
import { rowTime, type CameraRow } from "./messages";
import { SLOTS } from "./v31";

/** A 20 m channel's lane is 40 Hz wide around its centre. */
const LANE_HALF_HZ = 20;
/** Spots this far outside the lane still count: receiver calibration. */
const LANE_MARGIN_HZ = 30;
/** wspr.live asks for bounded queries; a long flight is asked in pieces. */
const CHUNK_MS = 30 * 24 * 60 * 60 * 1000;
/** Without a launch time there is nothing to bound the first ask by. */
const NO_LAUNCH_LOOKBACK_MS = 31 * 24 * 60 * 60 * 1000;
/** Re-asked before the newest row held. Stations report at their own pace,
 * so a message's receiver count keeps rising for a while after it is
 * first seen, and one receiver or two is the difference between a
 * tentative message and a confirmed one. */
const OVERLAP_MS = 2 * 60 * 60 * 1000;

/** What the camera fetch needs to know about a flight. */
export interface CameraFlight {
  band: string;
  channel: number;
  launch_utc?: string | null;
  end_utc?: string | null;
}

/** Every message heard in the channel's camera slots, one row each. */
export function cameraQuery(ch: Channel, band: number, from: Date, to: Date): string {
  if (to <= from) throw new Error(`empty window: ${wsprTime(from)} .. ${wsprTime(to)}`);
  if (to.getTime() - from.getTime() > 31 * 24 * 60 * 60 * 1000) {
    throw new Error(`window longer than 31 days: ${wsprTime(from)} .. ${wsprTime(to)}`);
  }
  const minutes = SLOTS.map((s) => slotMinute(ch, s)).join(", ");
  const lo = ch.frequencyHz - LANE_HALF_HZ - LANE_MARGIN_HZ;
  const hi = ch.frequencyHz + LANE_HALF_HZ + LANE_MARGIN_HZ;
  return "SELECT time, tx_sign, tx_loc, power, "
    + "toUInt32(uniqExact(rx_sign)) AS receivers, max(snr) AS snr FROM wspr.rx "
    + `WHERE time >= '${wsprTime(from)}' AND time < '${wsprTime(to)}' `
    + `AND band = ${Math.trunc(band)} `
    + `AND substring(tx_sign, 1, 1) = '${ch.id13[0]}' `
    + `AND substring(tx_sign, 3, 1) = '${ch.id13[1]}' `
    + "AND length(tx_sign) = 6 "
    + `AND toMinute(time) % 10 IN (${minutes}) `
    + `AND frequency BETWEEN ${lo} AND ${hi} `
    + "GROUP BY time, tx_sign, tx_loc, power "
    + "ORDER BY time, tx_sign, tx_loc, power";
}

async function fetchRows(query: string, signal?: AbortSignal): Promise<CameraRow[]> {
  const url = `${ENDPOINT}?query=${encodeURIComponent(query + " FORMAT JSON")}`;
  const resp = await fetch(url, { signal });
  if (!resp.ok) throw new Error(`wspr.live responded ${resp.status}`);
  const body = (await resp.json()) as { data: Record<string, unknown>[] };
  return body.data.map((r) => ({
    time: String(r.time), tx_sign: String(r.tx_sign), tx_loc: String(r.tx_loc ?? ""),
    power: Number(r.power), receivers: Number(r.receivers), snr: Number(r.snr),
  }));
}

const rowKey = (r: CameraRow) => `${r.time}|${r.tx_sign}|${r.tx_loc}|${r.power}`;

/** Merge newly fetched rows into the ones held; the newer count wins,
 * since it is the same message with more reports in. Oldest first, and in
 * one fixed order within a slot, which the id rebuilder's tie-break (the
 * copy heard by most receivers wins, the first on a tie) depends on. */
export function mergeRows(base: CameraRow[], incoming: CameraRow[]): CameraRow[] {
  const byKey = new Map<string, CameraRow>();
  for (const r of base) byKey.set(rowKey(r), r);
  for (const r of incoming) byKey.set(rowKey(r), r);
  return [...byKey.values()].sort((a, b) =>
    a.time.localeCompare(b.time) || a.tx_sign.localeCompare(b.tx_sign)
    || a.tx_loc.localeCompare(b.tx_loc) || a.power - b.power);
}

export interface CameraRowsResult {
  rows: CameraRow[];
  /** Rows that are new or whose count changed. */
  changed: number;
  /** Null when wspr.live answered; the failure otherwise. */
  error: Error | null;
}

/** Bring the rows held up to date: everything since shortly before the
 * newest one, or since launch when there are none. Never before the launch
 * nor after the end, for the same reason as the track's refresh
 * (lib/livetrack.ts): on a reused channel, what lies outside is another
 * flight. A failure leaves the rows as they were. */
export async function refreshRows(
  flight: CameraFlight, held: CameraRow[], opts: { signal?: AbortSignal; now?: Date } = {},
): Promise<CameraRowsResult> {
  const now = (opts.now ?? new Date()).getTime();
  const band = BAND_CODES[flight.band];
  if (band === undefined) {
    return { rows: held, changed: 0, error: new Error(`unsupported band: ${flight.band}`) };
  }
  const ch = channel20m(flight.channel);
  const launchMs = flight.launch_utc ? parseUtc(flight.launch_utc).getTime() : null;
  const newest = held.at(-1);
  let fromMs = newest ? rowTime(newest.time) - OVERLAP_MS
    : launchMs ?? now - NO_LAUNCH_LOOKBACK_MS;
  if (launchMs !== null) fromMs = Math.max(fromMs, launchMs);
  let toMs = now + 60_000;
  if (flight.end_utc) toMs = Math.min(toMs, parseUtc(flight.end_utc).getTime());
  if (toMs <= fromMs) return { rows: held, changed: 0, error: null };
  try {
    let fresh: CameraRow[] = [];
    for (let at = fromMs; at < toMs; at += CHUNK_MS) {
      fresh = fresh.concat(await fetchRows(
        cameraQuery(ch, band, new Date(at), new Date(Math.min(at + CHUNK_MS, toMs))),
        opts.signal));
    }
    const before = new Map(held.map((r) => [rowKey(r), r.receivers]));
    const changed = fresh.filter((r) => before.get(rowKey(r)) !== r.receivers).length;
    return { rows: changed ? mergeRows(held, fresh) : held, changed, error: null };
  } catch (err) {
    return { rows: held, changed: 0, error: err instanceof Error ? err : new Error(String(err)) };
  }
}
