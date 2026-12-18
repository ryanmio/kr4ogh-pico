/** The predicted path, made once per report and kept for the site.
 *
 * SondeHub gives access to its predictor by arrangement: every visitor's
 * browser asking for itself is the load that made them close it. So the
 * site's pages never ask. This does, from the notifier's five-minute tick,
 * and only when a flight's newest report has changed; the answer goes into
 * KV, and the Worker serves it at /forecast/<flight_id> for the pages to
 * draw (src/lib/forecast.ts). Nothing a visitor does causes a request to
 * the predictor.
 *
 * Off until PREDICTOR_URL is set, and then:
 *
 * - One request per report. A report the predictor failed on (an error, no
 *   answer) is tried again after half an hour while it is still the newest,
 *   three times in all.
 * - While the balloon is silent, the line from its last report is made
 *   again every six hours, which is how often a new GFS run comes out: one
 *   or two more requests in a night. It stops once the report is too old
 *   for the predictor to start at; the line already kept stays.
 * - Turned away (401 or 403), it asks nothing for six hours: that is the
 *   predictor's operator saying no, not an outage to retry through.
 * - A failure here never costs a notification: it is noted on the status
 *   page and the tick carries on.
 *
 * To know which report the line starts at, and what the balloon is doing
 * there, the same rules run here as on the page: spoofed fixes set aside
 * (src/lib/spoof.ts), then the altitude trend (src/lib/predictor.ts). They
 * need the fixes before the newest, so a short tail of each flight's track
 * is kept in the Worker's state.
 */
import { parseUtc } from "../src/lib/format";
import {
  forecastOrigin, HORIZON_HOURS, naiveUtc, predict, RefusedError, TooOldError,
  type ForecastOrigin, type ServedForecast,
} from "../src/lib/predictor";
import { splitSpoofed, withHandSpoofed } from "../src/lib/spoof";
import type { FlightMeta, TrackPoint } from "../src/lib/types";
import { mergeTrack } from "../src/lib/wspr/track";

/** What is remembered per flight between ticks. */
export interface ForecastState {
  /** The newest fixes as decoded, believed or not, oldest first. */
  tail: TrackPoint[];
  /** The report last sent to the predictor, how many times, and when.
   * `done` once it needs no retry; `line` once a line was kept for it,
   * with when that line was last made or tried again; `settled` once it
   * is too old for the predictor to make again. */
  asked: {
    key: string; tries: number; at: string; done: boolean;
    line?: string; settled?: boolean;
  } | null;
  /** Why the newest report has no line, for the status page. */
  error: string | null;
}

export interface PredictorEnv {
  STATE: KVNamespace;
  SITE_URL: string;
  PREDICTOR_URL?: string;
}

/** As many fixes as a tick ever needs before the newest: the trend looks
 * back three hours at most, and the tracker sends six an hour. */
const TAIL_FIXES = 40;
/** Believed fixes always kept, however old: a spoof lasting longer than
 * the tail would otherwise leave nothing true to measure it against, and
 * a flight with one fix reads as a balloon just off the ground. */
const TAIL_BELIEVED = 2;

const MAX_TRIES = 3;
const RETRY_MS = 30 * 60 * 1000;
const REFUSED_PAUSE_MS = 6 * 60 * 60 * 1000;
/** How often a silent balloon's line is made again. GFS runs every six
 * hours, and the predictor holds only the newest run. */
const REFRESH_MS = 6 * 60 * 60 * 1000;
const TIMEOUT_MS = 20_000;

export const forecastKey = (flightId: string) => `forecast:${flightId}`;

export function predictorUrl(env: PredictorEnv): string | null {
  const url = (env.PREDICTOR_URL ?? "").trim();
  return url === "" ? null : url;
}

function stamp(d: Date): string {
  return d.toISOString().slice(0, 19).replace("T", " ");
}

function originKey(o: ForecastOrigin): string {
  return [o.utc, o.lat, o.lon, o.altitude_m, o.climb_mps, o.float_m].join("|");
}

/** The tail with a window's fixes added, cut back to what the next tick
 * needs. */
export function nextTail(
  flight: FlightMeta, tail: TrackPoint[], decoded: TrackPoint[],
): TrackPoint[] {
  const raw = mergeTrack(tail, decoded);
  const { track } = splitSpoofed(withHandSpoofed(raw, flight));
  const keep = new Set([
    ...raw.slice(-TAIL_FIXES).map((p) => p.utc),
    ...track.slice(-TAIL_BELIEVED).map((p) => p.utc),
  ]);
  return raw.filter((p) => keep.has(p.utc));
}

/** The report the line starts at, as the page works it out. */
export function originOf(flight: FlightMeta, tail: TrackPoint[]): ForecastOrigin | null {
  const { track } = splitSpoofed(withHandSpoofed(tail, flight));
  return forecastOrigin(track, flight.float_m ?? null);
}

/** Bring one flight's kept line up to date with its newest report. Makes
 * at most one request to the predictor, and none when the report has been
 * asked about already and its line is less than six hours old. Returns when the predictor may next be asked at
 * all: `pausedUntil` unchanged, or six hours on if it turned us away. */
export async function advanceForecast(
  env: PredictorEnv, flight: FlightMeta, fs: ForecastState, pausedUntil: string | null,
  now: Date,
): Promise<string | null> {
  const endpoint = predictorUrl(env);
  if (!endpoint) return pausedUntil;
  if (pausedUntil && parseUtc(pausedUntil) > now) return pausedUntil;

  const origin = originOf(flight, fs.tail);
  // Coming down, or climbing with no float to climb to: nothing to ask.
  // The kept line stays; the page has the same origin rules and draws none.
  if (!origin) return null;
  const key = originKey(origin);
  const again = fs.asked?.key === key;
  const kvKey = forecastKey(flight.flight_id);
  const start = new Date(Math.min(parseUtc(origin.utc).getTime(), now.getTime()));
  const stop = new Date(now.getTime() + HORIZON_HOURS * 3_600_000);
  const ask = () => predict(endpoint, origin, start, stop, {
    // Says who is asking, so the predictor's operator can tell one site
    // from another, and reach its owner through the site.
    headers: { "user-agent": `pico-balloon-site forecast (+${env.SITE_URL})` },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });

  // The same report, with its line kept: made again on a newer wind run,
  // one try every six hours and no retries. Whatever goes wrong, the kept
  // line stays as it is.
  if (again && fs.asked!.line) {
    const a = fs.asked!;
    if (a.settled || now.getTime() - parseUtc(a.line!).getTime() < REFRESH_MS) return null;
    a.line = stamp(now);
    try {
      const points = await ask();
      if (!points.length) return null;
      const served: ServedForecast = {
        forecast: { from: origin, startUtc: naiveUtc(start.toISOString()), points },
        too_old: null,
      };
      await env.STATE.put(kvKey, JSON.stringify(served));
      return null;
    } catch (err) {
      if (err instanceof TooOldError) a.settled = true;
      if (err instanceof RefusedError) {
        return stamp(new Date(now.getTime() + REFUSED_PAUSE_MS));
      }
      return null;
    }
  }

  if (again && (fs.asked!.done || fs.asked!.tries >= MAX_TRIES
    || now.getTime() - parseUtc(fs.asked!.at).getTime() < RETRY_MS)) {
    return null;
  }
  fs.asked = { key, tries: again ? fs.asked!.tries + 1 : 1, at: stamp(now), done: false };

  try {
    const points = await ask();
    if (!points.length) throw new Error("the predictor answered with no trajectory");
    const served: ServedForecast = {
      forecast: { from: origin, startUtc: naiveUtc(start.toISOString()), points },
      too_old: null,
    };
    await env.STATE.put(kvKey, JSON.stringify(served));
    fs.asked.done = true;
    fs.asked.line = stamp(now);
    fs.error = null;
    return null;
  } catch (err) {
    const why = err instanceof Error ? err.message : String(err);
    fs.error = `${stamp(now)}: ${why}`;
    if (err instanceof TooOldError) {
      // Not something a retry changes: the report only gets older. The
      // line kept from an earlier report stays, for what the page makes
      // of it, and the page is told this report has none.
      const kept = (await env.STATE.get(kvKey, "json")) as ServedForecast | null;
      const served: ServedForecast = { forecast: kept?.forecast ?? null, too_old: origin.utc };
      await env.STATE.put(kvKey, JSON.stringify(served));
      fs.asked.done = true;
      return null;
    }
    if (err instanceof RefusedError) {
      fs.asked.done = true;
      return stamp(new Date(now.getTime() + REFUSED_PAUSE_MS));
    }
    return null;
  }
}

/** The answer for the site's pages. Open to any origin, like the data the
 * pages already read; held a minute at the edge and in the browser, which
 * is well inside how often it changes. */
export async function serveForecast(env: PredictorEnv, flightId: string): Promise<Response> {
  const kept = await env.STATE.get(forecastKey(flightId));
  return new Response(kept ?? JSON.stringify({ forecast: null, too_old: null }), {
    headers: {
      "content-type": "application/json",
      "access-control-allow-origin": "*",
      "cache-control": "public, max-age=60",
    },
  });
}
