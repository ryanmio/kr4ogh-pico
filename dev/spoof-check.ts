/** Check the GPS-spoof filter in lib/spoof.ts.
 *
 * 1. The spoof PT01 met over Iran on 2026-11-01, as decoded: two true fixes
 *    over the head of the Gulf, then the tracker reporting 33.5 N 48.1 E at
 *    200 m and 0 kt while its BME280 read 250 hPa, a balloon at float. The
 *    first spoofed fix carries that reading; the second has none and must
 *    be caught by distance alone. A true fix after the spoof must be taken
 *    back, and a ghost in the spoofer's square dropped.
 * 1c. The spoof PT-02 met over southern Iran on 2026-12-21, as decoded: a
 *    stock tracker, no pressure sensor, put on the sea at 0 m within the
 *    wind's reach of its last fix. Caught by height, on arrival, and the
 *    true fixes after it kept.
 * 1d. What the same tests would let through an hour on, and do not: a
 *    spoofer that keeps at it, and one first heard after a silence.
 * 1e. What must not be taken for a spoof: a balloon falling fast with its
 *    tracker still reporting, and one that came down and went back up.
 * 2. Every committed track: nothing condemned outside a known spoof, so the
 *    filter has not started eating honest flights -- ascents, overnight
 *    silences and the jet stream included.
 *
 * Run:  npx tsx dev/spoof-check.ts
 */
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

import {
  believe, dropSpoofedGhosts, pressureAltitudeM, spoofedSince, spoofHeadline, spoofRuns,
  spoofModeFromSearch, splitSpoofed, urlWithSpoofMode, withHandSpoofed,
} from "../src/lib/spoof";
import { parseConfig } from "../src/lib/config";
import type { GhostPoint, TrackPoint } from "../src/lib/types";

let failures = 0;
function check(name: string, ok: boolean, detail = ""): void {
  console.log(`${ok ? "ok  " : "FAIL"}  ${name}${detail ? `  ${detail}` : ""}`);
  if (!ok) failures++;
}

function fix(
  utc: string, grid6: string, lat: number, lon: number, altitude_m: number,
  speed_kt: number, pressure_hpa?: number,
): TrackPoint {
  return {
    utc, grid6, lat, lon, altitude_m, speed_kt, voltage_v: 3.9, temperature_c: -10,
    gps_valid: true, rx_station_count: 3,
    ...(pressure_hpa === undefined ? {} : { pressure_hpa, board_temp_c: -5, humidity_pct: 0 }),
  };
}

// ---------- 1. PT01 over Iran ----------

const iran = [
  fix("2026-11-01 11:40:00", "LL49nm", 29.5208, 49.125, 10920, 60),
  fix("2026-11-01 11:50:00", "LL49pl", 29.4792, 49.2917, 10920, 58, 249),
  fix("2026-11-01 12:00:00", "LM43bm", 33.5208, 48.125, 200, 0, 250),
  fix("2026-11-01 12:30:00", "LM43bm", 33.5208, 48.125, 200, 0),
];
const split = splitSpoofed(iran);
check("pressure catches the spoofed fix that carries a reading",
  split.spoofed.some((p) => p.utc === "2026-11-01 12:00:00"),
  `250 hPa is ${Math.round(pressureAltitudeM(250))} m; GPS said 200 m`);
check("distance catches the spoofed fix without one",
  split.spoofed.some((p) => p.utc === "2026-11-01 12:30:00"));
check("the true fixes before the spoof are kept",
  split.track.map((p) => p.utc).join() === "2026-11-01 11:40:00,2026-11-01 11:50:00");
check("a spoof still going on is reported from its first fix",
  spoofedSince(split.track, [], split.spoofed)?.utc === "2026-11-01 12:00:00");

// The balloon two hours on at its true 60 knots, once the spoofer is behind
// it: measured against 11:50, not against the spoofer's square.
const after = splitSpoofed([
  ...iran, fix("2026-11-01 14:00:00", "LL59fl", 29.4792, 50.4583, 10900, 60, 248),
]);
check("the first true fix after the spoof is taken back",
  after.track.at(-1)?.utc === "2026-11-01 14:00:00" && after.spoofed.length === 2);
check("a spoof that has ended is no longer reported",
  spoofedSince(after.track, [], after.spoofed) === null);

const ghosts: GhostPoint[] = [
  { utc: "2026-11-01 12:10:00", grid4: "LM43", lat: 33.5, lon: 49, rx_station_count: 2 },
  { utc: "2026-11-01 13:00:00", grid4: "LL59", lat: 29.5, lon: 51, rx_station_count: 1 },
];
const kept = dropSpoofedGhosts(after.track, after.spoofed, ghosts);
check("a ghost in the spoofer's square is dropped, a true one kept",
  kept.length === 1 && kept[0]!.grid4 === "LL59");

const b = believe(iran, ghosts);
check("believe() leaves no spoofed fix on the track",
  b.track.every((p) => !b.spoofed.includes(p)) && b.spoofed.length === 2);

// What `?spoofing=show` draws: one detour, from the last true fix out to
// the spoofer and back to the first true fix after.
const runs = spoofRuns(after.track, after.spoofed);
check("the spoof is one run, from 11:50 out and back to 14:00",
  runs.length === 1 && runs[0]!.fixes.length === 2
  && after.track[runs[0]!.before!]?.utc === "2026-11-01 11:50:00"
  && after.track[runs[0]!.after!]?.utc === "2026-11-01 14:00:00");
const ongoing = spoofRuns(split.track, split.spoofed);
check("a spoof still going on has no way back yet",
  ongoing.length === 1 && ongoing[0]!.after === null);
check("?spoofing= reads show, normal, and anything else as the default",
  spoofModeFromSearch("?spoofing=show") === "show"
  && spoofModeFromSearch("?u=i&spoofing=Normal") === "normal"
  && spoofModeFromSearch("?spoofing=nonsense") === "hide"
  && spoofModeFromSearch("") === "hide");
check("switching mode keeps the other parameters, and the default leaves none",
  urlWithSpoofMode("https://x/?u=i#a", "show") === "https://x/?u=i&spoofing=show#a"
  && urlWithSpoofMode("https://x/?u=i&spoofing=show", "normal") === "https://x/?u=i&spoofing=normal"
  && urlWithSpoofMode("https://x/?u=i&spoofing=show", "hide") === "https://x/?u=i");
const raw = believe(iran, ghosts, false);
check("with detection off, every fix and ghost is kept as decoded",
  raw.track.length === iran.length && raw.ghosts.length === ghosts.length
  && raw.spoofed.length === 0);

// ---------- 1b. spoofed fixes entered by hand (flights.toml) ----------

// PT-02 over the Black Sea, 2026-11-14: two true fixes, then a report sent
// two minutes off its slot, from Peru at 1,000 m, entered by hand.
const pt02 = [
  fix("2026-11-14 09:44:00", "KN52qt", 42.85, 31.38, 12100, 82),
  fix("2026-11-14 09:54:00", "KN52sv", 42.90, 31.54, 12120, 82),
];
const hand: TrackPoint = {
  ...fix("2026-11-14 11:36:00", "FH17lx", -12.02, -77.04, 1000, 82),
  spoof_note: "clock ran 2 min slow, position faked",
};
const meta = { spoofed: [hand] };
const withHand = believe(withHandSpoofed(pt02, meta), []);
check("a hand-entered fix is set aside, never on the track",
  withHand.spoofed.length === 1 && withHand.spoofed[0] === hand
  && withHand.track.length === 2 && !withHand.track.includes(hand));
// Even where the jump test would pass it: the hand marks it, not distance.
const nearby = { ...hand, grid6: "KN52sw", lat: 42.94, lon: 31.54, altitude_m: 12100 };
check("a hand-entered fix is set aside even when it is within reach",
  believe(withHandSpoofed(pt02, { spoofed: [nearby] }), []).spoofed[0] === nearby);
check("?spoofing=normal leaves a hand-entered fix out, rather than on the track",
  believe(withHandSpoofed(pt02, meta), [], false).track.every((p) => p.spoof_note == null)
  && believe(withHandSpoofed(pt02, meta), [], false).track.length === 2);
check("a decoded fix in the same slot wins over the hand-entered one",
  withHandSpoofed([...pt02, fix("2026-11-14 11:36:00", "KN52tv", 42.9, 31.6, 12100, 82)], meta)
    .filter((p) => p.utc === hand.utc).every((p) => p.spoof_note == null));

const handOngoing = spoofHeadline(withHand.track, [], withHand.spoofed);
check("while nothing newer is believed, the header calls it probable and pins it to its time",
  handOngoing === "probable GPS spoofing around 2026-11-14 11:36 UTC", handOngoing);
const back = believe(withHandSpoofed(
  [...pt02, fix("2026-11-14 14:04:00", "KN63ba", 43.0, 32.0, 12100, 60)], meta), []);
const handAfter = spoofHeadline(back.track, [], back.spoofed);
check("once true fixes return, the header still says around, never since",
  handAfter === "probable GPS spoofing around 2026-11-14 11:36 UTC" && spoofedSince(back.track, [], back.spoofed) === null,
  handAfter);
const detected = believe(iran, ghosts);
check("a detected spoof still going on keeps its \"since\"",
  /^GPS spoofed since \d\d:\d\d$/.test(spoofHeadline(detected.track, [], [...detected.spoofed,
    fix("2026-11-01 23:00:00", "LM53ql", 33.5, 48.1, 200, 0, 250)])));

const toml = (spoofed: string, end = "") => `
[site]
callsign = "N0CALL"
[[flights]]
flight_id = "T1"
callsign = "N0CALL"
band = "20m"
channel = 178
launch_utc = "2026-11-11 15:00:00"
${end}
[[flights.spoofed]]
${spoofed}`;
const good = `utc = "2026-11-14 11:36:00"
grid6 = "FH17lx"
altitude_m = 1000
speed_kt = 82
voltage_v = 4.15
temperature_c = -17
rx_station_count = 17
note = "clock ran 2 min slow, position faked"`;
const rejects = (text: string, why: RegExp) => {
  try {
    parseConfig(text);
    return false;
  } catch (err) {
    return why.test(String(err));
  }
};
const parsed = parseConfig(toml(good)).flights[0]!.spoofed;
check("flights.toml: a good entry parses, placed at its square's centre",
  parsed?.length === 1 && parsed[0]!.grid6 === "FH17lx" && parsed[0]!.spoof_note !== undefined
  && Math.abs(parsed[0]!.lat - -12.02) < 0.01 && Math.abs(parsed[0]!.lon - -77.04) < 0.01);
check("flights.toml: an entry before launch is refused",
  rejects(toml(good.replace("2026-11-14", "2026-11-10")), /outside this flight/));
check("flights.toml: an entry after end_utc is refused",
  rejects(toml(good, 'end_utc = "2026-11-13 00:00:00"'), /outside this flight/));
check("flights.toml: an entry without a note is refused",
  rejects(toml(good.replace(/^note = .*$/m, "")), /note: required/)
  && rejects(toml(good.replace(/^note = .*$/m, 'note = "  "')), /note: required/));
check("flights.toml: a date or time that does not exist is refused, not rolled over",
  ["2026-02-30 00:00:00", "2026-02-29 12:00:00", "2026-04-31 12:00:00",
    "2026-08-30 24:00:00", "2026-13-30 12:44:00"].every((bad) =>
    rejects(toml(good).replace("2026-11-11 15:00:00", bad), /launch_utc: .*not a real date/))
  && rejects(toml(good.replace("2026-11-14 11:36:00", "2026-11-31 11:36:00")), /utc: .*not a real date/)
  && !rejects(toml(good).replace("2026-11-11 15:00:00", "2024-02-29 12:00:00"), /./));
check("flights.toml: a missing field, a bad square or a stray field is refused",
  rejects(toml(good.replace(/^altitude_m = .*$/m, "")), /altitude_m: required/)
  && rejects(toml(good.replace("FH17lx", "FH17")), /grid6/)
  && rejects(toml(`${good}\nlat = -12`), /unknown field/));

// ---------- 1c. PT-02 over southern Iran ----------

// As decoded on 2026-12-21. 06:54 to 07:14 and 07:34 went unheard, so the
// spoofed 07:24 is forty minutes after the fix before it: 313 km, 254 kt,
// inside the 300 kt the distance test allows.
const oman = [
  fix("2026-12-21 06:24:00", "LL97cg", 27.2708, 58.2083, 12380, 82),
  fix("2026-12-21 06:34:00", "LL97fh", 27.3125, 58.4583, 12380, 82),
  fix("2026-12-21 06:44:00", "LL97jj", 27.3958, 58.7917, 12380, 82),
  fix("2026-12-21 07:24:00", "LL85hi", 25.3542, 56.625, 0, 30),
  fix("2026-12-21 07:44:00", "ML07fu", 27.8542, 60.4583, 12400, 82),
  fix("2026-12-21 07:54:00", "ML07kx", 27.9792, 60.875, 12400, 82),
  fix("2026-12-21 08:04:00", "ML08nb", 28.0625, 61.125, 12380, 82),
  fix("2026-12-21 08:24:00", "ML08vg", 28.2708, 61.7917, 12340, 82),
];
const omanGhosts: GhostPoint[] = [
  { utc: "2026-12-21 08:14:00", grid4: "ML08", lat: 28.5, lon: 61, rx_station_count: 2 },
];
const om = believe(oman, omanGhosts);
check("PT-02: the fix at 0 m is the one condemned, and the only one",
  om.spoofed.map((p) => p.utc).join() === "2026-12-21 07:24:00",
  om.spoofed.map((p) => p.utc.slice(11, 16)).join(", "));
check("PT-02: the true fixes after it, and their ghost, are kept",
  om.track.length === 7 && om.ghosts.length === 1);
const omanThen = believe(oman.slice(0, 4), []);
check("PT-02: condemned as it arrives, before any true fix is back",
  omanThen.spoofed.length === 1
  && spoofHeadline(omanThen.track, [], omanThen.spoofed) === "GPS spoofed since 07:24");

// ---------- 1d. a spoofer that keeps at it ----------

// PT01's spoofer, 450 km from the balloon, on a tracker with no sensor and
// heard every ten minutes for three hours. Fifty minutes in, 450 km and
// 10,700 m are both within reach of the last true fix.
const held = [
  ...iran.slice(0, 2).map(({ pressure_hpa, board_temp_c, humidity_pct, ...p }) => p),
  ...Array.from({ length: 18 }, (_, i) => fix(
    `2026-11-01 ${String(12 + Math.floor(i / 6)).padStart(2, "0")}:${i % 6}0:00`,
    "LM43bm", 33.5208, 48.125, 200, 0)),
];
const hs = splitSpoofed(held);
check("a spoofer heard for hours is condemned for hours, sensor or none",
  hs.spoofed.length === 18 && hs.track.length === 2,
  `${hs.spoofed.length} of 18`);
const heldBack = splitSpoofed([
  ...held, fix("2026-11-01 15:10:00", "LL59rl", 29.4792, 51.4583, 10900, 60),
]);
check("and the first true fix after those hours is taken back",
  heldBack.track.at(-1)?.utc === "2026-11-01 15:10:00" && heldBack.spoofed.length === 18);
// The balloon itself lower by then, though nowhere near the spoofer's
// ground: not held to the spoof.
const lower = splitSpoofed([
  ...held, fix("2026-11-01 15:10:00", "LL59rl", 29.4792, 51.4583, 4800, 40),
]);
check("a balloon that came down some way during the spoof is believed where it is",
  lower.track.at(-1)?.altitude_m === 4800);

// The same spoofer first heard after the tracker had been silent for two
// hours. Nothing tells its ground from a balloon that came down in that
// time, so it is believed while that is all there is...
const silent = [
  fix("2026-11-01 09:40:00", "LL39nm", 29.5208, 47.125, 10920, 60),
  fix("2026-11-01 09:50:00", "LL39pl", 29.4792, 47.2917, 10920, 58),
  fix("2026-11-01 12:00:00", "LM43bm", 33.5208, 48.125, 200, 0),
  fix("2026-11-01 12:10:00", "LM43bm", 33.5208, 48.125, 200, 0),
  fix("2026-11-01 12:30:00", "LM43bm", 33.5208, 48.125, 200, 0),
];
check("a ground fix after a silence long enough to come down in is believed",
  splitSpoofed(silent).spoofed.length === 0);
// ...and taken back by the first fix at float, however much later: the
// morning after here, when a climb back would have had the time.
const morning = splitSpoofed([
  ...silent, fix("2026-11-02 03:40:00", "ML05pq", 25.6875, 61.2917, 10860, 44),
]);
check("until a fix back at float shows the balloon never came down",
  morning.spoofed.length === 3 && morning.track.length === 3
  && morning.spoofed.every((p) => p.altitude_m === 200),
  `${morning.spoofed.length} taken back`);
check("the fixes taken back are in time order with the rest",
  morning.spoofed.map((p) => p.utc).join() === [...morning.spoofed.map((p) => p.utc)].sort().join());

// A real descent, heard on the way down, then one stray fix at float: the
// descent happened, and the stray fix is the one out of reach.
const down = Array.from({ length: 12 }, (_, i) => fix(
  `2026-11-04 0${1 + Math.floor(i / 6)}:${i % 6}0:00`, "PM03aa", 33.0, 124.0 + i * 0.1,
  10900 - i * 600, 30));
const stray = fix("2026-11-04 03:00:00", "PM13aa", 33.0, 125.3, 12000, 30);
const ds = splitSpoofed([...down, stray]);
check("a descent heard step by step is not taken back by a stray high fix",
  ds.track.length === 12 && ds.spoofed.length === 1 && ds.spoofed[0] === stray);
// And one that happened unheard, the balloon then floating low for good.
const sank = splitSpoofed([
  ...silent.slice(0, 2),
  ...Array.from({ length: 6 }, (_, i) => fix(
    `2026-11-02 04:${i}0:00`, "LL69aa", 29.0, 52.0 + i * 0.1, 4200, 30)),
]);
check("a balloon that sank in the night and stayed down is believed",
  sank.spoofed.length === 0);

// ---------- 1e. falls, and dips that were real ----------

const at = (hhmm: string, alt: number, lon = 60) =>
  fix(`2026-12-22 ${hhmm}:00`, "ML00aa", 28, lon, alt, 40);
const float2 = [at("06:04", 12400, 60.0), at("06:14", 12400, 60.2)];

// A split seam, 5 m/s down, every report heard to the ground and after.
const fall = splitSpoofed([...float2, at("06:24", 9400, 60.4), at("06:34", 6400, 60.5),
  at("06:44", 3400, 60.6), at("06:54", 400, 60.7), at("07:04", 400, 60.7)]);
check("a fall heard all the way down is believed, and so is where it landed",
  fall.spoofed.length === 0);
// Faster, so that even heard every time the last step to the ground is
// more than five kilometres.
const burst = splitSpoofed([...float2, at("06:24", 7000, 60.4), at("06:34", 1600, 60.5),
  at("06:44", 0, 60.5)]);
check("a balloon already falling is believed down to the ground",
  burst.spoofed.length === 0);
// The last report of a flight, twenty minutes after float and half way down.
const last = splitSpoofed([...float2, at("06:34", 6400, 60.5)]);
check("a single fast drop that ends above any ground is believed",
  last.spoofed.length === 0);
// Two reports missed, so the first heard is already low: alone it cannot
// be told from a spoofer's first fix...
const gap = [...float2, at("06:44", 3400, 60.6)];
check("a single step from float to ground level is condemned",
  splitSpoofed(gap).spoofed.length === 1);
// ...and the next, lower still, tells it: a spoofer holds one height.
const gapOn = splitSpoofed([...gap, at("06:54", 400, 60.7), at("07:04", 400, 60.7)]);
check("until the fix after it is lower still, and then both are the fall",
  gapOn.spoofed.length === 0 && gapOn.track.length === 5);
check("a spoofer's second fix, at the height of its first, does not do that",
  splitSpoofed([...gap, at("06:54", 3400, 60.6)]).spoofed.length === 2);

// An iced balloon, as HB9TUP's on 2024-12-12: down in the evening unheard,
// heard low at heights of its own, back at float the next day.
const iced = splitSpoofed([...float2, at("15:04", 4800, 62), at("15:14", 3900, 62.2),
  at("15:24", 4700, 62.4), fix("2026-12-23 08:04:00", "ML50aa", 28, 70, 12300, 40)]);
check("a balloon that iced, sank and rose again keeps its low fixes",
  iced.spoofed.length === 0);
const icedHigh = splitSpoofed([...float2, at("15:04", 5800, 62), at("15:14", 5900, 62.2),
  fix("2026-12-23 08:04:00", "ML50aa", 28, 70, 12300, 40)]);
check("and so does one heard low at a single height, when that is above any ground",
  icedHigh.spoofed.length === 0);
// One that landed for the night and took off again, as G8KHW describes:
// heard on the ground, and heard climbing out.
const relaunch = splitSpoofed([...float2, at("15:04", 100, 62), at("15:14", 100, 62),
  ...Array.from({ length: 12 }, (_, i) => fix(
    `2026-12-23 0${8 + Math.floor(i / 6)}:${i % 6}4:00`, "ML10aa", 28, 62 + i * 0.1,
    100 + (i + 1) * 900, 20))]);
check("a balloon that landed and was heard climbing out again keeps its night on the ground",
  relaunch.spoofed.length === 0);

// ---------- 2. every committed track ----------

// Spoofs seen in real flights, so the committed tracks can carry them and
// still pass: flight id, and the window the spoofing fell in.
const KNOWN_SPOOFS: Record<string, [string, string][]> = {
  PT01: [["2026-11-01 12:00:00", "2026-11-02 00:00:00"]],
  PT02: [["2026-12-21 07:24:00", "2026-12-21 07:34:00"]],
};

const tracks = join(dirname(fileURLToPath(import.meta.url)), "../src/data/tracks");
for (const name of readdirSync(tracks).filter((n) => !n.endsWith(".ghosts.json")).sort()) {
  const id = name.replace(/^[^-]+-/, "").replace(/\.json$/, "");
  const track: TrackPoint[] = JSON.parse(readFileSync(join(tracks, name), "utf8"));
  const g: GhostPoint[] = JSON.parse(
    readFileSync(join(tracks, name.replace(/\.json$/, ".ghosts.json")), "utf8"));
  const r = believe(track, g);
  const known = KNOWN_SPOOFS[id] ?? [];
  const inKnown = (utc: string) => known.some(([a, z]) => utc >= a && utc < z);
  const stray = r.spoofed.filter((p) => !inKnown(p.utc));
  const lostGhosts = g.filter((x) => !r.ghosts.includes(x) && !inKnown(x.utc));
  check(`${id}: nothing condemned outside a known spoof`,
    stray.length === 0 && lostGhosts.length === 0,
    `${track.length} fixes, ${r.spoofed.length} spoofed`
      + (stray.length ? `; stray ${stray.map((p) => p.utc).join(", ")}` : "")
      + (lostGhosts.length ? `; ghosts ${lostGhosts.map((x) => x.utc).join(", ")}` : ""));
  check(`${id}: the believed track passes again untouched`,
    splitSpoofed(r.track).track === r.track);
}

process.exit(failures === 0 ? 0 : 1);
