/** Picture format v3.1, ground side: the camera helper's messages back
 * into a picture.
 *
 * A camera flight carries a small camera beside the tracker. Its picture
 * is 96 x 96 grey, compressed to one file of K = 190 pieces of 22 bits
 * ("symbols"), and sent one piece per WSPR message in the tracker's spare
 * slots. Messages 0..189 each carry one symbol; messages 190..371 each
 * carry the XOR of about half of them, chosen by a fixed rule, so that any
 * 190-odd messages rebuild the file whichever ones were lost. There is no
 * partial picture: the file is whole and passes its check, or there is
 * nothing to show.
 *
 * A message is (Tag, Data). Tag 0..127 is the picture bit times 64 plus
 * the message id mod 64; Tag 128..131 is a status message, which carries
 * the full id of the next picture message and a few health numbers. The
 * full id of every other message is rebuilt from the counter, the status
 * messages and the time each was heard (`recover`), and each picture is
 * then solved (`decodeRun`).
 *
 * This is a port of the reference, format/v3/ref31.py in the camera
 * repository (kr4ogh-camera), function for
 * function and in the same order, so that it can be held against it:
 * dev/camera-check.ts runs both over the same simulated flights and
 * requires the same ids, the same verdicts and the same JPEG bytes. The
 * words version of the format is format/v3/README31.md there. Nothing in
 * here is a second opinion on the format; where the two disagree, the
 * reference is right and this is a bug.
 *
 * Member sets and elimination rows are 190 bits and more, so they are
 * BigInts, used the way the reference uses Python's integers.
 */
import tables from "./tables31.json";

export const SYMBOL_BITS = 22;
export const HEADER_BITS = 48;
/** Symbols in the file. */
export const K = 190;
/** Message ids sent per picture. */
export const N = 372;
const SALT = 294;
/** Ids must fit the 10-bit "next id" of a status; 1023 says nothing to send. */
export const MAX_ID = 1022;
export const NOTHING = 1023;
/** A status message goes out just before ids 47, 94, 141, ... */
export const STATUS_EVERY = 47;
/** 128/129 = status A for picture bit 0/1, 130/131 = status B. */
export const TAG_STATUS = 128;
/** Tag 0..144; 132..144 are reserved. */
export const TAG_VALUES = 145;
export const DATA_VALUES = 1 << 22;
/** The capture altitude a picture carries when the helper had none. */
export const ALT_UNKNOWN = 255;
/** Traquito slots that can carry a camera message. */
export const SLOTS: readonly number[] = [1, 2, 3];
/** The longest gap, in camera slots, that the 0..63 counter bridges. */
const LINK = 61;
/** The picture is SIZE x SIZE pixels. */
export const SIZE = 96;
/** A picture that needs single-receiver messages needs this many in all:
 * the K that pin it down and two that agree. What "about 192" means. */
export const NEEDED = K + 2;

const DC_BITS = tables.dc_bits as number[];
const DC_VALS = tables.dc_vals as number[];
const AC_BITS = tables.ac_bits as number[];
const AC_VALS = tables.ac_vals as number[];

/** Zigzag order of an 8 x 8 block, as row * 8 + column. */
const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34,
  27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44,
  51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];
/** The standard luminance quantiser, row order (JPEG Annex K.1). */
const BASE_Q = [
  16, 11, 10, 16, 24, 40, 51, 61, 12, 12, 14, 19, 26, 58, 60, 55, 14, 13, 16, 24, 40, 57,
  69, 56, 14, 17, 22, 29, 51, 87, 80, 62, 18, 22, 37, 56, 68, 109, 103, 77, 24, 35, 55, 64,
  81, 104, 113, 92, 49, 64, 78, 87, 103, 121, 120, 101, 72, 92, 95, 98, 112, 100, 103, 99,
];

const KB = BigInt(K);
const TOP = 1n << KB;

// ---------- small parts ----------

/** Quantiser steps for quality 1..100, row order (the libjpeg rule). */
export function qtable(quality: number): number[] {
  const scale = quality < 50 ? Math.floor(5000 / quality) : 200 - 2 * quality;
  return BASE_Q.map((b) => Math.min(255, Math.max(1, Math.floor((b * scale + 50) / 100))));
}

/** CRC-16/CCITT-FALSE: `123456789` gives 0x29B1. */
export function crc16(data: Uint8Array): number {
  let crc = 0xffff;
  for (const byte of data) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
    }
  }
  return crc;
}

/** The scrambler behind the mixing rule: two multiplies, three shifts,
 * unsigned 32-bit. */
export function mix32(x: number): number {
  x >>>= 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

const masks = new Map<number, bigint>();

/** Which symbols are XORed into message id i (bit j set = symbol j is a
 * member). i < K: symbol i alone. i >= K: every j whose
 * mix32(i * 1024 + j + SALT) has its top bit set. */
export function memberMask(i: number): bigint {
  let m = masks.get(i);
  if (m === undefined) {
    if (i < K) {
      m = 1n << BigInt(i);
    } else {
      m = 0n;
      for (let j = 0; j < K; j++) {
        if (mix32(i * 1024 + j + SALT) >>> 31) m |= 1n << BigInt(j);
      }
    }
    masks.set(i, m);
  }
  return m;
}

/** The Data of message id i for a known file. */
export function messageData(symbols: number[], i: number): number {
  let m = memberMask(i);
  let v = 0;
  let j = 0;
  while (m) {
    if (m & 1n) v ^= symbols[j]!;
    m >>= 1n;
    j++;
  }
  return v;
}

// ---------- status messages ----------

export interface Status {
  /** The picture bit of the picture the status belongs to. */
  pic: number;
  kind: "A" | "B";
  /** The id of the next picture message the helper will hand over, or
   * NOTHING when it has no picture to send. */
  next_id: number;
  /** A: times the helper has started, stops at 15. */
  boots?: number;
  /** A: the picture's number, mod 4. */
  picture_number?: number;
  /** A: which of the camera's exposures the picture used. */
  exposure_index?: number;
  /** A: percent of the frame that was white, stops at 7. */
  white_percent?: number;
  /** B: the helper's awake time in 4 s steps, mod 256. */
  awake_4s?: number;
  /** B: times the helper was put back to sleep by its guard, stops at 15. */
  forced_sleeps?: number;
  /** The 10-minute cycle it was heard in (set by `recover`). */
  cycle?: number;
}

/** The fields of a status message, or null for any other Tag. */
export function unpackStatus(tag: number, data: number): Status | null {
  if (!(TAG_STATUS <= tag && tag <= TAG_STATUS + 3)) return null;
  const kind = (tag - TAG_STATUS) >> 1 ? "B" : "A";
  const out: Status = { pic: (tag - TAG_STATUS) & 1, kind, next_id: data >> 12 };
  if (kind === "A") {
    out.boots = (data >> 8) & 15;
    out.picture_number = (data >> 6) & 3;
    out.exposure_index = (data >> 3) & 7;
    out.white_percent = data & 7;
  } else {
    out.awake_4s = (data >> 4) & 255;
    out.forced_sleeps = data & 15;
  }
  return out;
}

/** Messages handed to the tracker for one picture: its ids plus one status
 * before each of ids 47, 94, ... */
export function handedOver(n = N): number {
  return n + Math.floor((n - 1) / STATUS_EVERY);
}

// ---------- the file ----------

export interface ParsedFile {
  ok: boolean;
  why: string;
  quality: number;
  length: number;
  exposure: number;
  altitude: number;
  crc: number;
  data: Uint8Array | null;
}

/** K symbols to the file's header fields and picture data, with the file
 * check: CRC, padding bits zero, quality 1..100. */
export function parseFile(symbols: number[]): ParsedFile {
  const k = symbols.length;
  let v = 0n;
  for (const s of symbols) v = (v << BigInt(SYMBOL_BITS)) | BigInt(s);
  const total = SYMBOL_BITS * k;
  const h = v >> BigInt(total - HEADER_BITS);
  const out: ParsedFile = {
    quality: Number(h >> 41n), length: Number((h >> 29n) & 0xfffn),
    exposure: Number((h >> 24n) & 31n), altitude: Number((h >> 16n) & 255n),
    crc: Number(h & 0xffffn), data: null, ok: false, why: "",
  };
  const used = HEADER_BITS + 8 * out.length;
  if (used > total) {
    out.why = "length field larger than the file";
    return out;
  }
  const pad = BigInt(total - used);
  const data = new Uint8Array(out.length);
  let rest = v >> pad;
  for (let i = out.length - 1; i >= 0; i--) {
    data[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  const checked = new Uint8Array(4 + out.length);
  const first = Number(h >> 16n);
  checked[0] = (first >>> 24) & 0xff;
  checked[1] = (first >>> 16) & 0xff;
  checked[2] = (first >>> 8) & 0xff;
  checked[3] = first & 0xff;
  checked.set(data, 4);
  if (crc16(checked) !== out.crc) out.why = "CRC does not match";
  else if (v & ((1n << pad) - 1n)) out.why = "padding bits are not zero";
  else if (!(out.quality >= 1 && out.quality <= 100)) out.why = "quality outside 1..100";
  else {
    out.ok = true;
    out.data = data;
  }
  return out;
}

// ---------- ground: message ids ----------

/** One heard message, as `recover` takes it. */
export interface Heard {
  /** 10-minute cycle number, from any fixed origin. */
  cycle: number;
  /** Traquito slot: 1, 2 or 3. */
  slot: number;
  tag: number;
  data: number;
  /** Different receivers that reported it. */
  receivers: number;
}

/** A picture message with its full id. */
export interface PlacedMessage {
  id: number;
  data: number;
  receivers: number;
  cycle: number;
  slot: number;
}

/** A stretch of messages whose ids are known only up to a short list. */
export interface Ambiguous {
  /** [offset from the stretch's first id, Data, receivers] */
  msgs: [number, number, number][];
  first_ids: number[];
}

/** [cycle, slot, tag, data, why] */
export type Dropped = [number, number, number, number, string];

/** One picture as heard. */
export interface Run {
  pic: number;
  first_cycle: number;
  last_cycle: number;
  msgs: PlacedMessage[];
  ambiguous: Ambiguous[];
  status: Status[];
  dropped: Dropped[];
  unresolved: number;
}

interface Item {
  o: number;
  cycle: number;
  slot: number;
  tag: number;
  data: number;
  rx: number;
  kind: "p" | "s";
  pic: number;
  c: number;
  next: number;
  st: Status | null;
  run: number;
}

interface Seg {
  items: Item[];
  rel: number[];
  conflict: boolean;
  base: number | null;
}

const mod64 = (x: number) => ((x % 64) + 64) % 64;

/** Camera-slot count since cycle 0: three camera slots per cycle. */
function opp(m: { cycle: number; slot: number }): number {
  return m.cycle * 3 + SLOTS.indexOf(m.slot);
}

/** Rebuild full message ids.
 *
 * Facts used: the tracker hands over at most one message per camera slot;
 * ids only go up within a picture (a repeat of the last id is allowed);
 * every picture is ids 0 .. n-1; a new picture flips the picture bit; a
 * status says which id comes next.
 *
 * Two neighbours in time less than 62 camera slots apart are "linked": the
 * 0..63 counter then tells exactly how many ids lie between them. Linked
 * messages form a segment. A segment is pinned ("certain") by a status
 * message inside it, by a picture change inside it, or by certain
 * neighbours that leave only one possibility. Anything else stays
 * "ambiguous" with its list of possible ids; `decodeRun` uses those only
 * under a stricter check.
 *
 * Returns one run per picture seen, in time order. The first carries
 * every message that was dropped along the way, and why.
 */
export function recover(heard: Heard[], n = N): Run[] {
  const full = handedOver(n);
  const dropped: Dropped[] = [];
  // One item per (cycle, slot): the copy heard by most receivers wins.
  const best = new Map<string, Heard>();
  for (const m of heard) {
    if (!SLOTS.includes(m.slot) || !(m.tag >= 0 && m.tag < TAG_VALUES)) continue;
    const key = `${m.cycle},${m.slot}`;
    const cur = best.get(key);
    if (cur === undefined || m.receivers > cur.receivers) {
      if (cur !== undefined) {
        dropped.push([cur.cycle, cur.slot, cur.tag, cur.data, "another message heard in the same slot"]);
      }
      best.set(key, m);
    } else if (m.tag !== cur.tag || m.data !== cur.data) {
      dropped.push([m.cycle, m.slot, m.tag, m.data, "another message heard in the same slot"]);
    }
  }
  let items: Item[] = [];
  const ordered = [...best.values()].sort((a, b) => a.cycle - b.cycle || a.slot - b.slot);
  for (const m of ordered) {
    const it: Item = {
      o: opp(m), cycle: m.cycle, slot: m.slot, tag: m.tag, data: m.data, rx: m.receivers,
      kind: "p", pic: 0, c: 0, next: 0, st: null, run: 0,
    };
    if (m.tag < TAG_STATUS) {
      it.pic = m.tag >> 6;
      it.c = m.tag & 63;
    } else {
      const s = unpackStatus(m.tag, m.data);
      if (s === null) continue; // reserved tag
      const nx = s.next_id;
      if (!(nx === NOTHING || (nx % STATUS_EVERY === 0 && STATUS_EVERY <= nx && nx < n))) {
        dropped.push([m.cycle, m.slot, m.tag, m.data, "status with an impossible next id"]);
        continue;
      }
      it.kind = "s";
      it.pic = s.pic;
      it.next = nx;
      it.st = { ...s, cycle: m.cycle };
    }
    items.push(it);
  }

  // Runs: a new picture starts where the picture bit changes. A run of one
  // or two single-receiver messages between two runs of the other bit that
  // are closer together than one whole picture cannot be a picture: false
  // decodes.
  const splitRuns = (its: Item[]): Item[][] => {
    const out: Item[][] = [];
    for (const it of its) {
      const last = out.at(-1);
      if (last && last.at(-1)!.pic === it.pic && it.o - last.at(-1)!.o < full) last.push(it);
      else out.push([it]);
    }
    return out;
  };
  let runs: Item[][];
  for (;;) {
    runs = splitRuns(items);
    let bad: Item[] | null = null;
    for (let r = 1; r < runs.length - 1; r++) {
      if (runs[r]!.length <= 2 && runs[r]!.every((x) => x.rx < 2)
          && runs[r - 1]!.at(-1)!.pic === runs[r + 1]![0]!.pic
          && runs[r + 1]![0]!.o - runs[r - 1]!.at(-1)!.o < full) {
        bad = runs[r]!;
        break;
      }
    }
    if (bad === null) break;
    for (const x of bad) {
      dropped.push([x.cycle, x.slot, x.tag, x.data, "picture bit disagrees with both neighbours"]);
    }
    const gone = new Set(bad);
    items = items.filter((x) => !gone.has(x));
  }
  runs.forEach((run, r) => {
    for (const it of run) it.run = r;
  });
  // Is run r+1 the picture right after run r? Not when a whole picture
  // could hide in the gap.
  const follows = runs.map((run, r) => r > 0
    && run[0]!.pic !== runs[r - 1]!.at(-1)!.pic && run[0]!.o - runs[r - 1]!.at(-1)!.o < full);

  // Position P = run * n + (ids handed over before this message); known
  // mod 64 for a picture message, fully (within its run) for a status.
  const res = (it: Item) => it.kind === "p"
    ? mod64(it.run * n + it.c)
    : mod64(it.run * n + (it.next === NOTHING ? n : it.next));

  const link = (x: Item, y: Item): ["gap" | "odd", null] | ["chain", number] => {
    const gap = y.o - x.o;
    if (gap > LINK || (y.run !== x.run && !(y.run === x.run + 1 && follows[y.run]))) {
      return ["gap", null];
    }
    const lo = x.kind === "s" || y.kind === "s" ? -1 : 0;
    let d = mod64(res(y) - res(x));
    if (d === 63 && lo === -1) d = -1;
    if (!(lo <= d && d <= gap)) return ["odd", null];
    if (x.kind === "s" && y.kind === "s" && x.run === y.run) {
      const px = x.next === NOTHING ? n : x.next;
      const py = y.next === NOTHING ? n : y.next;
      if (py - px !== d) return ["odd", null];
    }
    return ["chain", d];
  };

  // [item, how it hangs on the one before, d]
  const kept: [Item, "gap" | "odd" | "chain", number | null][] = [];
  for (const it of items) {
    if (!kept.length) {
      kept.push([it, "gap", null]);
      continue;
    }
    let [how, d] = link(kept.at(-1)![0], it);
    if (how === "odd" && kept.length >= 2 && kept.at(-1)![1] !== "gap" && kept.at(-1)![0].rx < 2) {
      const [how2, d2] = link(kept.at(-2)![0], it);
      if (how2 === "chain") { // the one in between was the odd one out
        const x = kept.pop()![0];
        dropped.push([x.cycle, x.slot, x.tag, x.data, "counter disagrees with both neighbours"]);
        how = how2;
        d = d2;
      }
    }
    kept.push([it, how, d]);
  }
  const segs: Seg[] = [];
  for (const [it, how, d] of kept) {
    if (how !== "chain") segs.push({ items: [], rel: [], conflict: false, base: null });
    const s = segs.at(-1)!;
    s.rel.push(s.items.length ? s.rel.at(-1)! + d! : 0);
    s.items.push(it);
  }

  // Pin each segment: P of its first item ("base").
  for (const s of segs) {
    const bases = new Set<number | null>();
    s.items.forEach((it, a) => {
      if (it.kind === "s") bases.add(it.run * n + (it.next === NOTHING ? n : it.next) - s.rel[a]!);
    });
    for (let a = 0; a < s.items.length - 1; a++) {
      const x = s.items[a]!;
      const y = s.items[a + 1]!;
      if (y.run === x.run + 1 && x.kind === "p" && y.kind === "p") {
        // x is at most the last id of its picture, y at least id 0
        const d = s.rel[a + 1]! - s.rel[a]!;
        const edge = y.run * n;
        let cand: number | null = null;
        for (let p = edge - d; p < edge; p++) {
          if (mod64(p) === res(x)) {
            cand = p;
            break;
          }
        }
        bases.add(cand === null ? null : cand - s.rel[a]!);
      }
    }
    // Pins disagree, or a picture change that cannot be.
    s.conflict = bases.size > 1 || bases.has(null);
    s.base = s.conflict || !bases.size ? null : [...bases][0]!;
    if (s.base !== null) {
      for (let a = 0; a < s.items.length; a++) {
        const it = s.items[a]!;
        const id = s.base + s.rel[a]! - it.run * n;
        if (it.kind === "p" && !(id >= 0 && id < n)) {
          s.base = null;
          s.conflict = true;
          break;
        }
      }
    }
  }

  // A segment with no pin: squeeze between certain neighbours of the same
  // picture.
  const firstIds = (si: number): number[] => {
    const s = segs[si]!;
    const run = s.items[0]!.run;
    if (s.conflict || s.items.some((it) => it.run !== run || it.kind !== "p")) return [];
    let lo = 0;
    let hi = n - 1 - s.rel.at(-1)!;
    if (si && segs[si - 1]!.items.at(-1)!.run === run - 1 && follows[run]) {
      // the picture began after that message
      hi = Math.min(hi, s.items[0]!.o - segs[si - 1]!.items.at(-1)!.o);
    }
    for (let sj = si - 1; sj >= 0; sj--) { // nearest certain message before it, same picture
      const t = segs[sj]!;
      const last = t.items.at(-1)!;
      if (last.run !== run) break;
      if (t.base === null) continue;
      const gap = s.items[0]!.o - last.o;
      let p = t.base + t.rel.at(-1)! - run * n;
      p -= last.kind === "s" ? 1 : 0;
      lo = Math.max(lo, p);
      hi = Math.min(hi, p + gap + 1);
      break;
    }
    for (let sj = si + 1; sj < segs.length; sj++) { // nearest certain message after it
      const t = segs[sj]!;
      const first = t.items[0]!;
      if (first.run !== run) break;
      if (t.base === null) continue;
      const p = t.base - run * n;
      const gap = first.o - s.items.at(-1)!.o;
      hi = Math.min(hi, p - s.rel.at(-1)!);
      lo = Math.max(lo, p - gap - 1 - s.rel.at(-1)!);
      break;
    }
    const c0 = s.items[0]!.c;
    const out: number[] = [];
    for (let i = Math.max(lo, 0); i <= hi; i++) if (i % 64 === c0) out.push(i);
    return out;
  };

  let changed = true;
  const cands = new Map<number, number[]>();
  while (changed) {
    changed = false;
    segs.forEach((s, si) => {
      if (s.base === null && !s.conflict) {
        const c = firstIds(si);
        cands.set(si, c);
        if (c.length === 1) {
          s.base = s.items[0]!.run * n + c[0]!;
          changed = true;
        }
      }
    });
  }

  const out: (Run & { _o: [number, number] })[] = runs.map((run) => ({
    pic: run[0]!.pic, first_cycle: run[0]!.cycle, last_cycle: run.at(-1)!.cycle,
    msgs: [], ambiguous: [], status: [], dropped: [], unresolved: 0,
    _o: [run[0]!.o, run.at(-1)!.o],
  }));
  segs.forEach((s, si) => {
    s.items.forEach((it, a) => {
      const o = out[it.run]!;
      if (it.kind === "s") {
        o.status.push(it.st!);
      } else if (s.base !== null) {
        o.msgs.push({
          id: s.base + s.rel[a]! - it.run * n, data: it.data, receivers: it.rx,
          cycle: it.cycle, slot: it.slot,
        });
      }
    });
    if (s.base === null) {
      const pics = s.items.filter((it) => it.kind === "p");
      if (!pics.length) return;
      const o = out[pics[0]!.run]!;
      const c = s.conflict ? [] : cands.get(si) ?? [];
      if (c.length > 1) {
        o.ambiguous.push({
          msgs: s.items.map((it, a) => [s.rel[a]!, it.data, it.rx]),
          first_ids: c,
        });
      }
      o.unresolved += pics.length;
    }
  });
  // Two runs with the same picture bit and a silence longer than a whole
  // picture between them were kept apart above. They are the same picture
  // after all if a status A on each side carries the same picture number
  // (2 bits) and the silence is shorter than 3 pictures.
  const numbers = (o: Run) => new Set(
    o.status.filter((x) => x.kind === "A").map((x) => x.picture_number!));
  const merged: (Run & { _o: [number, number] })[] = [];
  for (const o of out) {
    const prev = merged.at(-1);
    const na = numbers(o);
    const np = prev ? numbers(prev) : null;
    if (prev && np && prev.pic === o.pic && na.size === 1 && np.size === 1
        && [...np][0] === [...na][0] && o._o[0] - prev._o[1] < 3 * full) {
      prev.msgs.push(...o.msgs);
      prev.ambiguous.push(...o.ambiguous);
      prev.status.push(...o.status);
      prev.unresolved += o.unresolved;
      prev.last_cycle = o.last_cycle;
      prev._o = [prev._o[0], o._o[1]];
    } else {
      merged.push(o);
    }
  }
  if (merged.length) merged[0]!.dropped = dropped;
  return merged.map(({ _o, ...run }) => run);
}

// ---------- ground: solving ----------

/** [message id, Data] */
type Eq = [number, number];

/** Elimination over GF(2) (arithmetic where 1 + 1 = 0). Each heard message
 * is one equation: XOR of its member symbols = its Data. A row is one
 * integer: member bits in the low K bits, the Data above them, so one XOR
 * combines both sides at once. */
class Solver {
  /** lowest member bit -> row */
  piv = new Map<bigint, bigint>();
  /** Two equations contradict each other. */
  bad = false;
  rows = 0;

  addRow(mask: bigint, value: number): void {
    let row = mask | (BigInt(value) << KB);
    this.rows++;
    while (row) {
      const low = row & -row;
      if (low >= TOP) { // no members left but Data is not 0
        this.bad = true;
        return;
      }
      const p = this.piv.get(low);
      if (p === undefined) {
        this.piv.set(low, row);
        return;
      }
      row ^= p;
    }
  }

  get complete(): boolean {
    return this.piv.size === K;
  }

  /** Every symbol, once all K are pinned down. */
  symbols(): number[] {
    const mm = TOP - 1n;
    const red = new Map<bigint, bigint>();
    for (let j = K - 1; j >= 0; j--) {
      const low = 1n << BigInt(j);
      let row = this.piv.get(low);
      if (row === undefined) continue;
      let rest = (row & mm) ^ low;
      while (rest) {
        const l2 = rest & -rest;
        const p = red.get(l2);
        if (p !== undefined) row ^= p;
        rest ^= l2;
      }
      red.set(low, row);
    }
    const out: number[] = [];
    for (let j = 0; j < K; j++) out.push(Number(red.get(1n << BigInt(j))! >> KB));
    return out;
  }
}

function solve(eqs: Eq[]): Solver {
  const s = new Solver();
  for (const [i, d] of eqs) s.addRow(memberMask(i), d);
  return s;
}

/** False messages per picture that `sift` will pin down exactly. */
const MAX_FALSE = 3;

/** Elimination that remembers who took part. `cleared` is the bit set of
 * the rows that sit in at least one check that agrees; `fails` the checks
 * that do not agree, each as the bit set of its rows. */
function checks(rows: Eq[], skip: bigint): { cleared: bigint; fails: bigint[] } {
  const dw = 32n;
  const piv = new Map<bigint, bigint>();
  let cleared = 0n;
  const fails: bigint[] = [];
  rows.forEach(([i, d], x) => {
    if ((skip >> BigInt(x)) & 1n) return;
    let row = memberMask(i) | (BigInt(d) << KB) | (1n << (KB + dw + BigInt(x)));
    let m: bigint;
    for (;;) {
      m = row & (TOP - 1n);
      if (!m) break;
      const low = m & -m;
      const pr = piv.get(low);
      if (pr === undefined) {
        piv.set(low, row);
        break;
      }
      row ^= pr;
    }
    if (m) return;
    if (((row >> KB) & ((1n << dw) - 1n)) === 0n) cleared |= row >> (KB + dw);
    else fails.push(row >> (KB + dw));
  });
  return { cleared, fails };
}

/** Find the false ones among the tentative messages.
 *
 * Every message that is a combination of earlier ones is a check: it
 * agrees with them or it does not, and the elimination knows exactly which
 * messages took part. A check that agrees clears everyone in it; confirmed
 * messages are clear from the start. Every check that fails holds at least
 * one false message. The smallest sets of not-cleared messages that touch
 * every failed check (up to MAX_FALSE messages) are the suspects; if no
 * such small set exists, the message in the most failed checks is taken,
 * and again, until every failed check is touched. Suspects are left out.
 * Null when cleared messages contradict each other. */
function sift(ceq: Eq[], tent: Eq[]): { kept: Eq[]; suspects: Eq[] } | null {
  const rows = [...ceq, ...tent];
  const nc = ceq.length;
  const sure = (1n << BigInt(nc)) - 1n;
  let out = 0n;
  for (let round = 0; round < 4; round++) {
    const c = checks(rows, out);
    if (!c.fails.length) break;
    const ok = c.cleared | sure;
    const fails = c.fails.map((f) => f & ~ok);
    if (!fails.every((f) => f !== 0n)) return null;
    const found: bigint[] = [];
    const hit = (chosen: bigint, depth: number): void => {
      const rest = fails.filter((f) => !(f & chosen));
      if (!rest.length) {
        found.push(chosen);
        return;
      }
      if (depth === 0 || found.length > 64) return;
      let f = rest[0]!;
      let x = 0n;
      while (f) {
        if (f & 1n) hit(chosen | (1n << x), depth - 1);
        f >>= 1n;
        x++;
      }
    };
    for (let size = 1; size <= MAX_FALSE; size++) {
      hit(0n, size);
      if (found.length) break;
    }
    let add = 0n;
    for (const f of found) add |= f;
    let rest = found.length ? [] : fails;
    while (rest.length) { // more than MAX_FALSE: take the busiest suspect, repeat
      const count = new Map<number, number>();
      for (let f of rest) {
        let x = 0;
        while (f) {
          if (f & 1n) count.set(x, (count.get(x) ?? 0) + 1);
          f >>= 1n;
          x++;
        }
      }
      let pick = -1;
      for (const x of [...count.keys()].sort((a, b) => a - b)) {
        if (pick < 0 || count.get(x)! > count.get(pick)!) pick = x;
      }
      add |= 1n << BigInt(pick);
      rest = rest.filter((f) => !((f >> BigInt(pick)) & 1n));
    }
    out |= add;
  }
  const kept: Eq[] = [];
  const suspects: Eq[] = [];
  for (let x = nc; x < rows.length; x++) {
    ((out >> BigInt(x)) & 1n ? suspects : kept).push(rows[x]!);
  }
  return { kept, suspects };
}

/** What became of one picture. */
export interface PictureResult {
  status: "complete" | "waiting" | "failed";
  text: string;
  /** Messages that count toward the picture so far. */
  heard: number;
  /** Single-receiver messages found to be false decodes: [id, Data]. */
  false: Eq[];
  notes: string[];
  /** Messages placed by trying their possible ids. */
  used_ambiguous: number;
  // Present once complete:
  symbols?: number[];
  quality?: number;
  exposure?: number;
  altitude?: number;
  data?: Uint8Array;
  /** Messages beyond the K that pin the file down. */
  spare?: number;
}

const byIdThenData = (a: Eq, b: Eq) => a[0] - b[0] || a[1] - b[1];

/** ONE picture with known ids.
 *
 * Messages heard by 2+ receivers ("confirmed") are used first, then
 * single-receiver ones ("tentative"). Tentative messages that contradict
 * the rest are found by `sift` and left out; those that disagree with the
 * finished picture are reported in `false`. No picture unless all K
 * symbols are pinned down and the file check passes; a picture that needs
 * tentative messages also needs at least one message more than the K that
 * pin it down, agreeing with it. */
export function decodePicture(
  msgs: { id: number; data: number; receivers: number }[],
): PictureResult {
  const conf = new Map<number, number>();
  let tent: Eq[] = [];
  const notes: string[] = [];
  const falseKeys = new Set<string>();
  const falses: Eq[] = [];
  const keyOf = (e: Eq) => `${e[0]},${e[1]}`;
  const seenTent = new Set<string>();
  for (const m of msgs) {
    if (!(m.id >= 0 && m.id <= MAX_ID)) continue;
    const key: Eq = [m.id, m.data];
    if (m.receivers >= 2) {
      if ((conf.get(m.id) ?? m.data) !== m.data) {
        notes.push(`two confirmed copies of message ${m.id} disagree`);
      }
      conf.set(m.id, m.data);
    } else if (!seenTent.has(keyOf(key))) {
      seenTent.add(keyOf(key));
      tent.push(key);
    }
  }
  tent = tent.filter((key) => { // a confirmed copy overrides a tentative one
    if (!conf.has(key[0])) return true;
    if (conf.get(key[0]) !== key[1]) {
      falseKeys.add(keyOf(key));
      falses.push(key);
    }
    return false;
  });
  tent.sort(byIdThenData);
  const ceq: Eq[] = [...conf.entries()].sort((a, b) => a[0] - b[0]);
  const out: PictureResult = {
    status: "waiting", text: "", false: falses, notes, used_ambiguous: 0,
    heard: conf.size + new Set(tent.map(([i]) => i)).size,
  };

  const finish = (solver: Solver): PictureResult => {
    const syms = solver.symbols();
    const f = parseFile(syms);
    for (const key of tent) {
      if (!falseKeys.has(keyOf(key)) && messageData(syms, key[0]) !== key[1]) {
        falseKeys.add(keyOf(key));
        falses.push(key);
        notes.push(`single-receiver message ${key[0]} (Data ${key[1]}) disagrees with the picture: a false decode`);
      }
    }
    Object.assign(out, {
      status: "complete", symbols: syms, quality: f.quality, exposure: f.exposure,
      altitude: f.altitude, data: f.data!, spare: solver.rows - K,
      text: `complete: ${solver.rows} messages used, file check passes`,
    });
    return out;
  };

  let s = solve(ceq);
  if (s.bad) {
    out.status = "failed";
    out.text = "confirmed messages contradict each other: no picture";
    return out;
  }
  if (s.complete) {
    const f = parseFile(s.symbols());
    if (!f.ok) {
      out.status = "failed";
      out.text = `confirmed messages complete but the file check fails (${f.why}): no picture`;
      return out;
    }
    return finish(s);
  }
  const sifted = sift(ceq, tent);
  if (sifted === null) {
    notes.push("messages that agree with others contradict each other: only confirmed messages counted");
  } else {
    const { kept, suspects } = sifted;
    if (suspects.length) {
      notes.push(`${suspects.length} single-receiver message(s) contradict the rest and are left out: ids ${
        suspects.slice(0, 12).map(([i]) => i).join(" ")}`);
    }
    const s2 = solve([...ceq, ...kept]);
    if (!s2.bad) {
      s = s2;
      if (s.complete && s.rows > K) {
        const f = parseFile(s.symbols());
        if (f.ok) return finish(s);
        notes.push(`all symbols pinned down but the file check fails (${f.why}): a false message is still among them`);
      }
    }
  }
  out.heard = s.rows;
  out.text = `${s.rows} of about ${NEEDED} messages heard: no picture yet`;
  return out;
}

const MAX_TRIES = 4096;
const SPARE_NEEDED = 2;

/** One run from `recover` to its picture, or to how far along it is.
 *
 * First the messages with certain ids only. If that is not enough and
 * some messages are ambiguous, every combination of their possible ids is
 * tried; one is accepted only if the file check passes, at least
 * SPARE_NEEDED further messages agree with it, and no other combination
 * also passes. */
export function decodeRun(run: Run): PictureResult {
  const out = decodePicture(run.msgs);
  out.used_ambiguous = 0;
  if (out.status !== "waiting" || !run.ambiguous.length) return out;
  const amb = run.ambiguous;
  let tries = 1;
  for (const a of amb) tries *= a.first_ids.length + 1;
  if (tries > MAX_TRIES) {
    out.notes.push(`too many possible ids to try (${tries})`);
    return out;
  }
  const base: Eq[] = [];
  const seen = new Set<string>();
  for (const m of run.msgs) {
    const key = `${m.id},${m.data}`;
    if (!seen.has(key)) {
      seen.add(key);
      base.push([m.id, m.data]);
    }
  }
  const winners = new Map<string, { symbols: number[]; used: number }>();
  const rec = (a: number, eqs: Eq[], used: number): void => {
    if (a === amb.length) {
      if (!used) return;
      const uniq = new Map<string, Eq>();
      for (const e of eqs) uniq.set(`${e[0]},${e[1]}`, e);
      const eq = [...uniq.values()].sort(byIdThenData);
      if (eq.length < K + SPARE_NEEDED) return;
      const s = solve(eq);
      if (s.bad || !s.complete) return;
      const syms = s.symbols();
      if (parseFile(syms).ok) {
        const key = syms.join(",");
        if (!winners.has(key)) winners.set(key, { symbols: syms, used });
      }
      return;
    }
    rec(a + 1, eqs, used); // leave this segment out
    for (const first of amb[a]!.first_ids) {
      rec(a + 1,
        [...eqs, ...amb[a]!.msgs.map(([rel, d]): Eq => [first + rel, d])],
        used + amb[a]!.msgs.length);
    }
  };
  rec(0, base, 0);
  if (winners.size === 1) {
    const { symbols, used } = [...winners.values()][0]!;
    const f = parseFile(symbols);
    Object.assign(out, {
      status: "complete", symbols, quality: f.quality, exposure: f.exposure,
      altitude: f.altitude, data: f.data!, used_ambiguous: used,
      text: `complete: file check passes; ${used} messages placed by trying their possible ids`,
    });
  } else if (winners.size > 1) {
    out.notes.push("more than one id placement passes the file check: no picture");
  }
  return out;
}

// ---------- the JPEG ----------

/** Picture data to a complete baseline JPEG file that any viewer opens:
 * the markers and tables the helper never sends put back around it. */
export function wrapJpeg(quality: number, data: Uint8Array): Uint8Array {
  const qt = qtable(quality);
  const out: number[] = [0xff, 0xd8];
  const seg = (marker: number, body: number[]) => {
    out.push(0xff, marker, ((body.length + 2) >> 8) & 0xff, (body.length + 2) & 0xff, ...body);
  };
  seg(0xdb, [0, ...ZIGZAG.map((z) => qt[z]!)]);
  seg(0xc0, [8, 0, SIZE, 0, SIZE, 1, 1, 0x11, 0]);
  seg(0xc4, [0x00, ...DC_BITS, ...DC_VALS]);
  seg(0xc4, [0x10, ...AC_BITS, ...AC_VALS]);
  seg(0xda, [1, 1, 0x00, 0, 63, 0]);
  for (const b of data) {
    out.push(b);
    if (b === 0xff) out.push(0x00);
  }
  out.push(0xff, 0xd9);
  return Uint8Array.from(out);
}
