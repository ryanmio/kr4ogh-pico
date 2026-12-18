/** Check the laps a flight round the world more than once is offered in
 * (lib/laps.ts).
 *
 * 1. Every committed flight: the first lap ends where the circumnavigation
 *    record says it went round, the laps take every day with fixes once
 *    and in order, and a flight short of LAPS_MIN laps is offered none.
 * 2. Made-up flights at the edges: westward, one that wavers back and
 *    forth across the line, one with an inferred fix past it first.
 *
 * Run:  npm run laps-check
 */
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { configuredFlights } from "../src/lib/config";
import { daysWithData, flightDays, spanIndexes } from "../src/lib/days";
import { LAPS_MIN, lapOfSpan, lapSpans, lapStarts } from "../src/lib/laps";
import { summarize } from "../src/lib/records";
import { believe } from "../src/lib/spoof";
import type { GhostPoint, TrackPoint } from "../src/lib/types";

let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${what}`);
  if (!ok) failures++;
}

const tracks = join(dirname(fileURLToPath(import.meta.url)), "../src/data/tracks");

console.log("1. Every committed flight\n");
for (const f of configuredFlights) {
  const base = join(tracks, `${f.callsign}-${f.flight_id}`);
  if (!existsSync(`${base}.json`)) continue;
  const { track, ghosts, spoofed } = believe(
    JSON.parse(readFileSync(`${base}.json`, "utf8")) as TrackPoint[],
    existsSync(`${base}.ghosts.json`)
      ? JSON.parse(readFileSync(`${base}.ghosts.json`, "utf8")) as GhostPoint[]
      : []);
  if (track.length < 2) continue;
  const starts = lapStarts(track);
  const of = flightDays(track);
  const laps = lapSpans(track, of);
  console.log(`${f.flight_id}: ${starts.length} complete lap${starts.length === 1 ? "" : "s"}`
    + (laps.length ? ", offered as " + laps.map((l, i) => `${i + 1}: days ${l.from}-${l.to}`).join(", ") : ""));
  const around = summarize(f, track, ghosts, spoofed)?.at.around;
  check(!starts.length === !around, "a lap is complete exactly when the record says it went round");
  if (starts.length && around) {
    check(track[starts[0]!]!.utc === (around.between?.[1] ?? around.utc),
      `the second lap starts at the first fix past the record's crossing (${track[starts[0]!]!.utc})`);
  }
  check(starts.every((s, i) => i === 0 || s > starts[i - 1]!), "the laps start in order");
  if (starts.length < LAPS_MIN) {
    check(laps.length === 0, `under ${LAPS_MIN} laps, none are offered`);
    continue;
  }
  check(laps.length === starts.length || laps.length === starts.length + 1,
    "every complete lap is offered, and the one under way once it has a day");
  const avail = daysWithData(of);
  const taken = avail.map((d) => laps.filter((l) => d >= l.from && d <= l.to).length);
  check(taken.every((n, i) => n === 1 || (i === taken.length - 1 && n === 0)),
    "every day with fixes is in one lap, the newest perhaps in none yet");
  check(laps.every((l, i) => i === 0 || l.from > laps[i - 1]!.to), "and the laps are in order");
  check(laps.every((l) => spanIndexes(of, l) !== null), "every lap has fixes enough to show");
  check(laps.every((l, i) => lapOfSpan(laps, l) === i + 1), "each lap's days read back as that lap");
  check(lapOfSpan(laps, { from: laps[0]!.from, to: laps[0]!.to + 1 }) === null,
    "and days that are not a lap read back as none");
}

console.log("\n2. At the edges\n");
/** A fix every 3 hours in daylight-ish hours, at the given longitudes. */
function made(lons: number[], inferred: number[] = []): TrackPoint[] {
  const t0 = Date.parse("2026-01-01T12:00:00Z");
  return lons.map((lon, i) => ({
    utc: new Date(t0 + i * 3 * 3_600_000).toISOString().slice(0, 19).replace("T", " "),
    lat: 45, lon: ((lon + 180) % 360 + 360) % 360 - 180,
    altitude_m: 12000, speed_kmh: 200, voltage_v: 4, temp_c: -20, sats: 8,
    ...(inferred.includes(i) ? { tier: "inferred" } : {}),
  }) as unknown as TrackPoint);
}
// 20 degrees a fix: 18 fixes a lap.
const east = made(Array.from({ length: 50 }, (_, i) => -75 + 20 * i));
check(lapStarts(east).length === 2, "eastward, 980 degrees: two laps complete");
check(lapStarts(east)[0] === 18, "the second lap starts at the fix 360 degrees on");
const west = made(Array.from({ length: 50 }, (_, i) => -75 - 20 * i));
check(lapStarts(west).length === 2, "westward counts the same");
// Back and forth across the line: once past it, the lap is done.
const waver = made([0, 100, 200, 300, 361, 355, 362, 358, 365, 400]);
check(JSON.stringify(lapStarts(waver)) === "[4]", "wavering over the line turns the lap once");
// An inferred fix alone past the line does not complete the lap; the
// confirmed one after it does, dated from the start of the run.
const weak = made([0, 120, 240, 365, 350, 370], [3]);
check(JSON.stringify(lapStarts(weak)) === "[5]", "an inferred fix past the line, then back: not yet");
const run = made([0, 120, 240, 365, 370], [3]);
check(JSON.stringify(lapStarts(run)) === "[3]", "an inferred fix in a run a confirmed one ends: from it");

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
