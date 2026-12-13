/** Hold the browser's camera decoder against the reference.
 *
 * src/lib/camera/ is a TypeScript port of the camera repository's Python
 * (format/v3/ref31.py and decoder/decode3.py in kr4ogh-camera).
 * dev/fixtures/
 * camera-v31-vectors.json is written by that repository's
 * tools/dashboard_fixtures.py: simulated camera flights as the rows the
 * site's wspr.live query returns (a real flight's loss record, with Basic
 * Telemetry, foreign balloons, false decodes, echoes and repeated
 * hand-overs thrown in), each cut at several times, and what the reference
 * makes of every one: each row's verdict, the rebuilt message ids, each
 * picture's result, and the JPEG.
 *
 * This asserts the port agrees on all of it, so "the page shows what the
 * reference decoder would" is a measurement rather than a claim. It also
 * times the decode, since it runs in a visitor's browser on a timer.
 *
 * Run:  npm run camera-check
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { cameraCard } from "../src/lib/camera/card";
import { buildMessages, heardOf, rowTime, unpack, type CameraRow } from "../src/lib/camera/messages";
import {
  crc16, decodeRun, memberMask, mix32, recover, unpackStatus, wrapJpeg,
  type Heard, type PictureResult, type Run,
} from "../src/lib/camera/v31";
import { cameraView } from "../src/lib/camera/view";
import { channel20m } from "../src/lib/wspr/channels";

const here = dirname(fileURLToPath(import.meta.url));

interface ExpectedRun {
  pic: number; first_cycle: number; last_cycle: number;
  msgs: number[][]; ambiguous: { msgs: number[][]; first_ids: number[] }[];
  status: Record<string, unknown>[]; unresolved: number; dropped: unknown[][];
}
interface ExpectedResult {
  status: string; heard: number; false: number[][]; used_ambiguous: number; notes: number;
  quality?: number; exposure?: number; altitude?: number; data_hex?: string;
  jpeg_sha256?: string; jpeg_bytes?: number;
}
interface Vectors {
  channel: number;
  worked: { tx_sign: string; tx_loc: string; power: number; slot: number; tag: number; data: number }[];
  flights: { factor: number; offset: number; rows: (string | number)[][]; verdicts: (string | number)[][] }[];
  cases: { flight: number; until: string | null; runs: ExpectedRun[]; results: ExpectedResult[] }[];
  direct: { heard: number[][]; runs: ExpectedRun[]; results: ExpectedResult[] }[];
}

const vectors = JSON.parse(
  readFileSync(join(here, "fixtures", "camera-v31-vectors.json"), "utf8")) as Vectors;
const ch = channel20m(vectors.channel);

const VERDICT_CODES: Record<string, string> = {
  "confirmed": "c", "tentative": "t", "basic telemetry": "bt",
  "left out: not a telemetry spot of this channel": "x-call",
  "left out: minute is not a camera slot": "x-minute",
  "left out: header (not a camera message)": "x-header",
  "left out: HdrSlot does not match the minute": "x-slot",
  "left out: reserved Tag": "x-tag",
  "left out: copy of the message 2 minutes earlier": "x-echo",
};

let failures = 0;
function fail(what: string) {
  failures++;
  if (failures <= 12) console.error(`FAIL ${what}`);
}
function same(what: string, got: unknown, want: unknown) {
  const g = JSON.stringify(got);
  const w = JSON.stringify(want);
  if (g !== w) fail(`${what}\n   got  ${g.slice(0, 300)}\n   want ${w.slice(0, 300)}`);
}

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, "0")).join("");

function rowsOf(raw: (string | number)[][]): CameraRow[] {
  return raw.map(([time, tx_sign, tx_loc, power, receivers, snr]) => ({
    time: String(time), tx_sign: String(tx_sign), tx_loc: String(tx_loc),
    power: Number(power), receivers: Number(receivers), snr: Number(snr),
  }));
}

function runShape(r: Run): ExpectedRun {
  return {
    pic: r.pic, first_cycle: r.first_cycle, last_cycle: r.last_cycle,
    msgs: r.msgs.map((m) => [m.id, m.data, m.receivers, m.cycle, m.slot]),
    ambiguous: r.ambiguous,
    status: r.status as unknown as Record<string, unknown>[],
    unresolved: r.unresolved, dropped: r.dropped,
  };
}

/** Status fields in the reference's key order, so the two serialize alike. */
function statusShape(s: Record<string, unknown>): Record<string, unknown> {
  const keys = s.kind === "A"
    ? ["pic", "kind", "next_id", "boots", "picture_number", "exposure_index", "white_percent", "cycle"]
    : ["pic", "kind", "next_id", "awake_4s", "forced_sleeps", "cycle"];
  return Object.fromEntries(keys.map((k) => [k, s[k]]));
}

function resultShape(r: PictureResult): ExpectedResult {
  const out: ExpectedResult = {
    status: r.status, heard: r.heard, false: r.false, used_ambiguous: r.used_ambiguous,
    notes: r.notes.length,
  };
  if (r.status === "complete") {
    const jpeg = wrapJpeg(r.quality!, r.data!);
    Object.assign(out, {
      quality: r.quality, exposure: r.exposure, altitude: r.altitude, data_hex: hex(r.data!),
      jpeg_sha256: createHash("sha256").update(jpeg).digest("hex"), jpeg_bytes: jpeg.length,
    });
  }
  return out;
}

function compare(what: string, runs: Run[], wantRuns: ExpectedRun[], wantResults: ExpectedResult[]) {
  same(`${what}: number of pictures`, runs.length, wantRuns.length);
  let complete = 0;
  runs.forEach((run, i) => {
    const want = wantRuns[i];
    if (!want) return;
    const got = runShape(run);
    same(`${what} picture ${i}: ids`, got.msgs, want.msgs);
    same(`${what} picture ${i}: ambiguous`, got.ambiguous, want.ambiguous);
    same(`${what} picture ${i}: status`, got.status.map(statusShape), want.status.map(statusShape));
    same(`${what} picture ${i}: dropped`, got.dropped, want.dropped);
    same(`${what} picture ${i}: the rest`,
      [got.pic, got.first_cycle, got.last_cycle, got.unresolved],
      [want.pic, want.first_cycle, want.last_cycle, want.unresolved]);
    const res = resultShape(decodeRun(run));
    same(`${what} picture ${i}: result`, res, wantResults[i]);
    if (res.status === "complete") complete++;
  });
  return complete;
}

// ---------- the small parts, against the format's own worked example ----------

same("crc16 of 123456789", crc16(new TextEncoder().encode("123456789")), 0x29b1);
same("mix32", mix32(190 * 1024 + 294), 557416241);
same("member mask of id 190", Number(memberMask(190) % (1n << 53n)), 7710769295451684);
same("status A before id 47", unpackStatus(129, 192792), {
  pic: 1, kind: "A", next_id: 47, boots: 1, picture_number: 0, exposure_index: 3, white_percent: 0,
});
same("status B before id 94", unpackStatus(131, 385056), {
  pic: 1, kind: "B", next_id: 94, awake_4s: 2, forced_sleeps: 0,
});
for (const w of vectors.worked) {
  const d = unpack(w.tx_sign, w.tx_loc, w.power);
  same(`unpack ${w.tx_sign} ${w.tx_loc} ${w.power}`,
    d && [d.tt, d.reserved, d.type, d.slot, d.tag, d.data, d.overflow],
    [0, 0, 0, w.slot, w.tag, w.data, 0]);
}

// ---------- every row's verdict ----------

let rowCount = 0;
const flightRows = vectors.flights.map((f) => rowsOf(f.rows));
vectors.flights.forEach((f, i) => {
  const msgs = buildMessages(flightRows[i]!, ch);
  rowCount += msgs.length;
  const got = msgs.map((m) => {
    const code = VERDICT_CODES[m.verdict]!;
    return code === "c" || code === "t" ? [code, m.cycle, m.slot, m.tag, m.data] : [code];
  });
  same(`flight ${i}: verdicts (${msgs.length} rows)`, got, f.verdicts);
});

// ---------- ids, pictures, JPEGs ----------

let pictures = 0;
let complete = 0;
const t0 = performance.now();
let slowest = 0;
for (const [i, c] of vectors.cases.entries()) {
  const rows = flightRows[c.flight]!.filter((r) => c.until === null || r.time < c.until);
  const start = performance.now();
  const runs = recover(heardOf(buildMessages(rows, ch)));
  complete += compare(`case ${i} (flight ${c.flight}, until ${c.until ?? "the end"})`,
    runs, c.runs, c.results);
  slowest = Math.max(slowest, performance.now() - start);
  pictures += runs.length;
}
for (const [i, c] of vectors.direct.entries()) {
  const heard: Heard[] = c.heard.map(([cycle, slot, tag, data, receivers]) =>
    ({ cycle: cycle!, slot: slot!, tag: tag!, data: data!, receivers: receivers! }));
  const start = performance.now();
  const runs = recover(heard);
  complete += compare(`direct ${i}`, runs, c.runs, c.results);
  slowest = Math.max(slowest, performance.now() - start);
  pictures += runs.length;
}
const elapsed = performance.now() - t0;

// ---------- the view the page draws, on a whole flight ----------

// Not the reference's business, so no vector: only that it holds together.
for (const [i, rows] of flightRows.entries()) {
  const view = cameraView(rows, ch, { now: Date.parse("2027-01-01T00:00:00Z"), ended: true });
  const done = view.pictures.filter((p) => p.state === "complete").length;
  const whole = vectors.cases.find((c) => c.flight === i && c.until === null)!;
  same(`flight ${i}: pictures in the view`, done,
    whole.results.filter((r) => r.status === "complete").length);
  for (const p of view.pictures) {
    if (p.cells.length !== 372) fail(`flight ${i}: a picture with ${p.cells.length} cells`);
    if (p.state === "complete" && !p.jpeg) fail(`flight ${i}: a complete picture without its JPEG`);
  }
  // The first hour of a flight. No status message has come yet (the first
  // is sent before id 47), so no message has a number, and the card must
  // still count what was heard: this is when the page gets looked at.
  const first = rowTime(rows[0]!.time);
  const early = rows.filter((r) => rowTime(r.time) <= first + 60 * 60_000);
  const hour = cameraView(early, ch, { now: first + 60 * 60_000, ended: false });
  const card = cameraCard(hour, { ended: false });
  const cur = hour.current;
  if (!cur) fail(`flight ${i}: no picture coming after the first hour`);
  else {
    same(`flight ${i}: first hour, arrived`, cur.arrived, cur.heard + cur.unplaced);
    if (cur.arrived < 1 || cur.arrived < hour.counts.usable - 2) fail(`flight ${i}: first hour counts ${cur.arrived} messages of ${hour.counts.usable} usable`);
    if (!card.sub.startsWith(`${cur.arrived} of`)) fail(`flight ${i}: first-hour card says "${card.sub}"`);
  }
}

console.log(`${vectors.flights.length} simulated flights, ${rowCount} rows; `
  + `${vectors.cases.length + vectors.direct.length} cases, ${pictures} pictures `
  + `(${complete} complete)`);
console.log(`decode time: ${Math.round(elapsed)} ms in all, slowest case ${Math.round(slowest)} ms`);
if (failures) {
  console.error(`${failures} mismatch${failures === 1 ? "" : "es"} against the reference`);
  process.exit(1);
}
console.log("camera decoder matches the reference: verdicts, ids, pictures and JPEG bytes");
