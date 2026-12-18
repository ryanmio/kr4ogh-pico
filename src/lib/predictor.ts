/** The predictor: what a float prediction is started from, and the request
 * that makes one.
 *
 * Tawhiri is the Cambridge University Spaceflight engine that SondeHub
 * runs. Given a position, an altitude and a time it walks the GFS wind
 * field forward at that altitude and hands back a timed trajectory.
 *
 * Nothing here touches a browser: the request is made by the notifier
 * under notify/ (notify/forecast.ts), once per new report, and the page
 * draws what the notifier kept (lib/forecast.ts). The page uses this file
 * only to work out which report its line should start at.
 */

import { parseUtc } from "./format";
import type { TrackPoint } from "./types";

/** How far ahead of now the line runs. The model window is about eight
 * days from the newest GFS run, but a float prediction is honest for a few
 * days and decoration after that; three keeps the line something a reader
 * can believe. Measured from now, not from the report: a report that is
 * hours old still gets a line three days into the future. */
export const HORIZON_HOURS = 72;

/** Tawhiri's float profile insists on an ascent: the float altitude has to
 * be above the launch altitude, and an ascent rate is required. Once the
 * balloon is level the profile starts this far under its own altitude and
 * climbs at this rate, which makes the ascent stage two seconds long and
 * puts the float at the altitude the tracker reported. */
const ASCENT_M = 10;
const ASCENT_RATE_MPS = 5;

/** What the altitude has to be doing, over the newest half hour of fixes,
 * to count as climbing or coming down. A pico climbs at about half a metre
 * a second; at float it drifts by a few hundredths, and the tracker's
 * 20 m altitude steps over one ten-minute interval are a few hundredths
 * too, so two fixes an interval apart are enough to tell the two apart. */
const TREND_WINDOW_MS = 30 * 60_000;
const TREND_MIN_SPAN_MS = 5 * 60_000;

/** With a single fix in the window (the first report after a silent night,
 * say) the fix before it still describes the trend, as long as it is not
 * too old to say anything about now. A climb lasts a few hours, so a gap
 * longer than this means the balloon has been up for a while. */
const TREND_MAX_GAP_MS = 3 * 60 * 60_000;
const CLIMB_MPS = 0.2;
const DESCENT_MPS = 0.3;

/** The climb the predictor is given: the measured rate within sane bounds,
 * or the typical pico rate when the flight is too young to have one. */
const DEFAULT_CLIMB_MPS = 0.5;
const MAX_CLIMB_MPS = 3;

/** Within this much of the expected float the balloon is treated as there:
 * the last few hundred metres of a climb are slow and make no difference
 * to where the wind takes it. */
const FLOAT_MARGIN_M = 300;

/** What the line is predicted from: a full fix, and what the balloon is
 * doing at it. */
export interface ForecastOrigin {
  utc: string;
  lat: number;
  lon: number;
  altitude_m: number;
  /** Metres per second the balloon is still climbing at, or null once it
   * has levelled off. */
  climb_mps: number | null;
  /** The altitude the line floats at: the flight's expected float while
   * climbing, the reported altitude once level. */
  float_m: number;
}

export interface ForecastPoint {
  /** Same naive UTC form as a TrackPoint, for the same formatters. */
  utc: string;
  lat: number;
  lon: number;
  altitude_m: number;
}

/** Metres per second the altitude is changing over the newest half hour
 * of fixes, or null when nothing recent enough says. */
export function climbRate(track: TrackPoint[]): number | null {
  const last = track.at(-1);
  if (!last) return null;
  const at = (p: TrackPoint) => parseUtc(p.utc).getTime();
  const end = at(last);
  const recent = track.filter((p) => end - at(p) <= TREND_WINDOW_MS);
  let first = recent[0]!;
  if (recent.length < 2) {
    const prev = track.at(-2);
    if (!prev || end - at(prev) > TREND_MAX_GAP_MS) return null;
    first = prev;
  }
  const span = end - at(first);
  if (span < TREND_MIN_SPAN_MS) return null;
  return (last.altitude_m - first.altitude_m) / (span / 1000);
}

/** The origin for a flight, or null with nothing honest to predict from.
 *
 * Always the newest full fix, never a newer ghost: a ghost's position is
 * only a four-character grid square, a degree by two, while a fix places
 * the balloon to a few kilometres, and a wind trajectory run from the
 * wrong corner of a square ends up hundreds of kilometres off a few days
 * out. A ghost also carries no altitude of its own, so the fix's position,
 * altitude and time belong together.
 *
 * Three cases, read off the altitude trend and the flight's expected
 * float (`float_m` in flights.toml):
 *
 * - Coming down faster than a float ever drifts: the flight is ending,
 *   and there is no float to predict. Null.
 * - Well below the expected float and climbing, or a flight of one fix,
 *   which is a balloon just off the ground: the climb is modelled.
 *   Floating at the reported altitude instead would be the wrong flight
 *   entirely: a balloon at 3 km is in a different wind from the one it
 *   will float in, and a line drawn there wanders over the continent
 *   while the real one crosses an ocean.
 * - Climbing with no expected float to climb to: nothing honest can be
 *   drawn, and nothing is. Null.
 *
 * Otherwise the balloon is level, and the line floats at the altitude of
 * the newest fix. This is also where a balloon that has settled below
 * its expected float lands, and where one that has been silent too long
 * for a trend lands: the expected float only ever shapes the climb, never
 * the float itself, so a balloon slowly losing gas is forecast at
 * whatever height it reports. */
export function forecastOrigin(
  track: TrackPoint[], expectedFloatM: number | null,
): ForecastOrigin | null {
  const fix = track.at(-1);
  if (!fix) return null;
  const rate = climbRate(track);
  if (rate !== null && rate <= -DESCENT_MPS) return null;
  const belowFloat = expectedFloatM !== null
    && fix.altitude_m < expectedFloatM - FLOAT_MARGIN_M;
  const climbing = rate !== null ? rate >= CLIMB_MPS : track.length === 1;
  const at = { utc: fix.utc, lat: fix.lat, lon: fix.lon, altitude_m: fix.altitude_m };
  if (belowFloat && climbing) {
    return {
      ...at,
      climb_mps: Math.min(MAX_CLIMB_MPS, Math.max(CLIMB_MPS, rate ?? DEFAULT_CLIMB_MPS)),
      float_m: expectedFloatM!,
    };
  }
  if (climbing && expectedFloatM === null) return null;
  return { ...at, climb_mps: null, float_m: fix.altitude_m };
}

/** Tawhiri's longitude runs 0 to 360. */
function lon360(lon: number): number {
  return ((lon % 360) + 360) % 360;
}

function lon180(lon: number): number {
  return ((lon + 540) % 360) - 180;
}

/** ISO without milliseconds, which is the form the predictor echoes. */
function isoSeconds(d: Date): string {
  return `${d.toISOString().slice(0, 19)}Z`;
}

/** The predictor's timestamp as the site's naive UTC form. */
export function naiveUtc(iso: string): string {
  return iso.slice(0, 19).replace("T", " ");
}

interface TawhiriStage {
  stage: string;
  trajectory: {
    datetime: string; latitude: number; longitude: number; altitude: number;
  }[];
}

/** The start is before the predictor's wind data. */
export class TooOldError extends Error {}

/** The predictor turned the caller away (401 or 403): not an outage, and
 * not something asking again will change. */
export class RefusedError extends Error {}

/** One request to a Tawhiri at `endpoint`, from one start time. Throws a
 * TooOldError when the start is before the predictor's wind data -- it
 * answers a PredictionException naming the negative hour it was asked for,
 * "hour=-3.35" -- a RefusedError when the caller is not allowed, and any
 * other Error when it failed some other way or is unreachable. */
export async function predict(
  endpoint: string, from: ForecastOrigin, start: Date, stop: Date,
  init: RequestInit = {},
): Promise<ForecastPoint[]> {
  // Climbing: the real climb, from the fix to the expected float. Level:
  // the token two-second ascent that puts the float at the reported
  // altitude (a fix at ground level cannot start below zero).
  const climbing = from.climb_mps !== null;
  const launchAlt = climbing
    ? Math.round(from.altitude_m)
    : Math.max(0, Math.round(from.altitude_m) - ASCENT_M);
  const floatAlt = climbing ? Math.round(from.float_m) : launchAlt + ASCENT_M;
  const q = new URLSearchParams({
    profile: "float_profile",
    launch_latitude: from.lat.toFixed(4),
    launch_longitude: lon360(from.lon).toFixed(4),
    launch_altitude: launchAlt.toString(),
    launch_datetime: isoSeconds(start),
    ascent_rate: (climbing ? from.climb_mps! : ASCENT_RATE_MPS).toFixed(2),
    float_altitude: floatAlt.toString(),
    stop_datetime: isoSeconds(stop),
  });
  const r = await fetch(`${endpoint}${endpoint.includes("?") ? "&" : "?"}${q}`, init);
  const text = await r.text();
  let body: any = null;
  try { body = JSON.parse(text); } catch { /* not JSON: a refusal in plain words */ }
  if (!r.ok) {
    const desc: string = body?.error?.description
      ?? `HTTP ${r.status}: ${text.replace(/\s+/g, " ").trim().slice(0, 160)}`;
    if (r.status === 401 || r.status === 403) throw new RefusedError(desc);
    if (body?.error?.type === "PredictionException" && /hour=-\d/.test(desc)) {
      throw new TooOldError(desc);
    }
    throw new Error(desc);
  }
  const stages: TawhiriStage[] = Array.isArray(body?.prediction) ? body.prediction : [];
  return stages.flatMap((s) => s.trajectory ?? []).map((p) => ({
    utc: naiveUtc(p.datetime),
    lat: p.latitude,
    lon: lon180(p.longitude),
    altitude_m: p.altitude,
  }));
}

/** What the notifier keeps per flight and serves at /forecast/<flight_id>
 * (notify/forecast.ts), and what the page reads (lib/forecast.ts). */
export interface ServedForecast {
  /** The newest prediction that succeeded, or null before the first. */
  forecast: {
    from: ForecastOrigin;
    /** When the prediction starts: the report itself. */
    startUtc: string;
    /** The trajectory from the start, about every twenty minutes. */
    points: ForecastPoint[];
  } | null;
  /** The report, by its utc, that the predictor refused as older than its
   * wind data, when that is the newest report it was asked about. */
  too_old: string | null;
}
