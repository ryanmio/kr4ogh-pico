/** Where the wind takes it next: a float prediction drawn ahead of the
 * balloon.
 *
 * The predictor is Tawhiri, the Cambridge University Spaceflight engine
 * that SondeHub runs (lib/predictor.ts). That is the same wind an animated
 * wind map draws, turned into the one thing a reader wants from it: where
 * the balloon goes.
 *
 * The page does not ask the predictor. SondeHub gives access to it by
 * arrangement, because every visitor's browser asking for itself is the
 * load that made them close it. The one thing on this site that does ask
 * is the operator's notifier (notify/), once per new report, and it keeps
 * the answer; the page reads the kept answer from the notifier's address,
 * `forecast` under [site] in flights.toml. A site without that setting has
 * no predicted path and no button for one.
 *
 * Live flights only. A closed flight's balloon is nowhere, so there is
 * nothing to predict -- unlike the weather layers, which are today's
 * weather whatever the flight's status.
 *
 * The line is drawn only when it starts at a report on this page's own
 * track: the newest, or one no more than half an hour before it, for the
 * few minutes the notifier takes to hear of a new report and for one it
 * could not get predicted. Then the part before the newest report is left
 * off, so the line still runs on from the balloon. A line from anything
 * else -- a fix this page set aside as spoofed, a report hours back -- is
 * not drawn: running it on from where the balloon is now would look as
 * sure as a good one.
 *
 * Overnight the newest report is hours old, and the line predicted from it
 * while it was fresh is as good as it ever was: same origin, same start,
 * three days long. The notifier keeps it, so every visitor gets it, with
 * the wake mark a sleeping balloon is found by (lib/wake.ts). Only when
 * the notifier first learned of the report too late for the predictor to
 * start at it is there no line until the balloon is heard again, and
 * there the button says so.
 */

import { parseUtc } from "./format";
import type {
  ForecastOrigin, ForecastPoint, ServedForecast,
} from "./predictor";
import type { TrackPoint } from "./types";
import type { Wake } from "./wake";

export {
  forecastOrigin, HORIZON_HOURS, type ForecastOrigin, type ForecastPoint,
} from "./predictor";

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

// Short enough that a phone's credits fit one line; the line's own tooltip
// names the predictor (Tawhiri) and the winds (GFS).
export const FORECAST_ATTRIBUTION =
  'Predicted path &copy; <a href="https://sondehub.org/">SondeHub</a>';

export interface Forecast {
  from: ForecastOrigin;
  /** When the prediction starts: the report it was made from. */
  startUtc: string;
  /** The trajectory from the start, about every twenty minutes. */
  points: ForecastPoint[];
  /** Where the line says a sleeping balloon wakes (lib/wake.ts). Set by the
   * page on the copy it hands the map, never on the cached answer. */
  wake?: Wake | null;
}

/** What fetchForecast answers when the report is older than the oldest
 * wind the predictor holds and no line was made from it in time: nothing
 * to draw until the balloon is heard again, which the button tells the
 * reader. */
export const QUIET = "quiet";
/** Null: no line the page can draw right now, for any other reason. */
export type ForecastResult = Forecast | typeof QUIET | null;

/** How far behind the page's newest report a kept line may start and
 * still be drawn. The notifier wakes every five minutes and the page every
 * two, so the page is ahead of it for a few minutes after each report; and
 * one report the predictor failed on should not take the line away when
 * the one ten minutes before it has a good one. */
export const LAG_MAX_MS = 30 * 60 * 1000;

/** Whether a line still reaches past now: one that has run out says
 * nothing about where the balloon is or goes. */
function reaches(points: ForecastPoint[], now: number): boolean {
  const last = points.at(-1);
  return !!last && parseUtc(last.utc).getTime() > now;
}

/** What the notifier's answer is worth on this page: the line to draw,
 * QUIET, or null (see the top of this file). `track` is the page's own,
 * and `origin` the report its line should start at. */
export function usable(
  served: ServedForecast | null, track: TrackPoint[], origin: ForecastOrigin,
  now: number,
): ForecastResult {
  const quiet = served?.too_old === origin.utc ? QUIET : null;
  const f = served?.forecast;
  if (!f || !f.from || typeof f.startUtc !== "string" || !Array.isArray(f.points)) return quiet;
  const lag = parseUtc(origin.utc).getTime() - parseUtc(f.from.utc).getTime();
  if (!(lag >= 0 && lag <= LAG_MAX_MS)) return quiet;
  const mine = track.some((p) =>
    p.utc === f.from.utc && p.lat === f.from.lat && p.lon === f.from.lon);
  if (!mine) return quiet;
  // Naive UTC in one fixed form compares as text.
  const points = lag === 0 ? f.points : f.points.filter((p) => p.utc >= origin.utc);
  if (!reaches(points, now)) return quiet;
  return { from: origin, startUtc: f.startUtc, points };
}

/** How long a settled answer is held: the line for exactly the page's
 * newest report, or QUIET for it. Neither changes until the next report,
 * which is a new origin and asks again. */
const SETTLED_MS = 30 * 60 * 1000;
/** How long any other answer is held: the notifier may be a few minutes
 * behind, or briefly out of reach. The map is rebuilt every two minutes,
 * so this asks again on each rebuild and no more often. */
const UNSETTLED_MS = 60 * 1000;

let cached: {
  key: string; at: number; settled: boolean; promise: Promise<ForecastResult>;
} | null = null;
/** The last line handed out, so the same line comes back as the same
 * object however many times it is fetched. */
let lastLine: { sig: string; line: Forecast } | null = null;
let lastServed: { who: string; served: ServedForecast } | null = null;
/** The request askAhead sent, until fetchForecast takes it. */
let ahead: {
  who: string; at: number; answer: Promise<ServedForecast | null>;
  got: ServedForecast | null;
} | null = null;

/** One read of the notifier's kept answer; null when out of reach. */
async function ask(base: string, flightId: string): Promise<ServedForecast | null> {
  try {
    const r = await fetch(
      `${base.replace(/\/+$/, "")}/forecast/${encodeURIComponent(flightId)}`);
    return r.ok ? await r.json() as ServedForecast : null;
  } catch {
    return null; // asked again on the next rebuild
  }
}

/** Send the page's first request before its track is up to date: the
 * address needs only the flight, so it need not wait for wspr.live. The
 * answer is not looked at here. fetchForecast takes it in place of a
 * request of its own, and judges it against the track as it is by then.
 * Returns when it was sent, or null having sent nothing: once the page
 * has asked, later refreshes wait their turn as they always did. */
export function askAhead(
  base: string, flightId: string, now: number = Date.now(),
): number | null {
  if (ahead || cached) return null;
  const mine = {
    who: `${base}|${flightId}`, at: now, answer: ask(base, flightId),
    got: null as ServedForecast | null,
  };
  void mine.answer.then((served) => { mine.got = served; });
  ahead = mine;
  return mine.at;
}

/** Whether an answer is the last word on `origin`; see SETTLED_MS. */
function settles(
  served: ServedForecast | null, result: ForecastResult, origin: ForecastOrigin,
): boolean {
  return result === QUIET || (result !== null && served!.forecast!.from.utc === origin.utc);
}

/** The predicted path for `origin`, read from the notifier at `base`.
 *
 * Null when the notifier has nothing this page can draw or cannot be
 * reached, QUIET when the report was too old to predict from. The same
 * object comes back while the line is the same one, so a caller can
 * compare by identity to learn whether there is anything new to draw. */
export function fetchForecast(
  base: string, flightId: string, track: TrackPoint[], origin: ForecastOrigin,
  now: number = Date.now(),
): Promise<ForecastResult> {
  const key = [base, flightId, origin.utc, origin.lat, origin.lon].join("|");
  if (cached && cached.key === key
    && now - cached.at < (cached.settled ? SETTLED_MS : UNSETTLED_MS)) {
    return cached.promise;
  }
  const who = `${base}|${flightId}`;
  const early = ahead?.who === who ? ahead : null;
  ahead = null;
  let sent = early?.answer;
  let at = now;
  // Asked a while ago, because wspr.live was slow or out: held to the same
  // terms as any other answer, so only a settled one still does.
  if (early && now - early.at >= UNSETTLED_MS) {
    if (now - early.at < SETTLED_MS
      && settles(early.got, usable(early.got, track, origin, now), origin)) at = early.at;
    else sent = undefined;
  }
  const entry = { key, at, settled: false, promise: null as unknown as Promise<ForecastResult> };
  entry.promise = (async (): Promise<ForecastResult> => {
    // The last answer stands in when the notifier cannot be reached: it is
    // judged against the track again below, like a fresh one.
    let served = lastServed?.who === who ? lastServed.served : null;
    const answer = await (sent ?? ask(base, flightId));
    if (answer) {
      served = answer;
      lastServed = { who, served };
    }
    const result = usable(served, track, origin, now);
    entry.settled = settles(served, result, origin);
    if (result === null || result === QUIET) return result;
    const sig = [key, served!.forecast!.from.utc, result.startUtc, result.points.length].join("|");
    if (lastLine?.sig === sig) return lastLine.line;
    lastLine = { sig, line: result };
    return result;
  })();
  cached = entry;
  return entry.promise;
}

// The lines an earlier version of the site kept in the browser, one per
// report. The notifier keeps them now.
try { localStorage.removeItem("pico-forecast-lines"); } catch { /* no storage */ }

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
