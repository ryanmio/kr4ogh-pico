/** Where the wind takes it next: a float prediction drawn ahead of the
 * balloon.
 *
 * The predictor is Tawhiri, the Cambridge University Spaceflight engine
 * that SondeHub runs. Given a position, an altitude and a time it walks
 * the GFS wind field forward at that altitude and hands back a timed
 * trajectory. That is the same wind an animated wind map draws, turned
 * into the one thing a reader wants from it: where the balloon goes.
 *
 * The service is keyless and answers with `access-control-allow-origin:
 * *`, so it holds to the same rule as the telemetry and the weather: the
 * visitor's browser asks, nothing of ours is in the loop, and if SondeHub
 * is down the line simply is not there.
 *
 * Live flights only. A closed flight's balloon is nowhere, so there is
 * nothing to predict -- unlike the weather layers, which are today's
 * weather whatever the flight's status.
 *
 * And only from a report the predictor can still start at. It holds the
 * newest GFS run alone and starts no earlier than three hours before it,
 * which reaches back eight to fourteen hours depending on how old the run
 * is, so late in a night's silence the last report is older than any wind
 * it has. Running the line from that position at the present time instead
 * would leave out every hour of drift since, hundreds of kilometres of it,
 * in a line that looks as sure as a good one.
 *
 * The prediction made while the report was still in reach is as good as it
 * ever was, though: same origin, same start, three days long. So each
 * answer is kept in the visitor's browser, and when the predictor can no
 * longer start at the report the kept line is drawn instead, with the wake
 * mark a sleeping balloon is found by (lib/wake.ts). Only a browser that
 * never saw the report in reach has no line until the balloon is heard
 * again, and there the button says so.
 */

import { parseUtc } from "./format";
import type { TrackPoint } from "./types";
import type { Wake } from "./wake";

// ---------- the reader's choice ----------

export type ForecastMode = "on" | "off";

const STORAGE_KEY = "pico-forecast";

export function isForecastMode(v: unknown): v is ForecastMode {
  return v === "on" || v === "off";
}

/** The query parameter that pins the line for one link: `?f=n` to hide it,
 * `?f=y` to show it. The long forms are accepted too. */
export const URL_PARAM = "f";

const FROM_URL: Record<string, ForecastMode> = {
  y: "on", yes: "on", on: "on", forecast: "on",
  n: "off", no: "off", off: "off", none: "off",
};

const TO_URL: Record<ForecastMode, string> = { on: "y", off: "n" };

/** Pure and forgiving, like weatherFromSearch: a typo in a shared link
 * still shows the flight. */
export function forecastFromSearch(search: string): ForecastMode | null {
  let raw: string | null;
  try {
    raw = new URLSearchParams(search).get(URL_PARAM);
  } catch {
    return null;
  }
  if (raw === null) return null;
  return FROM_URL[raw.trim().toLowerCase()] ?? null;
}

/** The link wins, then the browser's memory, then on: the line is one dim
 * dotted stroke, and where the balloon is heading is the question every
 * reader of a live flight has. */
export function resolveForecastMode(
  search: string, fallback: ForecastMode = "on",
): ForecastMode {
  return forecastFromSearch(search) ?? loadForecastMode(fallback);
}

export function urlWithForecast(href: string, mode: ForecastMode): string {
  const url = new URL(href);
  url.searchParams.set(URL_PARAM, TO_URL[mode]);
  return url.toString();
}

export function loadForecastMode(fallback: ForecastMode = "on"): ForecastMode {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return isForecastMode(v) ? v : fallback;
  } catch {
    return fallback;
  }
}

export function saveForecastMode(mode: ForecastMode): void {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    /* the line still toggles; the choice just is not remembered */
  }
}

// ---------- the prediction ----------

const TAWHIRI = "https://api.v2.sondehub.org/tawhiri";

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

// Short enough that a phone's credits fit one line; the line's own tooltip
// names the predictor (Tawhiri) and the winds (GFS).
export const FORECAST_ATTRIBUTION =
  'Predicted path &copy; <a href="https://sondehub.org/">SondeHub</a>';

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

export interface Forecast {
  from: ForecastOrigin;
  /** When the prediction starts: the report itself (or now, should the
   * report's clock run ahead of the visitor's). */
  startUtc: string;
  /** The trajectory from the start, about every twenty minutes. */
  points: ForecastPoint[];
  /** Where the line says a sleeping balloon wakes (lib/wake.ts). Set by the
   * page on the copy it hands the map, never on the cached answer. */
  wake?: Wake | null;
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
function naiveUtc(iso: string): string {
  return iso.slice(0, 19).replace("T", " ");
}

interface TawhiriStage {
  stage: string;
  trajectory: {
    datetime: string; latitude: number; longitude: number; altitude: number;
  }[];
}

/** What fetchForecast answers when the report is older than the oldest
 * wind the predictor holds: nothing to draw until the balloon is heard
 * again, which the button tells the reader. */
export const QUIET = "quiet";
export type ForecastResult = Forecast | typeof QUIET | null;

class TooOldError extends Error {}

/** One request, from one start time. Throws a TooOldError when the start
 * is before the predictor's wind data -- it answers a PredictionException
 * naming the negative hour it was asked for, "hour=-3.35" -- and any other
 * Error when it failed some other way or is unreachable. */
async function predict(
  from: ForecastOrigin, start: Date, stop: Date,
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
  const r = await fetch(`${TAWHIRI}?${q}`);
  const body = await r.json().catch(() => null);
  if (!r.ok) {
    const desc: string = body?.error?.description ?? `HTTP ${r.status}`;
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

// ---------- the kept line ----------

const KEPT_KEY = "pico-forecast-lines";

type Kept = Record<string, { startUtc: string; points: ForecastPoint[] }>;

function readKept(): Kept {
  try {
    const v: unknown = JSON.parse(localStorage.getItem(KEPT_KEY) ?? "{}");
    return v && typeof v === "object" && !Array.isArray(v) ? v as Kept : {};
  } catch {
    return {};
  }
}

/** Whether a line still reaches past now: one that has run out says
 * nothing about where the balloon is or goes. */
function reaches(points: ForecastPoint[] | undefined, now: number): boolean {
  const last = Array.isArray(points) ? points.at(-1) : undefined;
  return !!last && parseUtc(last.utc).getTime() > now;
}

/** Keep a fresh answer for its origin, and drop every line that has run
 * out, which is also what clears a finished flight's. */
function keep(key: string, f: Forecast, now: number): void {
  try {
    const kept = readKept();
    for (const k of Object.keys(kept)) {
      if (!reaches(kept[k]?.points, now)) delete kept[k];
    }
    kept[key] = { startUtc: f.startUtc, points: f.points };
    localStorage.setItem(KEPT_KEY, JSON.stringify(kept));
  } catch {
    /* no storage: the line still draws while the predictor can start it */
  }
}

/** The line kept for exactly this origin, if it still reaches past now. */
function keptFor(key: string, from: ForecastOrigin, now: number): Forecast | null {
  const k = readKept()[key];
  if (!k || typeof k.startUtc !== "string" || !reaches(k.points, now)) return null;
  return { from, startUtc: k.startUtc, points: k.points };
}

/** How long one answer is kept. The map is rebuilt every two minutes and
 * must not ask SondeHub each time; half an hour also paces how often a
 * fresh GFS run gets picked up while the balloon is silent. */
const CACHE_MS = 30 * 60 * 1000;

let cached: { key: string; at: number; promise: Promise<ForecastResult> } | null = null;

/** The prediction from an origin, fetched once per origin per half hour.
 *
 * Always started at the report itself: running the wind forward from where
 * the balloon was last heard, when it was heard, is the best guess of where
 * it is now as well as where it is going. When the report is older than
 * the predictor's wind data, or the predictor fails, the line this browser
 * kept for the same origin is the answer; QUIET when the report is too old
 * and nothing was kept (see the top of this file).
 *
 * Null when the predictor cannot answer at all, cached like a success so
 * a dead service is not retried on every rebuild. QUIET is cached the same
 * way; a new report is a new origin and asks again. The same object comes
 * back for the same origin until the cache turns over, so a caller can
 * compare by identity to learn whether there is anything new to draw. */
export function fetchForecast(
  from: ForecastOrigin, now: number = Date.now(),
): Promise<ForecastResult> {
  const key = [
    from.utc, from.lat, from.lon, from.altitude_m, from.climb_mps, from.float_m,
  ].join("|");
  if (cached && cached.key === key && now - cached.at < CACHE_MS) return cached.promise;
  const stop = new Date(now + HORIZON_HOURS * 3_600_000);
  const promise = (async (): Promise<ForecastResult> => {
    const start = new Date(Math.min(parseUtc(from.utc).getTime(), now));
    try {
      const points = await predict(from, start, stop);
      if (!points.length) return keptFor(key, from, now);
      const f: Forecast = { from, startUtc: naiveUtc(start.toISOString()), points };
      keep(key, f, now);
      return f;
    } catch (e) {
      return keptFor(key, from, now) ?? (e instanceof TooOldError ? QUIET : null);
    }
  })();
  cached = { key, at: now, promise };
  return promise;
}

/** The points a day apart along the line, for the marks that give it a
 * scale: the first point at or past each whole day from the start. */
export function dayMarks(f: Forecast): { point: ForecastPoint; days: number }[] {
  const t0 = parseUtc(f.startUtc).getTime();
  const out: { point: ForecastPoint; days: number }[] = [];
  let days = 1;
  for (const p of f.points) {
    if (parseUtc(p.utc).getTime() - t0 >= days * 86_400_000) {
      out.push({ point: p, days });
      days++;
    }
  }
  return out;
}
