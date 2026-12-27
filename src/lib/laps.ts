/** Laps of the globe, for a flight that has gone round more than once.
 *
 * After a couple of laps the whole-flight map is the same oceans crossed
 * again and again, and the question a reader has -- where has it been
 * lately? -- is answered by one lap, not by all of them on top of each
 * other. So a flight with LAPS_MIN laps behind it offers them one at a
 * time on the map, counting up from the first.
 *
 * A lap ends where the records say the flight went round the world
 * (lib/records.ts, crossings): a whole turn of longitude from the first
 * fix, either way round, unwrapped through the date line, counted once a
 * confirmed fix is past it and dated from the start of the run of fixes
 * past it. The second lap ends at two turns, and so on. The counter and
 * the "Round the world" record can never disagree about the first.
 *
 * A lap is shown as days (lib/days.ts), so that picking one is picking
 * days: the same `?d=` link, the same charts, the same cut of the map.
 * The day the balloon crossed the line is split between two laps by its
 * fixes; it goes to the lap that has more of them. Solar trackers are
 * silent at the turn of a day, so a lap shown this way starts and ends in
 * a night, never part-way along a day's line.
 */
import { unwrapLons } from "./basemap";
import { spanIndexes, type DaySpan } from "./days";
import { isInferred } from "./format";
import type { TrackPoint } from "./types";

/** Fewest complete laps before the map offers them. One lap is one line
 * round the world with nothing over it: the whole flight reads fine. */
export const LAPS_MIN = 2;

/** Where each lap after the first begins: the index of its first fix.
 * Its length is the number of complete laps. */
export function lapStarts(track: TrackPoint[]): number[] {
  if (track.length < 2) return [];
  const lons = unwrapLons(track);
  const start = lons[0]!;
  const out: number[] = [];
  // The confirmed fix past the line in hand. The next line is further on, so
  // the search for a fix past that one carries on from here.
  let c = 0;
  for (let n = 1; ; n++) {
    const past = (i: number) => Math.abs(lons[i]! - start) - 360 * n >= 0;
    while (c < track.length && (isInferred(track[c]!) || !past(c))) c++;
    if (c === track.length) return out;
    // Back to the start of the run past the line that the confirmed fix
    // ends: every fix in it was past it. Never before the previous lap.
    let j = c;
    const floor = out.at(-1) ?? 0;
    while (j > floor + 1 && past(j - 1)) j--;
    out.push(j);
  }
}

/** Each lap as the days it covers, first lap first. One more than
 * lapStarts has when the lap under way is offered too. Empty for a flight that has not been round LAPS_MIN times.
 * `days` is every fix's flight day (flightDays). */
export function lapSpans(track: TrackPoint[], days: number[]): DaySpan[] {
  const starts = lapStarts(track);
  if (starts.length < LAPS_MIN || days.length !== track.length) return [];
  // Each day to the lap with most of its fixes; a tie to the later one.
  const counts = new Map<number, Map<number, number>>();
  let at = 0; // the lap fix i is in
  track.forEach((_, i) => {
    while (at < starts.length && i >= starts[at]!) at++;
    const byLap = counts.get(days[i]!) ?? new Map<number, number>();
    byLap.set(at, (byLap.get(at) ?? 0) + 1);
    counts.set(days[i]!, byLap);
  });
  const spans: (DaySpan | undefined)[] = [];
  for (const [day, byLap] of counts) {
    let lap = 0;
    let most = -1;
    for (const [n, k] of byLap) if (k > most || (k === most && n > lap)) [lap, most] = [n, k];
    const s = spans[lap];
    spans[lap] = s ? { from: Math.min(s.from, day), to: Math.max(s.to, day) } : { from: day, to: day };
  }
  // The lap just begun is offered once it has enough to show: until then
  // its few fixes are the end of the lap before. A complete lap always has
  // days of its own (a whole one inside a single day is 1,100 km/h and
  // more); were one ever without, every lap after it would be numbered
  // wrong, so none are offered at all.
  const out: DaySpan[] = [];
  for (let n = 0; n <= starts.length; n++) {
    const s = spans[n];
    if (s && spanIndexes(days, s)) out.push(s);
    else if (n < starts.length) return [];
  }
  return out;
}

/** Which lap, from 1, the days are exactly; null for any other days. */
export function lapOfSpan(laps: DaySpan[], span: DaySpan | null): number | null {
  if (!span) return null;
  const i = laps.findIndex((l) => l.from === span.from && l.to === span.to);
  return i < 0 ? null : i + 1;
}
