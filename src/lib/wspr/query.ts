/** Query wspr.live for raw WSPR spot rows, from the browser.
 *
 * A port of tool/picolog/wsprlive.py. wspr.live sends
 * `access-control-allow-origin: *`, so the page can call it directly with no
 * server in between.
 *
 * Endpoint and constraints from https://wspr.live/:
 *   - ClickHouse HTTP interface at https://db1.wspr.live/, GET with ?query=
 *     only (POST is not accepted)
 *   - database `wspr`, spot table `rx`
 *   - "every query you take should limit the data you request by time and band"
 *   - rate limit of 20 requests per minute
 *
 * wspr.live is a free community service run by one person. Every query here is
 * bounded in time, filtered by band, and kept as narrow as the job allows. The
 * page issues two queries per refresh, three for a tracker with a sensor,
 * and refreshes on a timer measured in minutes, which sits far inside that
 * budget.
 */

export const ENDPOINT = "https://db1.wspr.live/";

/** wspr.live band codes: first digits of the frequency. */
export const BAND_CODES: Record<string, number> = { "20m": 14 };

/** Refuse windows that would sweep months of data in one request. */
const MAX_WINDOW_MS = 31 * 24 * 60 * 60 * 1000;

/** The columns of wspr.rx this code reads. Narrower than the Python's full
 * column list: the browser only needs what feeds matching and display, and a
 * narrower select is a smaller response over a phone connection. */
export interface Spot {
  id: string;
  time: string; // "YYYY-MM-DD HH:MM:SS", naive UTC
  rx_sign: string;
  tx_sign: string;
  tx_loc: string;
  frequency: number;
  power: number;
}

const SPOT_COLUMNS = "id, time, rx_sign, tx_sign, tx_loc, frequency, power";

/** wspr.live stores naive UTC timestamps; format with the same convention. */
export function wsprTime(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function timeBounds(windowStart: Date, windowEnd: Date): string {
  if (windowEnd <= windowStart) {
    throw new Error(`empty window: ${wsprTime(windowStart)} .. ${wsprTime(windowEnd)}`);
  }
  if (windowEnd.getTime() - windowStart.getTime() > MAX_WINDOW_MS) {
    throw new Error(`window longer than 31 days: ${wsprTime(windowStart)} .. ${wsprTime(windowEnd)}`);
  }
  return `time >= '${wsprTime(windowStart)}' AND time < '${wsprTime(windowEnd)}'`;
}

/** Regular Type 1 spots by transmitter callsign, in the channel's start
 * minute. The same callsign can fly several channels at once (F1A and F1B
 * share KR4OGH), so the minute is what separates them; without it a second
 * flight's Regular messages would be offered to this flight's matcher.
 * tool/picolog/pipeline.py applies the same restriction when reading back
 * from the store. */
export function regularSpotsQuery(
  callsign: string, band: number, startMinute: number,
  windowStart: Date, windowEnd: Date,
): string {
  if (![0, 2, 4, 6, 8].includes(startMinute)) {
    throw new Error(`start minute must be even: ${startMinute}`);
  }
  return `SELECT ${SPOT_COLUMNS} FROM wspr.rx `
    + `WHERE ${timeBounds(windowStart, windowEnd)} `
    + `AND band = ${Math.trunc(band)} `
    + `AND tx_sign = '${callsign.trim().toUpperCase()}' `
    + `AND toMinute(time) % 10 = ${Math.trunc(startMinute)}`;
}

/** Telemetry candidate spots: 6-char callsigns carrying the given id13 in
 * characters 1 and 3, in the channel's telemetry minute. No frequency filter:
 * receiver calibration error is handled by the matcher, not by the SQL. */
export function telemetryCandidatesQuery(
  id13: string, band: number, telemetryMinute: number,
  windowStart: Date, windowEnd: Date,
): string {
  if (id13.length !== 2 || !"01Q".includes(id13[0]) || !(id13[1] >= "0" && id13[1] <= "9")) {
    throw new Error(`malformed id13: ${id13}`);
  }
  if (![0, 2, 4, 6, 8].includes(telemetryMinute)) {
    throw new Error(`telemetry minute must be even: ${telemetryMinute}`);
  }
  return `SELECT ${SPOT_COLUMNS} FROM wspr.rx `
    + `WHERE ${timeBounds(windowStart, windowEnd)} `
    + `AND band = ${Math.trunc(band)} `
    + `AND substring(tx_sign, 1, 1) = '${id13[0]}' `
    + `AND substring(tx_sign, 3, 1) = '${id13[1]}' `
    + `AND length(tx_sign) = 6 `
    + `AND toMinute(time) % 10 = ${Math.trunc(telemetryMinute)}`;
}

/** A request that has brought nothing for this long is given up. A silence
 * rather than a total, because a stale track over a poor phone connection
 * is a few MB that take most of a minute and are still arriving; what a
 * dead connection has in common is that nothing comes at all. It stays
 * well inside the page's two-minute refresh, so a hung request never costs
 * the refresh after it. */
const SILENCE_MS = 30_000;
/** And this long is the end of one that keeps trickling. */
const TOTAL_MS = 5 * 60_000;

/** The requests now out, for dropStalled. */
const out = new Set<{ heardMs: number; stop: () => void }>();

/** Give up the requests that have been silent too long by the wall clock,
 * and say whether there were any. The timers below do not run while a
 * phone sleeps, so on waking they still have their time to serve, on a
 * connection that is long gone. */
export function dropStalled(): boolean {
  const stalled = [...out].filter((r) => Date.now() - r.heardMs >= SILENCE_MS);
  for (const r of stalled) r.stop();
  return stalled.length > 0;
}

/** Run a query against wspr.live and return its rows. Rejects when the
 * answer stalls, so that a caller waiting its turn always gets one; it is
 * not asked again here, the page's timer does that. The signals are joined
 * by hand because AbortSignal.any and .timeout are newer than some of the
 * phones this page otherwise works on. */
export async function askWspr<T>(query: string, signal?: AbortSignal): Promise<T[]> {
  const url = `${ENDPOINT}?query=${encodeURIComponent(query + " FORMAT JSON")}`;
  const ctl = new AbortController();
  const stop = () => ctl.abort();
  if (signal?.aborted) stop();
  signal?.addEventListener("abort", stop);
  const request = { heardMs: Date.now(), stop };
  out.add(request);
  let silence = setTimeout(stop, SILENCE_MS);
  const total = setTimeout(stop, TOTAL_MS);
  const heard = () => {
    request.heardMs = Date.now();
    clearTimeout(silence);
    silence = setTimeout(stop, SILENCE_MS);
  };
  try {
    const resp = await fetch(url, { signal: ctl.signal });
    if (!resp.ok) throw new Error(`wspr.live responded ${resp.status}`);
    heard();
    // Read piece by piece, since resp.json() would not say that the body
    // is still coming.
    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    for (let r = await reader.read(); !r.done; r = await reader.read()) {
      heard();
      text += decoder.decode(r.value, { stream: true });
    }
    return (JSON.parse(text + decoder.decode()) as { data: T[] }).data;
  } finally {
    clearTimeout(silence);
    clearTimeout(total);
    out.delete(request);
    signal?.removeEventListener("abort", stop);
  }
}

/** Run a query for raw spots. */
export function fetchSpots(query: string, signal?: AbortSignal): Promise<Spot[]> {
  return askWspr<Spot>(query, signal);
}
