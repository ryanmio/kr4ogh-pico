/** Check the predicted path's two halves against each other, with a fake
 * predictor: the notifier's side, which asks (notify/forecast.ts), and the
 * page's side, which decides what it may draw (lib/forecast.ts).
 *
 * 1. The notifier asks once per report: not again on the next tick but
 *    once every six hours while the balloon is silent, again for a failed
 *    report only after half an hour and three times at most,
 *    not at all for six hours once turned away, and never with the
 *    predictor unset.
 * 2. Its origin is the page's: fed a committed flight a tick at a time, it
 *    starts the line at the fix the page would, spoofed fixes set aside.
 * 3. The page draws a kept line only from a report on its own track, the
 *    newest or one no more than half an hour before it.
 * 4. The page's first request goes out before its track is current, and
 *    costs no request more: its answer is judged by the current track, and
 *    held to the same terms as one asked for then.
 *
 * Nothing here reaches the network. Run:  npm run forecast-check
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  advanceForecast, forecastKey, nextTail, originOf, type ForecastState, type PredictorEnv,
} from "../notify/forecast";
import { configuredFlights } from "../src/lib/config";
import { LAG_MAX_MS, QUIET, usable } from "../src/lib/forecast";
import { parseUtc } from "../src/lib/format";
import { forecastOrigin, type ServedForecast } from "../src/lib/predictor";
import { believe, withHandSpoofed } from "../src/lib/spoof";
import type { FlightMeta, TrackPoint } from "../src/lib/types";

let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

// ---------- a fake predictor and a fake KV ----------

type Mode = "ok" | "error" | "refused" | "too-old";
let mode: Mode = "ok";
const asked: URL[] = [];
/** What the notifier would serve a page, for part 4, and how often it was
 * read. */
let kept: () => Promise<Response> = async () => Response.json(null);
let reads = 0;
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = new URL(String(input));
  if (url.hostname === "notifier.test") {
    reads++;
    return kept();
  }
  asked.push(url);
  if (mode === "refused") {
    return new Response("Prediction / Tawhiri access is currently limited", { status: 403 });
  }
  if (mode === "error") return new Response("upstream fell over", { status: 502 });
  if (mode === "too-old") {
    return Response.json({ error: {
      type: "PredictionException", description: "Prediction did not complete: 'hour=-3.35'",
    } }, { status: 500 });
  }
  const t0 = Date.parse(url.searchParams.get("launch_datetime")!);
  const t1 = Date.parse(url.searchParams.get("stop_datetime")!);
  const lat = Number(url.searchParams.get("launch_latitude"));
  const lon = Number(url.searchParams.get("launch_longitude"));
  const alt = Number(url.searchParams.get("float_altitude"));
  const trajectory = [];
  for (let t = t0, i = 0; t <= t1; t += 20 * 60_000, i++) {
    trajectory.push({
      datetime: new Date(t).toISOString(), latitude: lat, longitude: (lon + i * 0.1) % 360,
      altitude: alt,
    });
  }
  return Response.json({ prediction: [{ stage: "float", trajectory }] });
}) as typeof fetch;

function fakeEnv(url: string | undefined): PredictorEnv & { store: Map<string, string> } {
  const store = new Map<string, string>();
  const STATE = {
    get: async (k: string, type?: string) =>
      store.has(k) ? (type === "json" ? JSON.parse(store.get(k)!) : store.get(k)!) : null,
    put: async (k: string, v: string) => void store.set(k, v),
    delete: async (k: string) => void store.delete(k),
  } as unknown as KVNamespace;
  return { STATE, SITE_URL: "https://example.test", PREDICTOR_URL: url, store };
}

function fix(utc: string, lat: number, lon: number, altitude_m = 12700): TrackPoint {
  return { utc, lat, lon, altitude_m, grid6: "HL80nm", rx_station_count: 5 } as TrackPoint;
}
const at = (utc: string) => parseUtc(utc);
const flight = {
  flight_id: "T1", callsign: "N0CALL", band: "20m", channel: 178, float_m: 12000,
  status: "live",
} as unknown as FlightMeta;

// ---------- 1 ----------

console.log("1. The notifier asks once per report\n");
{
  const env = fakeEnv("https://predictor.test/tawhiri");
  const fs: ForecastState = { tail: [], asked: null, error: null };
  const f1 = fix("2026-12-18 11:04:00", 20.81, -22.79);
  const f2 = fix("2026-12-18 11:14:00", 20.77, -22.79);
  const f3 = fix("2026-12-18 11:24:00", 20.73, -22.85);
  const f4 = fix("2026-12-18 11:34:00", 20.70, -22.90);
  let paused: string | null = null;
  const tick = async (now: string, fixes: TrackPoint[] = []) => {
    fs.tail = nextTail(flight, fs.tail, fixes);
    paused = await advanceForecast(env, flight, fs, paused, at(now));
  };
  const served = () => JSON.parse(env.store.get(forecastKey("T1")) ?? "null") as ServedForecast | null;

  await tick("2026-12-18 11:16:00", [f1, f2]);
  check(asked.length === 1, "a new report: one request");
  check(served()?.forecast?.from.utc === f2.utc, "its line is kept, from that report");
  check(asked[0].searchParams.get("launch_datetime") === "2026-12-18T11:14:00Z"
    && asked[0].searchParams.get("launch_longitude") === "337.2100"
    && asked[0].searchParams.get("float_altitude") === "12700"
    && asked[0].searchParams.get("stop_datetime") === "2026-12-21T11:16:00Z",
  "asked for a float at the report's time, place and altitude, three days out");
  await tick("2026-12-18 11:21:00");
  await tick("2026-12-18 11:26:00", [f2]);
  await tick("2026-12-18 17:11:00");
  check(asked.length === 1, "the same report, six hours of ticks: no more requests");
  await tick("2026-12-18 17:16:00");
  await tick("2026-12-18 17:21:00");
  check(asked.length === 2 && served()!.forecast!.points.at(-1)!.utc > "2026-12-21 17:00:00"
    && asked[1].searchParams.get("launch_datetime") === "2026-12-18T11:14:00Z",
  "silent six hours: the line made again once, from the same report, three days on from now");
  mode = "error";
  await tick("2026-12-18 23:16:00");
  await tick("2026-12-18 23:21:00");
  check(asked.length === 3 && served()!.forecast!.points.at(-1)!.utc < "2026-12-21 18:00:00",
    "a refresh that fails: one request, not retried, the kept line untouched");
  mode = "too-old";
  await tick("2026-12-19 05:16:00");
  mode = "ok";
  await tick("2026-12-19 11:16:00");
  await tick("2026-12-20 11:16:00");
  check(asked.length === 4 && served()?.too_old === null && served()?.forecast?.from.utc === f2.utc,
    "the report now too old to start at: no more refreshes, the kept line stays, not paused");
  asked.length = 1;

  mode = "error";
  await tick("2026-12-18 11:26:00", [f3]);
  check(asked.length === 2 && fs.error !== null, "the next report fails: one request, the error noted");
  check(served()?.forecast?.from.utc === f2.utc, "the line from the report before is still kept");
  await tick("2026-12-18 11:31:00");
  await tick("2026-12-18 11:51:00");
  check(asked.length === 2, "not retried within half an hour");
  await tick("2026-12-18 11:56:00");
  await tick("2026-12-18 12:26:00");
  check(asked.length === 4, "retried half an hour apart");
  await tick("2026-12-18 13:26:00");
  await tick("2026-12-19 13:26:00");
  check(asked.length === 4, "three tries in all, then left alone");

  mode = "refused";
  await tick("2026-12-18 11:36:00", [f4]);
  check(asked.length === 5 && paused === "2026-12-18 17:36:00", "turned away: nothing asked for six hours");
  const f5 = fix("2026-12-18 11:44:00", 20.66, -22.95);
  const f6 = fix("2026-12-18 11:54:00", 20.62, -23.0);
  await tick("2026-12-18 11:46:00", [f5]);
  await tick("2026-12-18 11:56:00", [f6]);
  await tick("2026-12-18 17:35:00");
  check(asked.length === 5, "new reports in those six hours: no requests");
  mode = "ok";
  await tick("2026-12-18 17:40:00");
  check(asked.length === 6 && paused === null && served()?.forecast?.from.utc === f6.utc,
    "after them, the newest report is asked about once");

  mode = "too-old";
  const f7 = fix("2026-12-19 09:04:00", 19.0, -30.0);
  await tick("2026-12-20 02:00:00", [f7]);
  await tick("2026-12-20 02:05:00");
  await tick("2026-12-20 03:05:00");
  check(asked.length === 7, "a report too old for the predictor: asked once, not retried");
  check(served()?.too_old === f7.utc && served()?.forecast?.from.utc === f6.utc,
    "and the page is told so, the earlier line left as it was");
  mode = "ok";

  const off = fakeEnv(undefined);
  const before = asked.length;
  await advanceForecast(off, flight, { tail: [f1, f2], asked: null, error: null }, null, at("2026-12-18 11:16:00"));
  check(asked.length === before && off.store.size === 0, "with PREDICTOR_URL unset: nothing asked, nothing kept");
}

// ---------- 2 ----------

console.log("\n2. The notifier's origin is the page's\n");
const tracks = join(dirname(fileURLToPath(import.meta.url)), "../src/data/tracks");
for (const f of configuredFlights) {
  const file = join(tracks, `${f.callsign}-${f.flight_id}.json`);
  if (!existsSync(file)) continue;
  const raw = JSON.parse(readFileSync(file, "utf8")) as TrackPoint[];
  if (raw.length < 3) continue;
  let tail: TrackPoint[] = [];
  let same = 0, differ = 0, first = "";
  for (let i = 0; i < raw.length; i++) {
    tail = nextTail(f, tail, [raw[i]]);
    const page = forecastOrigin(believe(withHandSpoofed(raw.slice(0, i + 1), f), []).track, f.float_m ?? null);
    const mine = originOf(f, tail);
    if (JSON.stringify(page) === JSON.stringify(mine)) same++;
    else { differ++; first ||= raw[i].utc; }
  }
  check(differ === 0, `${f.flight_id}: ${same} fixes fed one at a time, same origin at each`
    + (differ ? ` (${differ} differ, first at ${first})` : ""));
}

// ---------- 3 ----------

console.log("\n3. What the page will draw\n");
{
  const track = [
    fix("2026-12-18 10:54:00", 20.85, -22.70), fix("2026-12-18 11:04:00", 20.81, -22.79),
    fix("2026-12-18 11:14:00", 20.77, -22.79),
  ];
  const origin = forecastOrigin(track, 12000)!;
  const now = at("2026-12-18 11:20:00").getTime();
  const line = (from: TrackPoint, hours = 72): ServedForecast => {
    const t0 = parseUtc(from.utc).getTime();
    const points = [];
    for (let t = t0; t <= t0 + hours * 3_600_000; t += 20 * 60_000) {
      points.push({
        utc: new Date(t).toISOString().slice(0, 19).replace("T", " "),
        lat: from.lat, lon: from.lon, altitude_m: 12700,
      });
    }
    return {
      forecast: {
        from: {
          utc: from.utc, lat: from.lat, lon: from.lon, altitude_m: from.altitude_m,
          climb_mps: null, float_m: from.altitude_m,
        },
        startUtc: from.utc, points,
      },
      too_old: null,
    };
  };
  const exact = usable(line(track[2]), track, origin, now);
  check(exact !== null && exact !== QUIET && exact.points[0].utc === origin.utc && exact.points.length === 217,
    "a line from the newest report: drawn whole");
  const behind = usable(line(track[1]), track, origin, now);
  check(behind !== null && behind !== QUIET && behind.points[0].utc >= origin.utc
    && behind.from.utc === origin.utc,
  "a line from the report before: drawn from the newest report on");
  const old = fix("2026-12-18 10:34:00", 20.9, -22.7);
  check(parseUtc(origin.utc).getTime() - parseUtc(old.utc).getTime() > LAG_MAX_MS
    && usable(line(old), [old, ...track], origin, now) === null,
  "a line from a report more than half an hour back: not drawn");
  check(usable(line(fix("2026-12-18 11:24:00", 20.7, -22.8)), track, origin, now) === null,
    "a line from a report the page does not have: not drawn");
  check(usable(line(fix("2026-12-18 11:14:00", 44.0, 33.0)), track, origin, now) === null,
    "a line from a different position at the same time (a fix the page set aside): not drawn");
  check(usable(line(track[2], 1), track, origin, at("2026-12-18 13:00:00").getTime()) === null,
    "a line that has run out: not drawn");
  check(usable(line(track[2]), track, origin, at("2026-12-19 05:00:00").getTime()) !== null,
    "the same report eighteen hours on, the balloon asleep: still drawn");
  check(usable({ forecast: null, too_old: origin.utc }, track, origin, now) === QUIET,
    "no line, the newest report too old for the predictor: paused");
  check(usable({ forecast: null, too_old: "2026-12-18 09:00:00" }, track, origin, now) === null
    && usable(null, track, origin, now) === null,
  "nothing kept, or the notifier out of reach: no line");
}

// ---------- 4 ----------

console.log("\n4. The page's first request, sent ahead\n");
{
  const f1 = fix("2026-12-18 11:04:00", 20.81, -22.79);
  const f2 = fix("2026-12-18 11:14:00", 20.77, -22.79);
  const bundled = [f1], current = [f1, f2];
  const o1 = forecastOrigin(bundled, 12000)!, o2 = forecastOrigin(current, 12000)!;
  const line = (from: TrackPoint): ServedForecast => ({
    forecast: {
      from: { ...from, climb_mps: null, float_m: from.altitude_m }, startUtc: from.utc,
      points: [from, { ...from, utc: "2026-12-21 11:14:00" }],
    },
    too_old: null,
  });
  const base = "https://notifier.test";
  const t0 = at("2026-12-18 11:16:00").getTime();
  const MIN = 60_000;
  // Each page load is a module of its own, with nothing asked yet.
  let loads = 0;
  const load = async () => {
    reads = 0;
    const path = `../src/lib/forecast.ts?load=${++loads}`;
    return await import(path) as typeof import("../src/lib/forecast");
  };
  const serve = (s: ServedForecast) => { kept = async () => Response.json(s); };
  const from = (r: unknown) => (r as { from?: { utc: string } } | null)?.from?.utc;

  serve(line(f2));
  let page = await load();
  check(page.askAhead(base, "T1", t0) === t0 && page.askAhead(base, "T1", t0) === null,
    "sent once, however often it is called");
  const a = await page.fetchForecast(base, "T1", current, o2, t0 + 900);
  check(from(a) === f2.utc && reads === 1, "judged by the current track, not the bundled one: one read");
  check(await page.fetchForecast(base, "T1", current, o2, t0 + 900 + 30 * MIN - 1) === a && reads === 1,
    "then held half an hour from when it was used, as before");
  await page.fetchForecast(base, "T1", current, o2, t0 + 900 + 30 * MIN);
  check(reads === 2 && page.askAhead(base, "T1", t0 + 31 * MIN) === null, "and asked again after it");

  page = await load();
  page.askAhead(base, "T1", t0);
  check(await page.fetchForecast(base, "T1", bundled, o1, t0 + 900) === null && reads === 1,
    "a line from a report the current track lacks: not drawn, not asked again");

  page = await load();
  page.askAhead(base, "T1", t0);
  await new Promise((r) => setTimeout(r));
  check(from(await page.fetchForecast(base, "T1", current, o2, t0 + 4 * MIN)) === f2.utc && reads === 1,
    "wspr.live out for the first refreshes: a line from the newest report still serves");
  await page.fetchForecast(base, "T1", current, o2, t0 + 30 * MIN);
  check(reads === 2, "for half an hour from when it was asked for");

  serve(line(f1));
  page = await load();
  page.askAhead(base, "T1", t0);
  await new Promise((r) => setTimeout(r));
  serve(line(f2));
  check(from(await page.fetchForecast(base, "T1", current, o2, t0 + 4 * MIN)) === f2.utc && reads === 2,
    "a line from an earlier report does not: asked again");

  kept = () => new Promise(() => {});
  page = await load();
  page.askAhead(base, "T1", t0);
  serve(line(f2));
  check(from(await page.fetchForecast(base, "T1", current, o2, t0 + 4 * MIN)) === f2.utc && reads === 2,
    "a request that never answered is given up for a new one");

  kept = async () => { throw new TypeError("Failed to fetch"); };
  page = await load();
  page.askAhead(base, "T1", t0);
  check(await page.fetchForecast(base, "T1", current, o2, t0 + 900) === null && reads === 1,
    "the notifier out of reach: no line, one read");
}

console.log(failures ? `\n${failures} FAILED` : "\nAll passed");
process.exit(failures ? 1 : 0);
