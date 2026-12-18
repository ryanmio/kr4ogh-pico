/** The globe: the same flight on an actual sphere.
 *
 * MapLibre with its globe projection, hung with the same imagery, labels
 * and weather tiles as the flat Leaflet map -- they are all plain epsg3857
 * rasters, and a sphere is just a different place to drape them. What the
 * globe does not carry is the per-point detail: the metric-coloured spots,
 * their tooltips and the legend stay on the flat map, which is where a
 * reader leans in close. This view is for the other end of the story --
 * a lap of the planet that looks like one.
 *
 * Imported lazily, and only ever by the live view: maplibre is several
 * times Leaflet's size, and the flat map must never pay for it.
 */

import {
  addProtocol, Map as MapGL, Marker, NavigationControl, setWorkerUrl,
  type IControl,
} from "maplibre-gl";
import workerUrl from "maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url";

// MapLibre 6 ships its worker as a sibling file and finds it relative to
// its own import.meta.url -- which survives neither Vite's dev pre-bundle
// nor the production build. Hand it a URL Vite has actually built: ?worker
// bundles the worker with its imports, &url yields the address.
setWorkerUrl(workerUrl);
import "maplibre-gl/dist/maplibre-gl.css";
import type { StyleSpecification } from "@maplibre/maplibre-gl-style-spec";
import {
  fitRegion, flightLine, flightLineBetween, greatCircleLine, LABEL_URL, TILE_ATTRIBUTION, TILE_URL,
  unwrapLons, type Via,
} from "./basemap";
import { foldCredits } from "./credits";
import { dayMarks, FORECAST_ATTRIBUTION, type Forecast } from "./forecast";
import { fmtLocal } from "./format";
import { lastKnown, trailingGhosts, unwrapGhostLons, unwrapNear, waypoints } from "./ghosts";
import { esc, RECORD_PIN_SVG, WAKE_SUN_SVG } from "./render";
import { spoofRuns } from "./spoof";
import {
  buildWeatherToggle, cloudTiles, rainTiles, renderCloudTile,
  type WeatherLayer, type WeatherTiles,
} from "./weather";
import type { FlightMeta, GhostPoint, MapMark, OverlayTrack, TrackPoint } from "./types";

/** Infrared tiles come through this scheme: `pico-ir://<now>/{z}/{x}/{y}`.
 * MapLibre substitutes the tile coordinates into the template before the
 * request reaches the handler, which draws the tile with the same
 * renderCloudTile as the flat map's Leaflet layer and hands back a PNG. */
const IR_PROTOCOL = "pico-ir";

/** A blank tile, for where no satellite has anything. The flat map's
 * Leaflet layer leaves an empty square there; erroring here instead would
 * put a complaint in the console for every polar tile. */
let emptyTile: Promise<ArrayBuffer> | null = null;
function blankTile(): Promise<ArrayBuffer> {
  if (!emptyTile) {
    const c = new OffscreenCanvas(1, 1);
    // convertToBlob refuses a canvas that never had a context.
    c.getContext("2d");
    emptyTile = c.convertToBlob({ type: "image/png" })
      .then((b) => b.arrayBuffer());
  }
  return emptyTile;
}

addProtocol(IR_PROTOCOL, async (params) => {
  const m = /^pico-ir:\/\/(\d+)\/(\d+)\/(\d+)\/(\d+)$/.exec(params.url);
  if (!m) throw new Error(`bad infrared tile ${params.url}`);
  const { data } = await renderCloudTile(
    { z: Number(m[2]), x: Number(m[3]), y: Number(m[4]) }, Number(m[1]));
  if (!data) return { data: await blankTile() };
  const canvas = new OffscreenCanvas(data.width, data.height);
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2d context");
  ctx.putImageData(data, 0, 0);
  const blob = await canvas.convertToBlob({ type: "image/png" });
  return { data: await blob.arrayBuffer() };
});

const SPACE = "#050a14";

function baseStyle(): StyleSpecification {
  return {
    version: 8,
    projection: { type: "globe" },
    // The thin atmosphere is most of why the sphere reads as a planet. It
    // fades out as the reader closes in, where the globe itself hands over
    // to what is effectively a flat map.
    sky: {
      "sky-color": SPACE,
      "horizon-color": "#12203a",
      "fog-color": "#0b1020",
      "sky-horizon-blend": 0.7,
      "horizon-fog-blend": 0.6,
      "fog-ground-blend": 0.85,
      "atmosphere-blend": [
        "interpolate", ["linear"], ["zoom"], 0, 0.8, 5, 0.8, 7, 0,
      ],
    },
    sources: {
      basemap: {
        type: "raster", tiles: [TILE_URL], tileSize: 256, maxzoom: 17,
        attribution: TILE_ATTRIBUTION,
      },
      labels: {
        type: "raster", tiles: [LABEL_URL], tileSize: 256, maxzoom: 10,
      },
    },
    layers: [
      { id: "space", type: "background",
        paint: { "background-color": SPACE } },
      // The same knock-back the flat map applies with a CSS filter on the
      // basemap tiles, said in raster paint instead.
      { id: "basemap", type: "raster", source: "basemap",
        paint: { "raster-brightness-max": 0.82, "raster-saturation": -0.1 } },
      { id: "labels", type: "raster", source: "labels" },
    ],
  };
}

/** A longitude brought into [-180, 180). */
function wrapLon(lon: number): number {
  return ((((lon + 180) % 360) + 360) % 360) - 180;
}

/** How far from the main world a line may run. MapLibre's GeoJSON tiler
 * folds one world copy either side back onto the sphere and drops whatever
 * lies beyond: a track unwrapped through its second lap, past 540 degrees,
 * simply vanishes there. */
const TILER_LON_LIMIT = 540;

/** An unwrapped line cut into pieces the tiler keeps: each piece is shifted
 * by whole turns to start in the main world, and a new one begins, from
 * the point before, wherever the line would run out of reach. The pieces
 * share their seam points, so the line drawn is unbroken. */
function foldLine(coords: number[][]): number[][][] {
  const pieces: number[][][] = [];
  let piece: number[][] = [];
  let shift = 0;
  coords.forEach(([lon, lat], i) => {
    if (i === 0) shift = lon! - wrapLon(lon!);
    else if (Math.abs(lon! - shift) > TILER_LON_LIMIT) {
      const [pLon, pLat] = coords[i - 1]!;
      if (piece.length >= 2) pieces.push(piece);
      shift = pLon! - wrapLon(pLon!);
      piece = [[pLon! - shift, pLat!]];
    }
    piece.push([lon! - shift, lat!]);
  });
  if (piece.length >= 2) pieces.push(piece);
  return pieces;
}

/** Bring every GeoJSON source in the style within the tiler's reach: points
 * wrapped into the main world, lines folded (foldLine). Positions are
 * worked out unwrapped, so a line is continuous through the date line and
 * every lap; this is the last step before MapLibre sees them. */
function foldWorlds(style: StyleSpecification): void {
  for (const src of Object.values(style.sources)) {
    if (src.type !== "geojson" || typeof src.data !== "object") continue;
    const f = src.data as GeoJSON.Feature;
    const g = f.geometry;
    if (g.type === "Point") {
      g.coordinates = [wrapLon(g.coordinates[0]!), g.coordinates[1]!];
    } else if (g.type === "MultiPoint") {
      g.coordinates = g.coordinates.map(([lon, lat]) => [wrapLon(lon!), lat!]);
    } else if (g.type === "LineString" || g.type === "MultiLineString") {
      const lines = g.type === "LineString" ? [g.coordinates] : g.coordinates;
      f.geometry = { type: "MultiLineString", coordinates: lines.flatMap(foldLine) };
    }
  }
}

/** A marker's position, wrapped into the main world. */
function at(lon: number, lat: number): [number, number] {
  return [wrapLon(lon), lat];
}

/** Every position the globe draws, unwrapped, with the balloon last. */
interface Positions {
  lons: number[];
  ghostLons: number[];
  /** The ghosts the track is routed through (lib/ghosts.ts, waypoints),
   * placed for flightLine. */
  via: Via[];
  /** Where the balloon was last heard, or null with nothing to show. */
  here: { lon: number; lat: number; coarse: boolean } | null;
  /** All latitudes and longitudes, balloon last: fitRegion's contract. */
  fitLats: number[];
  fitLons: number[];
}

function positions(track: TrackPoint[], ghosts: GhostPoint[], way: GhostPoint[]): Positions {
  const lons = unwrapLons(track);
  const ghostLons = unwrapGhostLons(track, lons, ghosts);
  const wayLons = unwrapGhostLons(track, lons, way);
  const via = way.map((g, i) => ({ utc: g.utc, lat: g.lat, lon: wayLons[i]! }));
  const known = lastKnown(track, ghosts);
  const tail = trailingGhosts(track, ghosts);
  const here = !known ? null : known.coarse
    ? { lon: ghostLons[ghostLons.length - 1]!, lat: known.lat, coarse: true }
    : { lon: lons[lons.length - 1]!, lat: known.lat, coarse: false };
  // Whichever kind of report is newest goes last; the other list first.
  const pts = tail.length
    ? [...track.map((p, i) => [p.lat, lons[i]!]), ...ghosts.map((g, i) => [g.lat, ghostLons[i]!])]
    : [...ghosts.map((g, i) => [g.lat, ghostLons[i]!]), ...track.map((p, i) => [p.lat, lons[i]!])];
  return {
    lons, ghostLons, via, here,
    fitLats: pts.map((p) => p[0]!), fitLons: pts.map((p) => p[1]!),
  };
}

/** The spoofed fixes where the GPS put them, and the dashed detour out to
 * them from the true track and back, as on the flat map. Under the track,
 * so the true path and the beacon stay on top where the detour leaves
 * them. */
function addSpoofed(
  style: StyleSpecification, track: TrackPoint[], pos: Positions,
  spoofed: TrackPoint[],
): void {
  const lons = unwrapGhostLons(track, pos.lons, spoofed);
  const at = new Map(spoofed.map((p, i) => [p, [lons[i]!, p.lat]]));
  const lines = spoofRuns(track, spoofed).map((run) => greatCircleLine([
    ...(run.before !== null ? [[pos.lons[run.before]!, track[run.before]!.lat]] : []),
    ...run.fixes.map((p) => at.get(p)!),
    ...(run.after !== null ? [[pos.lons[run.after]!, track[run.after]!.lat]] : []),
  ])).filter((l) => l.length >= 2);
  style.sources.spoofLine = {
    type: "geojson",
    data: {
      type: "Feature", properties: {},
      geometry: { type: "MultiLineString", coordinates: lines },
    },
  };
  style.sources.spoofed = {
    type: "geojson",
    data: {
      type: "Feature", properties: {},
      geometry: { type: "MultiPoint", coordinates: [...at.values()] },
    },
  };
  const layers: StyleSpecification["layers"] = [
    { id: "spoof-casing", type: "line", source: "spoofLine",
      paint: { "line-color": "#0b1020", "line-width": 5, "line-opacity": 0.4 } },
    { id: "spoof-line", type: "line", source: "spoofLine",
      paint: {
        "line-color": SPOOF_COLOR, "line-width": 1.8, "line-opacity": 0.85,
        "line-dasharray": [1, 3.5],
      } },
    { id: "spoofed", type: "circle", source: "spoofed",
      paint: {
        "circle-radius": 5, "circle-color": "#0b1020", "circle-opacity": 0.6,
        "circle-stroke-color": SPOOF_COLOR, "circle-stroke-width": 2,
      } },
  ];
  const under = style.layers.findIndex((l) => l.id === "track-casing");
  style.layers.splice(under >= 0 ? under : style.layers.length, 0, ...layers);
}

/** The flat map's rose: the one thing on the map that is not true. */
const SPOOF_COLOR = "#fb7185";

/** The launch dot, the cased track line, the ghosts with their dashed
 * tail, and the newest report, as style sources and layers. Same colours
 * and weights as the flat map, and the same dark casing, for the same
 * reason: over imagery or weather a lone thin grey line vanishes.
 *
 * With days picked (`focus`) the line, the ghosts and the tail are cut to
 * them as on the flat map (see MapOptions.focus there). */
function addTrack(
  style: StyleSpecification, meta: FlightMeta, track: TrackPoint[],
  ghosts: GhostPoint[], pos: Positions, focus: [number, number] | null,
): void {
  const { lons, ghostLons, here } = pos;
  const reachesNow = !focus || focus[1] === track.length - 1;
  // The ghosts heard during the days picked, or after them when they run
  // up to now; the one the balloon is on stays whatever is picked.
  const keep = ghosts.map((g, i) => !focus ||
    (here?.coarse && i === ghosts.length - 1) ||
    (g.utc >= track[focus[0]]!.utc && (reachesNow || g.utc <= track[focus[1]]!.utc)));
  if (meta.launch_lat != null && meta.launch_lon != null) {
    style.sources.launch = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: { type: "Point", coordinates: [meta.launch_lon, meta.launch_lat] },
      },
    };
    style.layers.push({
      id: "launch", type: "circle", source: "launch",
      paint: {
        "circle-radius": 8, "circle-color": "#0b1020",
        "circle-stroke-color": "#e2e8f0", "circle-stroke-width": 2,
      },
    });
  }
  if (!here) return;
  if (ghosts.length) {
    // Hollow and dim, under the track, as on the flat map.
    style.sources.ghosts = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: {
          type: "MultiPoint",
          coordinates: ghosts.flatMap((g, i) => keep[i] ? [[ghostLons[i]!, g.lat]] : []),
        },
      },
    };
    style.layers.push({
      id: "ghosts", type: "circle", source: "ghosts",
      paint: {
        "circle-radius": 3.5, "circle-color": "#0b1020", "circle-opacity": 0.45,
        "circle-stroke-color": "#e2e8f0", "circle-stroke-width": 1.2,
        "circle-stroke-opacity": 0.8,
      },
    });
  }
  if (track.length) {
    style.sources.flight = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: {
          type: "LineString",
          coordinates: focus
            ? flightLineBetween(track, lons, pos.via, focus[0], focus[1])
            : flightLine(track, lons, pos.via),
        },
      },
    };
    style.layers.push(
      { id: "track-casing", type: "line", source: "flight",
        paint: { "line-color": "#0b1020", "line-width": 7, "line-opacity": 0.5 } },
      { id: "track", type: "line", source: "flight",
        paint: { "line-color": "#e2e8f0", "line-width": 2.6, "line-opacity": 0.9 } },
    );
  }
  // The dashed tail from the last fix out along the ghosts heard since,
  // for the reason the flat map gives: a square is not a fix.
  const tail = reachesNow ? trailingGhosts(track, ghosts) : [];
  if (tail.length) {
    const from = ghosts.length - tail.length;
    const coords = [
      ...(track.length ? [[lons[lons.length - 1]!, track[track.length - 1]!.lat]] : []),
      ...tail.map((g, i) => [ghostLons[from + i]!, g.lat]),
    ];
    style.sources.tail = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: { type: "LineString", coordinates: greatCircleLine(coords) },
      },
    };
    style.layers.push(
      { id: "tail-casing", type: "line", source: "tail",
        paint: { "line-color": "#0b1020", "line-width": 6, "line-opacity": 0.4 } },
      { id: "tail", type: "line", source: "tail",
        paint: {
          "line-color": "#e2e8f0", "line-width": 2, "line-opacity": 0.8,
          "line-dasharray": [2, 3.5],
        } },
    );
  }
  if (here.coarse) {
    // The square the balloon is somewhere in.
    style.sources.square = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: {
          type: "LineString",
          coordinates: [
            [here.lon - 1, here.lat - 0.5], [here.lon + 1, here.lat - 0.5],
            [here.lon + 1, here.lat + 0.5], [here.lon - 1, here.lat + 0.5],
            [here.lon - 1, here.lat - 0.5],
          ],
        },
      },
    };
    style.layers.push({
      id: "square", type: "line", source: "square",
      paint: {
        "line-color": "#e2e8f0", "line-width": 1, "line-opacity": 0.5,
        "line-dasharray": [2, 3],
      },
    });
  }
  style.sources.here = {
    type: "geojson",
    data: {
      type: "Feature", properties: {},
      geometry: { type: "Point", coordinates: [here.lon, here.lat] },
    },
  };
  // A solid dot for the newest report; the pulsing ring rides on top as a
  // DOM marker, since only the DOM can animate. Unlike the flat map there
  // is no metric-coloured point underneath to keep visible, so the dot is
  // filled with the track's own colour -- or, on a ghost, drawn as the
  // ghost it is, hollow and at a spot's size.
  style.layers.push({
    id: "here", type: "circle", source: "here",
    paint: here.coarse
      ? {
        "circle-radius": 6, "circle-color": "#0b1020", "circle-opacity": 0.45,
        "circle-stroke-color": "#e2e8f0", "circle-stroke-width": 1.2,
        "circle-stroke-opacity": 0.8,
      }
      : {
        "circle-radius": 6, "circle-color": "#e2e8f0",
        "circle-stroke-color": "#0b1020", "circle-stroke-width": 1.5,
      },
  });
}

/** Another flight's line and dashed tail in the overlay grey, under the
 * featured flight's layers. Its beacon is a DOM marker, added by the
 * caller, since only the DOM animates. */
function addOverlay(
  style: StyleSpecification, o: OverlayTrack, pos: Positions, n: number,
): void {
  const { lons, ghostLons, here } = pos;
  if (!here) return;
  if (o.track.length) {
    style.sources[`overlay-${n}`] = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: {
          type: "LineString",
          coordinates: flightLine(o.track, lons, pos.via),
        },
      },
    };
    style.layers.push(
      { id: `overlay-${n}-casing`, type: "line", source: `overlay-${n}`,
        paint: { "line-color": "#0b1020", "line-width": 5, "line-opacity": 0.35 } },
      { id: `overlay-${n}`, type: "line", source: `overlay-${n}`,
        paint: { "line-color": OVERLAY_COLOR, "line-width": 2, "line-opacity": 0.75 } },
    );
  }
  const tail = trailingGhosts(o.track, o.ghosts);
  if (tail.length) {
    const from = o.ghosts.length - tail.length;
    style.sources[`overlay-${n}-tail`] = {
      type: "geojson",
      data: {
        type: "Feature", properties: {},
        geometry: {
          type: "LineString",
          coordinates: greatCircleLine([
            ...(o.track.length ? [[lons[lons.length - 1]!, o.track[o.track.length - 1]!.lat]] : []),
            ...tail.map((g, i) => [ghostLons[from + i]!, g.lat]),
          ]),
        },
      },
    };
    style.layers.push({
      id: `overlay-${n}-tail`, type: "line", source: `overlay-${n}-tail`,
      paint: {
        "line-color": OVERLAY_COLOR, "line-width": 1.6, "line-opacity": 0.7,
        "line-dasharray": [2, 3.5],
      },
    });
  }
  style.sources[`overlay-${n}-here`] = {
    type: "geojson",
    data: {
      type: "Feature", properties: {},
      geometry: { type: "Point", coordinates: [here.lon, here.lat] },
    },
  };
  style.layers.push({
    id: `overlay-${n}-here`, type: "circle", source: `overlay-${n}-here`,
    paint: {
      "circle-radius": 4.5, "circle-color": OVERLAY_COLOR,
      "circle-stroke-color": "#0b1020", "circle-stroke-width": 1.5,
    },
  });
}

const OVERLAY_COLOR = "#94a3b8";

/** The forecast's lavender, as on the flat map: not the track, not an
 * overlay, not a colour off the altitude ramp. */
const FORECAST_COLOR = "#c4b5fd";

/** The predicted path unwrapped on from the balloon's own longitude, as
 * [lon, lat] pairs in MapLibre's order. */
function forecastCoords(f: Forecast, fromLon: number): [number, number][] {
  let ref = fromLon;
  return f.points.map((p) => {
    const lon = unwrapNear(p.lon, ref);
    ref = lon;
    return [lon, p.lat];
  });
}

/** The forecast as the flat map draws it: dotted from the last full fix on
 * the track's dark casing, with a dot each day. Pushed after the track's
 * layers so it sits over the weather with them. */
function addForecast(
  style: StyleSpecification, f: Forecast, coords: [number, number][],
): void {
  style.sources.forecast = {
    type: "geojson",
    attribution: FORECAST_ATTRIBUTION,
    data: {
      type: "Feature", properties: {},
      geometry: { type: "LineString", coordinates: coords },
    },
  };
  style.layers.push(
    { id: "forecast-casing", type: "line", source: "forecast",
      paint: { "line-color": "#0b1020", "line-width": 5, "line-opacity": 0.35 } },
    { id: "forecast", type: "line", source: "forecast",
      layout: { "line-cap": "round" },
      paint: {
        "line-color": FORECAST_COLOR, "line-width": 2.2, "line-opacity": 0.9,
        "line-dasharray": [0.1, 3],
      } },
  );
  const marks = dayMarks(f)
    .map((m) => coords[f.points.indexOf(m.point)])
    .filter((c): c is [number, number] => !!c);
  if (!marks.length) return;
  style.sources["forecast-days"] = {
    type: "geojson",
    data: {
      type: "Feature", properties: {},
      geometry: { type: "MultiPoint", coordinates: marks },
    },
  };
  style.layers.push({
    id: "forecast-days", type: "circle", source: "forecast-days",
    paint: {
      "circle-radius": 3.5, "circle-color": FORECAST_COLOR,
      "circle-stroke-color": "#0b1020", "circle-stroke-width": 1.5,
    },
  });
}

/** Open on the flat map's framing: the whole track plus room around the
 * balloon, or a wide view around the balloon once the track is too wide to
 * fit (fitRegion, shared numbers). */
function aimCamera(
  map: MapGL, meta: FlightMeta, pos: Positions, overlaid: boolean,
  focused = false, roomBelow = 0,
): void {
  if (!pos.here) {
    if (meta.launch_lat != null && meta.launch_lon != null) {
      map.jumpTo({ center: [meta.launch_lon, meta.launch_lat], zoom: 4 });
    } else {
      map.jumpTo({ center: [-40, 25], zoom: 1 });
    }
    return;
  }
  const r = fitRegion(pos.fitLats, pos.fitLons, focused);
  // The same box a whole number of turns over, so it starts in the main
  // world the folded lines are drawn in.
  const turn = r.west - wrapLon(r.west);
  r.west -= turn;
  r.east -= turn;
  map.fitBounds(
    [[r.west, Math.max(r.south, -85)], [r.east, Math.min(r.north, 85)]],
    {
      duration: 0,
      // A young flight is a dot; fitting it exactly would mean opening on a
      // wall of imagery with no planet in sight. A picked day is held
      // further out still, as on the flat map.
      maxZoom: focused ? 6 : 9,
      // In the full-page view the card column floats over the left edge and
      // the header over the top, so the fit leaves them room.
      padding: overlaid
        ? { top: 64, left: 330, bottom: 24 + roomBelow, right: 24 }
        : { top: 24, left: 24, bottom: 24, right: 24 },
    },
  );
}

export interface GlobeWeather {
  /** Layer to start on, so a rebuilt globe comes back the way it went away. */
  initial: WeatherLayer;
  /** Called on every change, for the caller to remember across rebuilds. */
  onChange(layer: WeatherLayer): void;
  /** Render the switch into this element instead of the globe's corner. */
  into?: HTMLElement;
}

export interface GlobeOpts {
  /** True when the card column and header float over the map, so the fit
   * leaves them room. */
  overlaid?: boolean;
  weather?: GlobeWeather;
  /** Slots heard without telemetry, drawn as ghosts beside the track. */
  ghosts?: GhostPoint[];
  /** The few of those the track is routed through, as on the flat map. */
  waypoints?: GhostPoint[];
  /** Fixes whose GPS was spoofed, drawn where the GPS said, as on the flat
   * map. */
  spoofed?: TrackPoint[];
  /** Other flights drawn under this one, as on the flat map. */
  overlays?: OverlayTrack[];
  /** Called with the flight_id when a reader clicks an overlaid flight's
   * line, beacon or name, as on the flat map. */
  onOverlayClick?: (flightId: string) => void;
  /** The predicted path ahead of the balloon, as on the flat map. */
  forecast?: Forecast | null;
  /** Where records were set, a star and a label each, as on the flat map. */
  marks?: MapMark[];
  /** The days being read, as on the flat map: first and last index of
   * their fixes. The globe has no spots to pick out; it turns to face that
   * stretch and draws the line along it alone. */
  focus?: [number, number] | null;
  /** Height of whatever floats over the bottom of the globe, as on the
   * flat map. */
  focusRoomBelow?: number;
}

export interface GlobeHandle {
  remove(): void;
  /** Ease the camera to a point, [lon, lat], at a zoom. */
  flyTo(center: [number, number], zoom: number): void;
  getCamera(): {
    center: [number, number]; zoom: number; bearing: number; pitch: number;
  };
  setCamera(cam: ReturnType<GlobeHandle["getCamera"]>): void;
  /** Fires on reader-initiated movement only, never on the camera being
   * aimed by code -- the same contract the flat map's caller relies on. */
  onInteract(fn: () => void): void;
  /** Put a caller-built control in the globe's bottom-left corner. */
  addCorner(el: HTMLElement): void;
}

function cornerWrap(el: HTMLElement): IControl {
  const wrap = document.createElement("div");
  wrap.className = "maplibregl-ctrl";
  wrap.appendChild(el);
  return { onAdd: () => wrap, onRemove: () => wrap.remove() };
}

/** The same weather switch as the flat map, applying the same products as
 * raster sources: radar as published, infrared through the tile protocol
 * above. State handling mirrors addWeatherControl, and for the same
 * reasons: tiles arrive asynchronously, and by then the reader may have
 * switched again or the globe may be gone. */
function addGlobeWeather(map: MapGL, opts: GlobeWeather): void {
  const WEATHER_ID = "weather";
  const clouds = cloudTiles();
  let current = opts.initial;
  let generation = 0;
  let dead = false;
  map.on("remove", () => { dead = true; });
  // Adding a source before the style has loaded throws; every apply waits
  // behind this gate, which is already open from the second one on.
  const ready = new Promise<void>((res) => map.on("load", () => res()));

  const toggle = buildWeatherToggle({
    initial: current,
    onSelect: (next) => {
      current = next;
      opts.onChange(next);
      void apply();
    },
  });
  if (opts.into) opts.into.appendChild(toggle);
  else map.addControl(cornerWrap(toggle), "bottom-left");

  async function apply(): Promise<void> {
    const token = ++generation;
    await ready;
    if (dead || token !== generation) return;
    if (map.getLayer(WEATHER_ID)) map.removeLayer(WEATHER_ID);
    if (map.getSource(WEATHER_ID)) map.removeSource(WEATHER_ID);
    if (current === "off") return;
    const t: WeatherTiles | null = current === "rain"
      ? await rainTiles()
      : { ...clouds, url: `${IR_PROTOCOL}://${clouds.now}/{z}/{x}/{y}` };
    if (!t || dead || token !== generation) return;
    map.addSource(WEATHER_ID, {
      type: "raster", tiles: [t.url], tileSize: 256,
      maxzoom: t.maxNativeZoom, attribution: t.attribution,
    });
    // Over the labels, under the track -- the flat map's stacking.
    const beforeId = ["launch", "overlay-0-casing", "overlay-0", "overlay-0-tail",
      "overlay-0-here", "ghosts", "track-casing", "tail-casing", "here"]
      .find((id) => map.getLayer(id));
    map.addLayer(
      { id: WEATHER_ID, type: "raster", source: WEATHER_ID,
        paint: { "raster-opacity": t.opacity } },
      beforeId,
    );
  }

  if (current !== "off") void apply();
}

/** Draw the globe and return a handle for the caller that re-renders. Can
 * throw where WebGL is refused; the caller falls back to the flat map. */
export function renderGlobe(
  el: HTMLElement, meta: FlightMeta, track: TrackPoint[],
  opts: GlobeOpts = {},
): GlobeHandle {
  el.classList.add("fv-map-fill", "fv-globe");
  const ghosts = opts.ghosts ?? [];
  const pos = positions(track, ghosts, opts.waypoints ?? []);
  const style = baseStyle();
  const overlays = (opts.overlays ?? [])
    .map((o) => ({ o, pos: positions(o.track, o.ghosts, waypoints(o.track, o.ghosts, o.spoofed)) }))
    .filter((x) => x.pos.here);
  overlays.forEach((x, n) => addOverlay(style, x.o, x.pos, n));
  const focus = opts.focus && track.length ? opts.focus : null;
  addTrack(style, meta, track, ghosts, pos, focus);
  // Only the detours that leave and rejoin the stretch picked.
  const spoofed = (opts.spoofed ?? []).filter((p) => !focus ||
    (p.utc > track[focus[0]]!.utc && p.utc < track[focus[1]]!.utc));
  if (spoofed.length) addSpoofed(style, track, pos, spoofed);
  // From the last full fix, where the prediction starts, not a newer ghost.
  const fc = opts.forecast && pos.lons.length
    ? forecastCoords(opts.forecast, pos.lons.at(-1)!) : [];
  if (fc.length) addForecast(style, opts.forecast!, fc);
  // Where a sleeping balloon is expected back (lib/wake.ts): the flat map's
  // small sun, placed beside the line, as a DOM marker below.
  const w = fc.length ? opts.forecast!.wake : null;
  const wakeAt: [number, number] | null = w && fc[w.index]
    ? [unwrapNear(w.point.lon, fc[w.index]![0]), w.point.lat] : null;
  // The fit covers the overlays too, this flight's balloon still last. Not
  // the forecast: the opening view is the flight, as on the flat map.
  const fit: Positions = focus
    ? {
      ...pos,
      fitLats: track.slice(focus[0], focus[1] + 1).map((p) => p.lat),
      fitLons: pos.lons.slice(focus[0], focus[1] + 1),
    }
    : {
      ...pos,
      fitLats: [...overlays.flatMap((x) => x.pos.fitLats), ...pos.fitLats],
      fitLons: [...overlays.flatMap((x) => x.pos.fitLons), ...pos.fitLons],
      here: pos.here ?? overlays.at(-1)?.pos.here ?? null,
    };

  foldWorlds(style);
  const map = new MapGL({
    container: el,
    style,
    attributionControl: { compact: false },
  });
  // A tile hiccup (a weather source down, a labels tile missing) otherwise
  // lands in console.error, which the browser check would count as ours.
  map.on("error", (e) => console.warn("globe:", e.error?.message ?? e.error));
  map.addControl(
    new NavigationControl({ showCompass: false }), "top-right");
  const credits = foldCredits(el.querySelector<HTMLElement>(".maplibregl-ctrl-attrib"));
  if (credits) map.on("click", credits.close);

  aimCamera(map, meta, fit, !!opts.overlaid, !!focus,
    focus ? opts.focusRoomBelow ?? 0 : 0);

  const onOverlayClick = opts.onOverlayClick;
  overlays.forEach((x, n) => {
    const id = x.o.meta.flight_id;
    const icon = document.createElement("div");
    icon.className = "last-pos-icon";
    icon.style.width = icon.style.height = "22px";
    const still = x.o.meta.status === "closed" ? " last-pos-still" : "";
    icon.innerHTML = `<span class="last-pos-pulse last-pos-pulse-overlay${still}"></span>` +
      `<span class="overlay-label${onOverlayClick ? " overlay-label-link" : ""}" ` +
      `style="position:absolute;left:28px;top:3px">${id.replace(/[<>&]/g, "")}</span>`;
    new Marker({ element: icon })
      .setLngLat(at(x.pos.here!.lon, x.pos.here!.lat))
      .addTo(map);
    if (!onOverlayClick) return;
    icon.title = `${x.o.meta.callsign} ${id} · click to open`;
    icon.addEventListener("click", (e) => {
      e.stopPropagation();
      onOverlayClick(id);
    });
    // The line and its dashed tail switch too, with a pointer to say so.
    for (const layer of [`overlay-${n}`, `overlay-${n}-tail`, `overlay-${n}-here`]) {
      if (!map.getLayer(layer)) continue;
      map.on("click", layer, () => onOverlayClick(id));
      map.on("mouseenter", layer, () => { map.getCanvas().style.cursor = "pointer"; });
      map.on("mouseleave", layer, () => { map.getCanvas().style.cursor = ""; });
    }
  });

  // Record pins: the flat map's stars, as DOM markers with the label laid
  // beside the star the way an overlay's name is beside its beacon.
  for (const m of opts.marks ?? []) {
    const size = m.focus ? 30 : 20;
    const el = document.createElement("div");
    el.className = "record-pin-icon";
    el.style.width = el.style.height = `${size}px`;
    el.innerHTML =
      `<span class="record-pin${m.focus ? " record-pin-focus" : ""}">${RECORD_PIN_SVG}</span>` +
      `<span class="overlay-label record-label${m.focus ? " record-label-focus" : ""}" ` +
      `style="position:absolute;left:${size + 4}px;top:${size / 2 - 9}px">${esc(m.label)}</span>`;
    new Marker({ element: el }).setLngLat(at(m.lon, m.lat)).addTo(map);
  }

  if (w && wakeAt) {
    const el = document.createElement("div");
    el.className = "wake-sun-icon";
    el.style.width = el.style.height = "14px";
    el.title = `Expected wake ~${fmtLocal(w.point.utc)}`;
    el.innerHTML = `<span class="wake-sun">${WAKE_SUN_SVG}</span>`;
    new Marker({ element: el }).setLngLat(at(...wakeAt)).addTo(map);
  }

  if (pos.here) {
    // The pulsing "you are here", same CSS as the flat map's.
    const icon = document.createElement("div");
    icon.className = "last-pos-icon";
    icon.style.width = icon.style.height = "22px";
    icon.innerHTML = `<span class="last-pos-pulse${
      meta.status === "closed" ? " last-pos-still" : ""}"></span>`;
    new Marker({ element: icon })
      .setLngLat(at(pos.here.lon, pos.here.lat))
      .addTo(map);
  }

  if (opts.weather) addGlobeWeather(map, opts.weather);

  const interactFns: (() => void)[] = [];
  const interact = () => { for (const f of interactFns) f(); };
  // originalEvent separates a reader's drag, pinch or scroll from the
  // camera being aimed by code; the zoom buttons ease the camera with no
  // originalEvent, so they are listened to directly.
  map.on("movestart", (e) => { if (e.originalEvent) interact(); });
  el.querySelector(".maplibregl-ctrl-zoom-in")
    ?.parentElement?.addEventListener("click", interact);

  return {
    remove: () => {
      map.remove();
      el.classList.remove("fv-map-fill", "fv-globe");
    },
    getCamera: () => {
      const c = map.getCenter();
      return {
        center: [c.lng, c.lat], zoom: map.getZoom(),
        bearing: map.getBearing(), pitch: map.getPitch(),
      };
    },
    setCamera: (cam) => map.jumpTo(cam),
    flyTo: (center, zoom) => map.flyTo({ center, zoom, duration: 1200 }),
    onInteract: (fn) => { interactFns.push(fn); },
    addCorner: (ctl) => { map.addControl(cornerWrap(ctl), "bottom-left"); },
  };
}
