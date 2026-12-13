/** The camera, as the flight page uses it: the rows held for the flight,
 * the view decoded from them, and the pictures as addresses an <img> can
 * show.
 *
 * This is the door to everything under lib/camera/ that needs the decoder,
 * and the page opens it with a dynamic import, only for a flight whose
 * flights.toml entry has `camera`. A page showing any other flight never
 * downloads a line of it.
 *
 * The rows are the only state. The view is decoded from them again
 * whenever they change (a whole flight takes a few tens of milliseconds,
 * see dev/camera-check.ts), so there is no second copy of anything to
 * keep in step.
 */
import { channel20m, type Channel } from "../wspr/channels";
import { mergeRows, refreshRows, type CameraFlight } from "./fetch";
import { rowTime, type CameraRow } from "./messages";
import { cameraView, type CameraPicture, type CameraView } from "./view";

export { cameraCard } from "./card";
export {
  cameraPanelHtml, cameraPanelInfo, cameraPanelTitle, pickedPicture,
} from "./panel";
export type { CameraPicture, CameraView };

export interface CameraState {
  /** Grouped camera-slot spots, oldest first. */
  rows: CameraRow[];
  /** Null until wspr.live has answered once. */
  view: CameraView | null;
  /** The last ask failed; the rows are what was held before it. */
  error: boolean;
  /** Set when the rows are the dev server's simulation: its credit line. */
  demoCredit: string | null;
}

export const EMPTY: CameraState = { rows: [], view: null, error: false, demoCredit: null };

/** Bring a flight's camera state up to date from wspr.live. Returns the
 * same object when nothing changed, so the caller can tell whether there
 * is anything to redraw. A closed flight is asked once: its messages are
 * all there will ever be. */
export async function refreshCamera(
  flight: CameraFlight & { status: string }, held: CameraState,
): Promise<CameraState> {
  const ended = flight.status === "closed";
  if (ended && held.view && !held.error) return held;
  const r = await refreshRows(flight, held.rows);
  if (r.error) return held.error ? held : { ...held, error: true };
  if (!r.changed && held.view && !held.error) return held;
  return {
    rows: r.rows, error: false, demoCredit: null,
    view: cameraView(r.rows, channel20m(flight.channel), { now: Date.now(), ended }),
  };
}

interface DemoFile {
  credit: string;
  channel: number;
  rows: (string | number)[][];
}

/** A simulated camera flight, for looking at the panel before there is a
 * real one. The file is written by the camera repository from its
 * reference encoder and a real flight's loss record; its times are moved
 * so that its last message was heard a few minutes ago, in whole cycles,
 * which keeps every message in its slot. Dev server only: the caller
 * guards it with import.meta.env.DEV, so the file is not in a build. */
export function demoState(file: DemoFile, now = Date.now()): CameraState {
  const ch: Channel = channel20m(file.channel);
  const raw = file.rows.map(([time, tx_sign, tx_loc, power, receivers, snr]) => ({
    time: String(time), tx_sign: String(tx_sign), tx_loc: String(tx_loc),
    power: Number(power), receivers: Number(receivers), snr: Number(snr),
  }));
  const cycle = 10 * 60_000;
  const shift = Math.floor((now - 4 * 60_000 - rowTime(raw.at(-1)!.time)) / cycle) * cycle;
  const rows = mergeRows([], raw.map((r) => ({
    ...r, time: new Date(rowTime(r.time) + shift).toISOString().slice(0, 19).replace("T", " "),
  })));
  return {
    rows, error: false, demoCredit: file.credit,
    view: cameraView(rows, ch, { now, ended: false }),
  };
}

// ---------- pictures as addresses ----------

const urls = new Map<string, string>();

/** An object URL for a complete picture's JPEG, made once per picture and
 * kept: the panel re-renders on every refresh and must not mint a new one
 * each time. */
export function pictureUrl(p: CameraPicture): string | null {
  if (!p.jpeg) return null;
  const key = `${p.key}:${p.jpeg.length}`;
  let url = urls.get(key);
  if (!url) {
    url = URL.createObjectURL(new Blob([p.jpeg as BlobPart], { type: "image/jpeg" }));
    urls.set(key, url);
  }
  return url;
}
