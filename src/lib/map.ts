/** Leaflet track map. Points are colored by a selectable metric (altitude by
 * default); longitudes are unwrapped so a Pacific crossing draws as one
 * continuous line instead of jumping across the antimeridian.
 *
 * The map is a treadmill: pan east for ever and the world comes round
 * again, and no meridian is ever on screen twice. Leaflet repeats the tiles
 * across copies of the world by itself and, with worldCopyJump, snaps a
 * drag that crosses the seam back to the home copy. It never repeats the
 * vectors or markers, so everything drawn here is drawn once per copy the
 * reader can reach (worldCopies): a lap that crosses the seam then arrives
 * at a launch site with the launch dot on it, and the snap is invisible
 * because the copy that was on screen is replaced by an identical one. */

import L from "leaflet";
import "leaflet/dist/leaflet.css";
import {
  fitRegion, flightLine, flightLineBetween, greatCircleLine, LABEL_URL, TILE_ATTRIBUTION, TILE_URL,
  unwrapLons,
} from "./basemap";
import { foldCredits } from "./credits";
import { dayMarks, FORECAST_ATTRIBUTION, type Forecast } from "./forecast";
import { fmtLocal, isInferred } from "./format";
import { lastKnown, trailingGhosts, unwrapGhostLons, unwrapNear, waypoints } from "./ghosts";
import { METRICS, rampColor, rampGradient, type MetricKey } from "./metrics";
import { esc, INFERRED_LABEL, RECORD_PIN_SVG, WAKE_SUN_SVG } from "./render";
import { speedText } from "./speed";
import { pressureAltitudeM, spoofRuns } from "./spoof";
import { altitude as fmtAltitude, temperature as fmtTemperature, type Units } from "./units";
import type { FlightMeta, GhostPoint, MapMark, OverlayTrack, TrackPoint } from "./types";

export interface MapOptions {
  units?: Units;
  /** Slots heard without telemetry, drawn as ghosts beside the track. */
  ghosts?: GhostPoint[];
  /** The few of those the track is routed through (lib/ghosts.ts,
   * waypoints), worked out by the caller, which knows the spoofed fixes
   * the rule needs whether or not they are being drawn. */
  waypoints?: GhostPoint[];
  /** Fixes whose GPS was spoofed, drawn where the GPS said they were, off
   * the track. Only passed when the reader asked for them; see
   * lib/spoof.ts. */
  spoofed?: TrackPoint[];
  /** Other flights drawn under this one for comparison: a dimmer line and
   * a named beacon each, nothing else. See lib/overlay.ts. */
  overlays?: OverlayTrack[];
  /** Called with the flight_id when a reader clicks an overlaid flight's
   * line, beacon or name: the live view switches to that flight. */
  onOverlayClick?: (flightId: string) => void;
  /** The predicted path ahead of the balloon, drawn dotted from the newest
   * report. See lib/forecast.ts. */
  forecast?: Forecast | null;
  /** Where records were set, a star and a label each. See lib/records.ts. */
  marks?: MapMark[];
  /** What the spots are colored by. */
  metric?: MetricKey;
  /** "fit" sizes the box to the track (article-style pages); "fill" leaves
   * the box alone because CSS already makes it fill its space (the live
   * full-page view). */
  sizing?: "fit" | "fill";
  /** Render the legend into this element instead of a map corner. The
   * desktop live view lines it up in the top bar with the other controls. */
  legendInto?: HTMLElement;
  /** The days being read (lib/days.ts), as the first and last index of
   * their fixes in the track. The view is fitted to that stretch, only its
   * spots are drawn, and the colours and the legend run over its values
   * alone, as the chart's own axis does. The line is cut to that stretch
   * too, and the ghosts to the ones heard during it: after a few laps of
   * the globe the whole line crosses the same oceans again and again, and
   * the days asked for were lost in it. The launch, the balloon now and
   * the forecast stay, as the two ends of the story and what comes next. */
  focus?: [number, number] | null;
  /** Height in pixels of whatever floats over the bottom of the map (the
   * open panel), so a focused stretch is not fitted in underneath it. */
  focusRoomBelow?: number;
}

/** The view: the whole track, plus room around where the balloon is now.
 * The numbers live in basemap.ts so the globe opens on the same framing. */
function fitBoundsFor(latlngs: L.LatLng[], picked = false): L.LatLngBounds {
  const r = fitRegion(latlngs.map((p) => p.lat), latlngs.map((p) => p.lng), picked);
  return L.latLngBounds(L.latLng(r.south, r.west), L.latLng(r.north, r.east));
}

/** Phones get a square map at most.
 *
 * A flight that has not spread out yet asks for a tall box, and on a portrait
 * phone the viewport ceiling below is most of the screen: the map alone fills
 * it and the numbers are a scroll away. A square is the widest box that still
 * leaves the stats in reach, and it costs nothing on a track this shape --
 * the fit is on longitude, so the extra height was slack anyway. */
const NARROW_PX = 700;

/** Size the map box to the view it has to show ("fit" pages only). A float
 * that has wrapped the globe several times is fitted on longitude, so its
 * height is pinned to the world's own height at that zoom: any taller and
 * the extra is empty space off the top and bottom of the map. A flight still
 * near its launch point is the other way round and gets a tall box.
 *
 * It takes the fitted bounds rather than the raw track so that the padding
 * and the room around the balloon are counted once, here and in the fit, and
 * cannot drift apart. */
function fitHeightToBounds(el: HTMLElement, fitted: L.LatLngBounds): void {
  const worldsWide = (fitted.getEast() - fitted.getWest()) / 360;
  const width = el.clientWidth || 900;
  const worldHeightPx = width / Math.max(worldsWide, 1e-6);
  // Ceiling keeps the stat strip under the map within reach of the first screen.
  const narrow = window.innerWidth < NARROW_PX;
  const ceiling = narrow
    ? Math.min(width, window.innerHeight * 0.62)
    : window.innerHeight * 0.62;
  // The floor has to stay under the ceiling, or a very narrow screen would be
  // forced taller than square by the floor itself.
  const floor = narrow ? Math.min(240, ceiling) : 300;
  el.style.height =
    `${Math.round(Math.max(floor, Math.min(ceiling, worldHeightPx)))}px`;
}

/** Draw the track and return the Leaflet map, so a caller that re-renders
 * can dispose of it with map.remove(). Leaflet stamps the container with a
 * _leaflet_id and refuses to initialise it twice, so simply emptying the
 * element and calling this again throws "Map container is already
 * initialized" and leaves a blank box. */
export function renderMap(
  el: HTMLElement, meta: FlightMeta, track: TrackPoint[],
  opts: MapOptions = {},
): L.Map {
  const units = opts.units ?? "metric";
  const metric = METRICS[opts.metric ?? "altitude"];
  const fill = opts.sizing === "fill";
  const ghosts = opts.ghosts ?? [];
  const focus = opts.focus && track.length ? opts.focus : null;
  // A detour off the line has to start and end on it: with days picked,
  // only the ones between the stretch's first fix and its last.
  const spoofed = (opts.spoofed ?? []).filter((p) => !focus ||
    (p.utc > track[focus[0]]!.utc && p.utc < track[focus[1]]!.utc));

  const geo = geometry(track, ghosts, opts.waypoints ?? [], focus);
  const { latlngs, line, ghostLatlngs, tailLatlngs, here, hereLatlng, lons: allLons } = geo;
  // Placed beside the track the way ghosts are, so a spoof past the
  // antimeridian lands next to the line rather than a world away.
  const spoofLons = unwrapGhostLons(track, latlngs.map((ll) => ll.lng), spoofed);
  const spoofLatlngs = spoofed.map((p, i) => L.latLng(p.lat, spoofLons[i]!));
  // Overlaid flights are fitted too, with this flight's balloon still last
  // (fitRegion's contract), so a comparison opens with both in view.
  const overlays = (opts.overlays ?? [])
    .map((o) => ({ ...o, geo: geometry(o.track, o.ghosts, waypoints(o.track, o.ghosts, o.spoofed)) }))
    .filter((o) => o.geo.hereLatlng);
  // The forecast runs on from the last full fix, which is where it was
  // predicted from (a newer ghost is only a grid square), unwrapped point
  // by point from that fix's longitude so a line over the antimeridian
  // stays one line. It is left out of the fit: the opening view is the
  // flight and where the balloon is now, and a long prediction would pull
  // it off towards somewhere the balloon has not been. Panning reaches it.
  const fc = opts.forecast && latlngs.length
    ? forecastLatlngs(opts.forecast, latlngs.at(-1)!.lng) : [];
  const inFocus = (i: number) => !focus || (i >= focus[0] && i <= focus[1]);
  const fitPts = focus
    ? latlngs.slice(focus[0], focus[1] + 1)
    : [...overlays.flatMap((o) => o.geo.fitPts), ...geo.fitPts];
  // Worked out before the map exists, because on "fit" pages the box has to
  // be the right height before Leaflet measures it. Brought home to the
  // copy of the world around longitude zero, where a drag keeps the view:
  // a track that has passed the antimeridian is centred a world away in
  // its own coordinates, and opening there would mean the first drag
  // jumps a world (invisibly, but it also costs a copy of everything).
  const fitted = fitPts.length > 0 ? homeCopy(fitBoundsFor(fitPts, !!focus)) : null;
  if (fitted && !fill) fitHeightToBounds(el, fitted);
  // Every longitude anything is drawn at, for the copies of the world.
  const everyLon = [
    ...allLons, ...overlays.flatMap((o) => o.geo.lons), ...fc.map((p) => p.lng),
    ...spoofLons,
  ];
  const worlds = worldCopies(everyLon);

  const map = L.map(el, {
    preferCanvas: true,
    // Replaced below by a continuous handler; see smoothWheelZoom.
    scrollWheelZoom: false,
    // A drag across the seam snaps back to the home copy; see worldCopies.
    worldCopyJump: true,
    // In the full-page view the top corners are under the floating header,
    // so the zoom control moves to the right edge below it.
    zoomControl: !fill,
    attributionControl: true,
    // Fractional zoom, so a fitted track fills the box exactly instead of
    // snapping to the next zoom out and leaving slack around the world.
    zoomSnap: 0,
    maxBoundsViscosity: 1,
  });
  smoothWheelZoom(map);
  keepTooltipsInSight(map);
  if (fill) L.control.zoom({ position: "topright" }).addTo(map);
  // No "Leaflet" credit: the library asks for none, and it is the one that
  // pushed the phone's credits onto a second line.
  map.attributionControl.setPrefix(false);
  if (fill) {
    const credits = foldCredits(map.attributionControl.getContainer());
    if (credits) {
      // A press on the (i) is not a press on the map under it.
      L.DomEvent.disableClickPropagation(credits.button);
      map.on("click", credits.close);
    }
  }
  // Classed so CSS can treat the basemap, the labels and a weather layer
  // differently; see global.css.
  L.tileLayer(TILE_URL, {
    attribution: TILE_ATTRIBUTION, maxZoom: 17, className: "basemap-tiles",
  }).addTo(map);
  L.tileLayer(LABEL_URL, {
    maxZoom: 17, maxNativeZoom: 10, className: "label-tiles",
  }).addTo(map);

  if (meta.launch_lat != null && meta.launch_lon != null) {
    const launch = L.latLng(meta.launch_lat, meta.launch_lon);
    worlds.add(map, (at) => L.circleMarker(at(launch), {
      radius: 8, color: "#e2e8f0", weight: 2, fillColor: "#0b1020",
      fillOpacity: 1,
    }).bindTooltip(`Launch${meta.launch_utc ? " · " + fmtLocal(meta.launch_utc) : ""}`));
  }

  if (!fitted) {
    if (meta.launch_lat != null && meta.launch_lon != null) {
      map.setView([meta.launch_lat, meta.launch_lon], 6);
    } else {
      map.setView([25, -40], 2);
    }
    return map;
  }

  // Under everything of this flight's: context, not the subject.
  for (const o of overlays) drawOverlay(map, worlds, o.meta, o.geo, opts.onOverlayClick);

  if (opts.marks?.length) {
    // A pin sits on the line it belongs to: at that flight's own unwrapped
    // longitude for the fix, which past the antimeridian is a world away
    // from the raw one. A flight not on the map is unwrapped beside this one.
    const ref = hereLatlng?.lng ?? overlays[0]?.geo.hereLatlng?.lng ?? 0;
    drawMarks(map, worlds, opts.marks, (m) => {
      const o = overlays.find((x) => x.meta.flight_id === m.flight_id);
      const own = m.flight_id === meta.flight_id
        ? { track, latlngs }
        : o ? { track: o.track, latlngs: o.geo.latlngs } : null;
      const i = own ? own.track.findIndex((p) => p.utc === m.utc) : -1;
      return i >= 0 ? own!.latlngs[i]! : L.latLng(m.lat, unwrapNear(m.lon, ref));
    });
  }

  if (!hereLatlng || !here) {
    // Nothing of this flight's to draw yet; the overlays are the view.
    map.fitBounds(fitted);
    return map;
  }

  // A dark casing under a light line: over satellite imagery, and over a
  // weather layer, a single thin grey line vanishes. The casing separates
  // the path from whatever is beneath it.
  worlds.add(map, (at) => L.polyline(line.map(at), { color: "#0b1020", weight: 7, opacity: 0.5 }));
  worlds.add(map, (at) => L.polyline(line.map(at), { color: "#e2e8f0", weight: 2.6, opacity: 0.9 }));
  // The tail is dashed and never joins the line: a grid square is a claim
  // of where the balloon was to within 80 km, and the solid line is a claim
  // of 4. From the last fix out to the newest ghost, or ghost to ghost when
  // no fix has been decoded at all yet.
  // Not when the days picked end before the newest fix: it would be a
  // dashed line from nowhere on the map.
  const reachesNow = !focus || focus[1] === track.length - 1;
  if (tailLatlngs.length && reachesNow) {
    const tailLine = arc([...(latlngs.length ? [latlngs.at(-1)!] : []), ...tailLatlngs]);
    worlds.add(map, (at) =>
      L.polyline(tailLine.map(at), { color: "#0b1020", weight: 6, opacity: 0.4 }));
    worlds.add(map, (at) => L.polyline(tailLine.map(at), {
      color: "#e2e8f0", weight: 2, opacity: 0.8, dashArray: "4 7",
    }));
  }
  // The square the balloon is somewhere in, when a ghost is the newest
  // report: the beacon alone would claim a precision the report lacks.
  if (here.coarse) {
    worlds.add(map, (at) => L.rectangle(
      L.latLngBounds(
        at(L.latLng(hereLatlng.lat - 0.5, hereLatlng.lng - 1)),
        at(L.latLng(hereLatlng.lat + 0.5, hereLatlng.lng + 1)),
      ),
      { color: "#e2e8f0", weight: 1, opacity: 0.5, dashArray: "3 5", fill: false,
        interactive: false },
    ));
  }

  if (spoofed.length) drawSpoofed(map, worlds, track, latlngs, spoofed, spoofLatlngs, units);

  if (fc.length) drawForecast(map, worlds, opts.forecast!, fc);

  // The polylines above carry the track (the days picked, with focus); the
  // per-point spots are drawn separately, and redrawn at each zoom -- see
  // drawSpots.
  const raws = track.filter((_, i) => inFocus(i)).map((p) => metric.raw(p));
  const lo = raws.length ? Math.min(...raws) : 0;
  const hi = raws.length ? Math.max(...raws) : 0;
  const spots = L.layerGroup().addTo(map);

  /** Draw the spots for the current zoom, dropping any that would land on
   * top of one already drawn.
   *
   * Zoomed out, a week of ten-minute fixes falls inside a few pixels. Drawing
   * them all stacks each dot's translucent casing over its neighbours' fill,
   * and forty of those compound into a dark colourless mass -- the colour is
   * still there, buried under the outlines. Spacing them by their own width
   * keeps every dot's fill visible, and none of the detail is lost: the line
   * underneath still carries the whole path, and zooming in brings the rest
   * of the spots back as fast as there is room for them.
   *
   * The spots shrink as they thin, so the world view is a line with beads on
   * it rather than a widely spaced string of discs.
   *
   * The launch and the newest fix are always drawn. They are the two ends of
   * the story, and the newest one has the pulse ring around it.
   *
   * `step` is the one thing that still drops a fix, and only past a few
   * thousand of them: a lap of the globe is months of ten-minute reports and
   * the canvas has to redraw every one of them on every pan. Below that
   * ceiling -- which is every flight so far -- every fix is on the map. */
  const step = Math.max(1, Math.ceil(track.length / SPOT_CEILING));
  // A ghost heard during the days picked, or after them when they run up
  // to now (the tail). By time, since a ghost has no index in the track.
  const ghostInFocus = (g: GhostPoint) => !focus ||
    (g.utc >= track[focus[0]]!.utc && (reachesNow || g.utc <= track[focus[1]]!.utc));
  const drawSpots = () => {
    spots.clearLayers();
    // The two ends keep their full size at every zoom: they are the launch
    // and the balloon, and the pulse ring is drawn around the second one.
    const radius = spotRadiusFor(map.getZoom());
    // By index, so each spot is drawn at the line's unwrapped longitude:
    // past the antimeridian the raw one is a world away from the line.
    const first = focus ? focus[0] : 0;
    const last = focus ? focus[1] : track.length - 1;
    const shown = track.flatMap((p, i) =>
      inFocus(i) && (i === first || i === last || i % step === 0)
        ? [{ p, latlng: latlngs[i]! }] : []);
    const sizeOf = (p: TrackPoint) =>
      p === shown[0]!.p || p === shown[shown.length - 1]!.p ? SPOT_RADIUS : radius;
    // Once per copy of the world. The copies never overlap, so the order
    // of the passes below only matters within one.
    for (const at of worlds.into) {
      // Ghosts go under everything: hollow, dim, a little smaller than a
      // spot, and never thinned -- there are only ever a handful. The one
      // the beacon sits on keeps a spot's full size, the way the two ends
      // of the track do.
      ghosts.forEach((g, i) => {
        const isHere = here.coarse && i === ghosts.length - 1;
        if (!isHere && !ghostInFocus(g)) return;
        L.circleMarker(at(ghostLatlngs[i]!), {
          radius: isHere ? SPOT_RADIUS : Math.max(GHOST_MIN_RADIUS, radius - 1.5),
          color: GHOST_STROKE, weight: 1.2, opacity: 0.8,
          fillColor: SPOT_OUTLINE, fillOpacity: 0.45,
        }).bindTooltip(ghostTooltip(g, units)).addTo(spots);
      });

      // Outlines first, all of them, then the fills. Drawn per spot instead,
      // each outline lands on its neighbours' fill wherever fixes overlap, and
      // forty of them compound into the dark colourless mass that made a slow
      // stretch of the flight unreadable. In two passes the outlines merge
      // into one silhouette around the run and the fills cover the inside of
      // it, so an outline is only ever seen where there is something to
      // outline: around the group, and around a spot standing on its own.
      for (const { p, latlng } of shown) {
        L.circleMarker(at(latlng), {
          radius: sizeOf(p) + SPOT_OUTLINE_PX,
          stroke: false,
          fillColor: SPOT_OUTLINE,
          fillOpacity: 1,
          interactive: false,
        }).addTo(spots);
      }
      for (const { p, latlng } of shown) {
        const raw = metric.raw(p);
        const color = rampColor(metric.ramp, hi > lo ? (raw - lo) / (hi - lo) : 0.5);
        // An inferred fix is a ring in the metric's colour round a dark
        // centre, where a confirmed one is a solid dot: the value still
        // reads, and so does that the pairing was across receivers.
        const inferred = isInferred(p);
        L.circleMarker(at(latlng), inferred
          ? {
            radius: sizeOf(p) - INFERRED_RING_PX / 2, color, weight: INFERRED_RING_PX,
            opacity: 1, fillColor: SPOT_OUTLINE, fillOpacity: 1,
          }
          : { radius: sizeOf(p), stroke: false, fillColor: color, fillOpacity: 1 },
        ).bindTooltip(
          `${fmtLocal(p.utc)}<br>${fmtAltitude(p.altitude_m, units).text}` +
          ` · ${speedText(p, units)} · ${p.voltage_v.toFixed(2)} V` +
          (inferred ? `<br>telemetry fix, ${INFERRED_LABEL} pairing` : ""),
        ).addTo(spots);
      }
    }
  };

  // The most recent position gets a pulsing ring (a DOM icon, since the
  // canvas renderer cannot animate). It is hollow on purpose: the
  // metric-coloured dot for this same fix is underneath and has to stay
  // readable, or the newest point is the one point whose value you cannot
  // see.
  worlds.add(map, (at) => L.marker(at(hereLatlng), {
    icon: L.divIcon({
      className: "last-pos-icon",
      html: `<span class="last-pos-pulse${meta.status === "closed" ? " last-pos-still" : ""}"></span>`,
      iconSize: [22, 22],
    }),
    keyboard: false,
    interactive: false,
  }));

  // In the full-page view the card column floats over the map's left edge
  // and the header over its top, so the fit leaves them room; otherwise the
  // launch end of the track starts life hidden under the cards. On a narrow
  // screen the cards are below the map, not over it, so no room is needed.
  const overlaid = fill && el.clientWidth >= 900;
  // A day's stretch can be a few kilometres; it is not zoomed in on past
  // the point where the map still shows what part of the world it is.
  const roomBelow = focus ? opts.focusRoomBelow ?? 0 : 0;
  map.fitBounds(fitted!, {
    ...(overlaid
      ? { paddingTopLeft: [330, 64], paddingBottomRight: [24, 24 + roomBelow] }
      : {}),
    ...(focus ? { maxZoom: 7 } : {}),
  });
  if (!fill) coverBoxWithWorld(map, el, fitted!);

  // Keep the world covering the box at every zoom and pan: no zooming out
  // past the point where the world is shorter or narrower than the box,
  // and no panning off the top or bottom of it. Otherwise both leave bare
  // strips, and a world narrower than the box would put the same meridian
  // on screen twice. Longitude is left free: the treadmill has no ends.
  map.setMinZoom(Math.log2(Math.max(el.clientWidth, el.clientHeight) / 256));
  // Now that the map is at its fitted zoom, the spots know how far apart
  // they land on screen. Every zoom after this one re-thins them.
  drawSpots();
  map.on("zoomend", drawSpots);
  map.setMaxBounds(L.latLngBounds(
    L.latLng(-85, -FREE_LON), L.latLng(85, FREE_LON),
  ));

  // The legend names the metric the spots are colored by. The desktop live
  // view hands in a slot in its top bar; a phone drops it to the bottom
  // edge, where it does not stack halfway down a short map; article-style
  // pages keep their old corner.
  const legendDiv = L.DomUtil.create("div", "map-legend");
  legendDiv.innerHTML =
    `<span class="map-legend-name">${metric.label}</span>` +
    `<span>${metric.fmt(lo, units)}</span>` +
    `<span class="map-legend-bar" style="background:${rampGradient(metric.ramp)}"></span>` +
    `<span>${metric.fmt(hi, units)}</span>`;
  if (opts.legendInto) {
    opts.legendInto.appendChild(legendDiv);
  } else {
    const legend = new L.Control({
      position: fill ? "bottomleft" : "bottomright",
    });
    legend.onAdd = () => legendDiv;
    legend.addTo(map);
  }
  return map;
}

/** A ghost's tooltip: when and where it was heard, and the cycle's sensor
 * reading when there was one. A ghost the inferred tier made for a sensor
 * reading has no Regular of its own; its square is the one the Regulars
 * either side agreed on, and it says so. */
function ghostTooltip(g: GhostPoint, units: Units): string {
  const where = g.grid_source === "neighbours"
    ? `in ${g.grid4}, the square heard either side`
    : `heard in ${g.grid4} by ${g.rx_station_count} station${
      g.rx_station_count === 1 ? "" : "s"}`;
  const reading = g.pressure_hpa !== undefined
    ? `<br>sensor ${g.pressure_hpa} hPa · ${
      fmtTemperature(g.board_temp_c!, units).text} board · ${g.humidity_pct} % RH` +
      (g.sensor_tier === "inferred" ? ` · ${INFERRED_LABEL}` : "")
    : "";
  return `${fmtLocal(g.utc)}<br>${where} · no telemetry${reading}`;
}

/** Everything drawn for one flight, in map coordinates: the track and the
 * ghosts with longitudes unwrapped, the dashed tail of ghosts newer than
 * the last fix, and where the balloon was last heard. */
interface Geometry {
  latlngs: L.LatLng[];
  /** The line drawn through the fixes, bent across the nights, and through
   * the ghosts a silence is routed by: flightLine. */
  line: L.LatLng[];
  ghostLatlngs: L.LatLng[];
  /** The ghosts newer than the last fix, in order. */
  tailLatlngs: L.LatLng[];
  here: ReturnType<typeof lastKnown>;
  hereLatlng: L.LatLng | undefined;
  /** Every unwrapped longitude, for the copies of the world. */
  lons: number[];
  /** Every position with the balloon last: fitRegion's contract. */
  fitPts: L.LatLng[];
}

/** `focus` (the days being read, as in MapOptions) cuts the line down to
 * that stretch; everything else here is still the whole flight's. */
function geometry(
  track: TrackPoint[], ghosts: GhostPoint[], way: GhostPoint[],
  focus: [number, number] | null = null,
): Geometry {
  const lons = unwrapLons(track);
  const latlngs = track.map((p, i) => L.latLng(p.lat, lons[i]!));
  const ghostLons = unwrapGhostLons(track, lons, ghosts);
  const wayLons = unwrapGhostLons(track, lons, way);
  const via = way.map((g, i) => ({ utc: g.utc, lat: g.lat, lon: wayLons[i]! }));
  const line = (focus
    ? flightLineBetween(track, lons, via, focus[0], focus[1])
    : flightLine(track, lons, via)).map(([lng, lat]) => L.latLng(lat!, lng!));
  const ghostLatlngs = ghosts.map((g, i) => L.latLng(g.lat, ghostLons[i]!));
  // Ghosts newer than the last fix: the balloon has been heard along them
  // since it last sent telemetry, so they are the end of the story, drawn
  // as a dashed tail with the beacon on the last of them.
  const tail = trailingGhosts(track, ghosts);
  const tailLatlngs = ghostLatlngs.slice(ghosts.length - tail.length);
  const here = lastKnown(track, ghosts);
  const hereLatlng = tail.length ? tailLatlngs.at(-1)! : latlngs.at(-1);
  // A ghost off the side of the track must not sit off screen either.
  const fitPts = hereLatlng
    ? [...latlngs, ...ghostLatlngs].filter((ll) => ll !== hereLatlng).concat(hereLatlng)
    : [];
  return {
    latlngs, line, ghostLatlngs, tailLatlngs, here, hereLatlng,
    lons: [...lons, ...ghostLons], fitPts,
  };
}

/** A line through the points along the great circles between them, for
 * the dashed tail; see greatCircleLine. */
function arc(latlngs: L.LatLng[]): L.LatLng[] {
  return greatCircleLine(latlngs.map((ll) => [ll.lng, ll.lat]))
    .map(([lng, lat]) => L.latLng(lat!, lng!));
}

/** Another flight on this map: its line and its dashed tail in a quieter
 * grey, and a beacon with the flight's name on it. No spots, no square, no
 * ghosts -- those are the detail of the flight being read, and a second
 * set would be noise over the first. */
function drawOverlay(
  map: L.Map, worlds: Worlds, meta: FlightMeta, geo: Geometry,
  onClick?: (flightId: string) => void,
): void {
  const { latlngs, line, tailLatlngs, here, hereLatlng } = geo;
  if (!here || !hereLatlng) return;
  // Everything of this overlay's is a way to switch to it; the cursor and
  // the tooltip say so.
  const clickable = !!onClick;
  const hint = clickable ? " · click to open" : "";
  const wire = (layer: L.Layer) => {
    if (!onClick) return layer;
    layer.on("click", (e) => {
      L.DomEvent.stopPropagation(e);
      onClick(meta.flight_id);
    });
    return layer;
  };
  if (line.length) {
    worlds.add(map, (at) => L.polyline(line.map(at), {
      color: SPOT_OUTLINE, weight: 5, opacity: 0.35, interactive: false,
    }));
    worlds.add(map, (at) => wire(L.polyline(line.map(at), {
      color: OVERLAY_COLOR, weight: 2, opacity: 0.75,
      interactive: clickable, bubblingMouseEvents: false,
    })).bindTooltip(`${meta.callsign} ${meta.flight_id}${hint}`, { sticky: true }));
  }
  if (tailLatlngs.length) {
    const tailLine = arc([...(latlngs.length ? [latlngs.at(-1)!] : []), ...tailLatlngs]);
    worlds.add(map, (at) => wire(L.polyline(tailLine.map(at), {
      color: OVERLAY_COLOR, weight: 1.6, opacity: 0.7, dashArray: "4 7",
      interactive: clickable, bubblingMouseEvents: false,
    })).bindTooltip(`${meta.callsign} ${meta.flight_id}${hint}`, { sticky: true }));
  }
  worlds.add(map, (at) => wire(L.circleMarker(at(hereLatlng), {
    radius: 4.5, color: SPOT_OUTLINE, weight: 1.5, fillColor: OVERLAY_COLOR,
    fillOpacity: 1, bubblingMouseEvents: false,
  })).bindTooltip(
    `${meta.callsign} ${meta.flight_id} · ${fmtLocal(here.utc)}` +
    (here.coarse ? " · grid square only" : "") + hint,
  ));
  worlds.add(map, (at) => {
    const beacon = L.marker(at(hereLatlng), {
      icon: L.divIcon({
        className: "last-pos-icon",
        html: `<span class="last-pos-pulse last-pos-pulse-overlay${
          meta.status === "closed" ? " last-pos-still" : ""}"></span>`,
        iconSize: [22, 22],
      }),
      keyboard: false,
      interactive: false,
    }).bindTooltip(meta.flight_id, {
      permanent: true, direction: "right", offset: [14, 0],
      className: "overlay-label" + (clickable ? " overlay-label-link" : ""),
      interactive: clickable,
    });
    if (onClick) {
      beacon.getTooltip()?.on("click", (e) => {
        L.DomEvent.stopPropagation(e);
        onClick(meta.flight_id);
      });
    }
    return beacon;
  });
}

/** Record pins (lib/records.ts): a star at the fix where a record was set,
 * with the record on a label beside it, the way an overlay's beacon carries
 * its name. The focused one is larger and its label names the flight. DOM
 * markers, so they ride over the canvas and are never buried under the
 * spots; not interactive, so the spot beneath still answers a hover. */
function drawMarks(
  map: L.Map, worlds: Worlds, marks: MapMark[], placeOf: (m: MapMark) => L.LatLng,
): void {
  for (const m of marks) {
    const size = m.focus ? 30 : 20;
    const place = placeOf(m);
    worlds.add(map, (at) => L.marker(at(place), {
      icon: L.divIcon({
        className: "record-pin-icon",
        html: `<span class="record-pin${m.focus ? " record-pin-focus" : ""}">${RECORD_PIN_SVG}</span>`,
        iconSize: [size, size],
      }),
      keyboard: false,
      interactive: false,
      zIndexOffset: m.focus ? 2000 : 1000,
    }).bindTooltip(esc(m.label), {
      permanent: true, direction: "right", offset: [size / 2 + 3, 0],
      className: `overlay-label record-label${m.focus ? " record-label-focus" : ""}`,
      interactive: false,
    }));
  }
}

/** An overlaid flight's grey: the ghosts' ring colour knocked back, so it
 * sits under the featured flight's white line without competing. */
const OVERLAY_COLOR = "#94a3b8";

/** The forecast's own colour: a lavender that is neither the track's white,
 * the overlays' grey, nor anything on the altitude ramp (blue, cyan,
 * yellow), so a dotted line in it reads as a guess and never as a report. */
const FORECAST_COLOR = "#c4b5fd";

function forecastLatlngs(f: Forecast, fromLon: number): L.LatLng[] {
  let ref = fromLon;
  return f.points.map((p) => {
    const lon = unwrapNear(p.lon, ref);
    ref = lon;
    return L.latLng(p.lat, lon);
  });
}

/** The predicted path ahead of the balloon: a dotted line from the last
 * full fix (the predictor's first point), on the same dark casing as the track, with a mark each day so
 * the line has a scale. Under the spots, over the weather. */
function drawForecast(
  map: L.Map, worlds: Worlds, f: Forecast, line: L.LatLng[],
): void {
  worlds.add(map, (at) => L.polyline(line.map(at), {
    color: SPOT_OUTLINE, weight: 5, opacity: 0.35, interactive: false,
  }));
  worlds.add(map, (at) => {
    const path = L.polyline(line.map(at), {
      color: FORECAST_COLOR, weight: 2.2, opacity: 0.9,
      dashArray: "1 7", lineCap: "round",
      attribution: FORECAST_ATTRIBUTION,
    });
    // The tooltip says when the balloon is predicted where the pointer is.
    // Registered before bindTooltip, so the text is set before Leaflet
    // opens or moves the tooltip on the same event.
    path.on("mouseover mousemove click", (e) => {
      const at = (e as L.LeafletMouseEvent).latlng;
      const i = nearestVertex(map, path.getLatLngs() as L.LatLng[], at);
      path.setTooltipContent(pathText(f.points[i]!.utc));
    });
    return path.bindTooltip(pathText(f.from.utc), { sticky: true });
  });
  if (f.wake && line[f.wake.index]) {
    const w = f.wake;
    const place = L.latLng(w.point.lat, unwrapNear(w.point.lon, line[w.index]!.lng));
    worlds.add(map, (at) => L.marker(at(place), {
      icon: L.divIcon({
        // The sun is drawn at 14 px in a 32 px box: a fingertip has to be
        // able to land on it, or a tap falls through to the map.
        className: "wake-sun-icon", html: `<span class="wake-sun">${WAKE_SUN_SVG}</span>`,
        iconSize: [32, 32],
      }),
      keyboard: false,
    }).bindTooltip(wakeText(w)));
  }
  for (const m of dayMarks(f)) {
    const place = line[f.points.indexOf(m.point)];
    if (!place) continue;
    worlds.add(map, (at) => L.circleMarker(at(place), {
      radius: 3.5, color: SPOT_OUTLINE, weight: 1.5,
      fillColor: FORECAST_COLOR, fillOpacity: 1,
    }).bindTooltip(
      `Predicted +${m.days} day${m.days === 1 ? "" : "s"} · ${fmtLocal(m.point.utc)}`,
    ));
  }
}

/** The predicted path's tooltip, at one point along it: just when. */
function pathText(utc: string): string {
  return `<b>Predicted path</b> ~${fmtLocal(utc)}`;
}

/** The index of the vertex of `line` nearest `to`, measured on screen. */
function nearestVertex(map: L.Map, line: L.LatLng[], to: L.LatLng): number {
  const at = map.latLngToLayerPoint(to);
  let best = 0;
  let bestD = Infinity;
  line.forEach((ll, i) => {
    const d = map.latLngToLayerPoint(ll).distanceTo(at);
    if (d < bestD) { best = i; bestD = d; }
  });
  return best;
}

/** The wake mark's tooltip: just when. */
function wakeText(w: NonNullable<Forecast["wake"]>): string {
  return `<b>Expected wake</b> ~${fmtLocal(w.point.utc)}`;
}

/** Put each tooltip, as it opens, on a side of its mark where it can be
 * read. Leaflet picks left or right by which half of the map the mark is
 * in, and draws tooltips under the map's controls (they sit in the map
 * pane, which the controls float above). On a phone the controls cover
 * much of the map's bottom-left, so a tap on a mark there opened its
 * tooltip out of sight. Each side is tried in turn, Leaflet's own choice
 * first, and the first wholly in view is kept, else the most visible.
 * Labels that are always shown keep the side they were placed on. */
function keepTooltipsInSight(map: L.Map): void {
  const bound = new WeakMap<L.Tooltip, L.Direction | undefined>();
  map.on("tooltipopen", (e) => {
    const tip = (e as L.TooltipEvent).tooltip;
    const el = tip.getElement();
    if (!bound.has(tip)) bound.set(tip, tip.options.direction);
    const own = bound.get(tip);
    if (!el || tip.options.permanent || (own && own !== "auto")) return;
    let best: { side: L.Direction; hidden: number } = { side: "auto", hidden: Infinity };
    for (const side of ["auto", "right", "left", "top", "bottom"] as const) {
      tip.options.direction = side;
      tip.update();
      const hidden = hiddenShare(el);
      if (hidden === 0) return;
      if (hidden < best.hidden) best = { side, hidden };
    }
    tip.options.direction = best.side;
    tip.update();
  });
}

/** How much of `el` is out of sight, 0 to 1: sampled points of its box
 * that are off screen or covered by something else. A tooltip ignores the
 * pointer, so it is made to answer hit tests while it is measured. */
function hiddenShare(el: HTMLElement): number {
  const r = el.getBoundingClientRect();
  const was = el.style.pointerEvents;
  el.style.pointerEvents = "auto";
  let hidden = 0;
  let n = 0;
  for (const fx of [0.03, 0.25, 0.5, 0.75, 0.97]) {
    for (const fy of [0.2, 0.8]) {
      n++;
      const hit = document.elementFromPoint(r.left + fx * r.width, r.top + fy * r.height);
      if (!hit || !el.contains(hit)) hidden++;
    }
  }
  el.style.pointerEvents = was;
  return hidden / n;
}

/** How far the view can reach from the home copy of the world, in degrees
 * of longitude either side of its centre. A drag keeps the centre within
 * half a world of longitude zero (worldCopyJump), and the world is never
 * narrower than the box, so the edges of the view stay within a world of
 * it: 360. The rest is slack for the inertia of a flung drag and for a
 * flyTo that lands outside the home copy, which the next drag brings in. */
const REACH_DEG = 540;

/** Far enough that no track or flight to it will ever meet the pan limit
 * on longitude, which exists only to hold latitude. */
const FREE_LON = 1e6;

/** Puts a position in one copy of the world. */
type Into = (ll: L.LatLng) => L.LatLng;

/** The copies of the world the reader can reach, and a way to draw a layer
 * in all of them. See the note at the top of the file. */
interface Worlds {
  /** One per copy, each shifting a position into that copy. */
  into: Into[];
  /** Add the layer `make` builds to `target`, once per copy. */
  add(target: L.Map | L.LayerGroup, make: (at: Into) => L.Layer): void;
}

/** The copies that anything drawn at these (unwrapped) longitudes can be
 * seen in: every whole-world shift that brings some of the range within
 * reach of the home copy. A track still on its first ocean needs three; a
 * flight that has lapped the globe needs one more per lap. */
function worldCopies(lons: number[]): Worlds {
  const west = lons.length ? Math.min(...lons) : 0;
  const east = lons.length ? Math.max(...lons) : 0;
  const into: Into[] = [];
  for (
    let k = Math.ceil((-REACH_DEG - east) / 360);
    k <= Math.floor((REACH_DEG - west) / 360);
    k++
  ) {
    const dx = k * 360;
    into.push((ll) => L.latLng(ll.lat, ll.lng + dx));
  }
  return {
    into,
    add(target, make) {
      for (const at of into) make(at).addTo(target);
    },
  };
}

/** The same box, shifted by whole worlds until its centre is in the home
 * copy: longitude in [-180, 180). */
function homeCopy(b: L.LatLngBounds): L.LatLngBounds {
  const dx = -360 * Math.floor((b.getCenter().lng + 180) / 360);
  if (dx === 0) return b;
  return L.latLngBounds(
    L.latLng(b.getSouth(), b.getWest() + dx),
    L.latLng(b.getNorth(), b.getEast() + dx),
  );
}

/** Radius of a spot close in, and at the world view, where a run of fixes
 * merges into a band and a slightly smaller dot keeps the track reading as a
 * track. Every fix is drawn at every zoom either way: a spot is a report
 * that exists, and dropping one to tidy the picture is a lie about the
 * flight. */
const SPOT_RADIUS = 6;
const SPOT_MIN_RADIUS = 4;

/** Zooms the radius is interpolated between. Below the first is the whole
 * world in the box; above the second, a fix is a place you could point at. */
/** The spoofed fixes, where the GPS put them: a dashed detour from the
 * last true fix out to them and back to the next, and a ring at each. Rose,
 * because it is the one colour nothing else on the map uses, and this is
 * the one thing on it that is not true. */
function drawSpoofed(
  map: L.Map, worlds: Worlds, track: TrackPoint[], latlngs: L.LatLng[],
  spoofed: TrackPoint[], spoofLatlngs: L.LatLng[], units: Units,
): void {
  const at = new Map(spoofed.map((p, i) => [p, spoofLatlngs[i]!]));
  for (const run of spoofRuns(track, spoofed)) {
    const path = arc([
      ...(run.before !== null ? [latlngs[run.before]!] : []),
      ...run.fixes.map((p) => at.get(p)!),
      ...(run.after !== null ? [latlngs[run.after]!] : []),
    ]);
    if (path.length < 2) continue;
    worlds.add(map, (w) => L.polyline(path.map(w), {
      color: "#0b1020", weight: 5, opacity: 0.4, interactive: false,
    }));
    worlds.add(map, (w) => L.polyline(path.map(w), {
      color: SPOOF_COLOR, weight: 1.8, opacity: 0.85, dashArray: "2 6",
      interactive: false,
    }));
  }
  // One ring per square the GPS was put in: a spoofer holds its spot for
  // hours, and a stack of identical rings would hide all but the top
  // one's tooltip, which may be the one without a pressure reading.
  const bySquare = new Map<string, TrackPoint[]>();
  for (const p of spoofed) {
    const list = bySquare.get(p.grid6);
    if (list) list.push(p);
    else bySquare.set(p.grid6, [p]);
  }
  for (const fixes of bySquare.values()) {
    const first = fixes[0]!;
    const last = fixes.at(-1)!;
    const sensed = fixes.findLast((p) => p.pressure_hpa != null && p.pressure_hpa > 0);
    const when = fixes.length === 1
      ? fmtLocal(first.utc)
      : `${fmtLocal(first.utc)} to ${fmtLocal(last.utc)}, ${fixes.length} reports`;
    worlds.add(map, (w) => L.circleMarker(w(at.get(last)!), {
      radius: 5, color: SPOOF_COLOR, weight: 2, opacity: 0.95,
      fillColor: SPOT_OUTLINE, fillOpacity: 0.6,
    }).bindTooltip(
      // A hand-entered fix (FlightMeta.spoofed) is named as probable and
      // says why, in the words flights.toml gives it.
      (last.spoof_note != null
        ? `<b>Probable GPS spoofing</b> · ${when}<br>${esc(last.spoof_note)}<br>`
        : `<b>GPS spoofed</b> · ${when}<br>`) +
      `GPS said ${last.grid6}, ${fmtAltitude(last.altitude_m, units).text}, ` +
      `${speedText(last, units)}` +
      (sensed
        ? `<br>pressure sensor said ${fmtAltitude(pressureAltitudeM(sensed.pressure_hpa!), units).text}` +
          ` (${sensed.pressure_hpa} hPa)`
        : "") +
      "<br>not where the balloon was",
    ));
  }
}

const SPOOF_COLOR = "#fb7185";

const SPOT_FULL_ZOOM = 7;
const SPOT_SMALL_ZOOM = 2;

/** Width of a spot's outline, and its colour. Opaque, because the outlines
 * are drawn as a pass of their own and overlap each other. */
const SPOT_OUTLINE_PX = 1.5;
const SPOT_OUTLINE = "#0b1020";

/** A ghost's ring, and the smallest it shrinks to at the world view. The
 * ring is the track's own light grey: a ghost is a report of the balloon,
 * not a value on the metric ramp, so it takes no colour from it. */
const GHOST_STROKE = "#e2e8f0";
/** The width of an inferred fix's ring. */
const INFERRED_RING_PX = 2.4;
const GHOST_MIN_RADIUS = 2.5;

/** How many spots the canvas will carry before they start being sampled.
 * Each one is two circles, an outline and a fill. */
const SPOT_CEILING = 2000;

function spotRadiusFor(zoom: number): number {
  const t = Math.max(0, Math.min(1,
    (zoom - SPOT_SMALL_ZOOM) / (SPOT_FULL_ZOOM - SPOT_SMALL_ZOOM)));
  return SPOT_MIN_RADIUS + t * (SPOT_RADIUS - SPOT_MIN_RADIUS);
}

/** How far a wheel has to travel for one zoom level, in pixels. macOS piles
 * acceleration onto a trackpad swipe, so a brisk one is several hundred
 * pixels of delta and this is what keeps that worth a couple of levels
 * rather than a dozen. */
const WHEEL_PX_PER_LEVEL = 200;

/** Pinching a trackpad arrives as ctrl+wheel. It is a deliberate zoom rather
 * than a scroll that happens to be over the map, so it moves further. */
const PINCH_GAIN = 2;

/** How long after the last wheel event the map settles and loads its tiles. */
const WHEEL_SETTLE_MS = 120;

/** The two Leaflet internals the smooth path needs. Neither is public, and
 * neither has a public equivalent: `setView` is the only exposed way to
 * change zoom and it resets the view every call. These are the same pair
 * Leaflet's own touch pinch handler uses, so they move with that code rather
 * than being a private corner of it. */
interface ZoomInternals {
  _move(
    center: L.LatLng, zoom: number,
    data?: { pinch?: boolean; round?: boolean },
  ): void;
  _resetView(center: L.LatLng, zoom: number): void;
}

/** Continuous wheel zoom, in place of Leaflet's own.
 *
 * Leaflet buffers 40 ms of wheel events, runs the total through a sigmoid and
 * applies it in one jump. That is right for a notched mouse wheel and wrong
 * for a trackpad, which sends a stream of small deltas: a two-finger swipe
 * came to about one zoom level, delivered in visible stair-steps.
 *
 * The zoom itself goes through `_move` with `pinch`, which is the same path
 * Leaflet's own touch pinch uses: tile layers respond by transforming what is
 * already on screen instead of reloading. Zooming with `setView` per frame
 * instead re-runs the whole view reset every frame, and each one aborts the
 * tile requests the last one started, so nothing ever finishes loading and
 * the map goes black under the gesture. The settle at the end is the single
 * reset that does load tiles, once, at the zoom the reader stopped on.
 */
function smoothWheelZoom(map: L.Map): void {
  const inner = map as L.Map & ZoomInternals;
  const el = map.getContainer();
  let pending = 0;
  let anchor: L.Point | null = null;
  let frame = 0;
  let settle = 0;
  let moving = false;
  let startZoom = 0;

  const apply = () => {
    frame = 0;
    const delta = pending;
    pending = 0;
    if (!delta || !anchor) return;
    const from = map.getZoom();
    const to = Math.max(map.getMinZoom(), Math.min(map.getMaxZoom(), from + delta));
    if (to === from) return;
    // Hold the point under the pointer still, the way setZoomAround does.
    const scale = map.getZoomScale(to, from);
    const half = map.getSize().divideBy(2);
    const offset = anchor.subtract(half).multiplyBy(1 - 1 / scale);
    const center = map.containerPointToLatLng(half.add(offset));
    if (!moving) {
      moving = true;
      startZoom = from;
      map.fire("zoomstart");
    }
    inner._move(center, to, { pinch: true, round: false });
  };

  const onWheel = (ev: WheelEvent) => {
    // The page must not scroll behind a map that is handling the gesture.
    ev.preventDefault();
    // Firefox reports lines and pages as well as pixels.
    const px = ev.deltaMode === 1 ? ev.deltaY * 20
      : ev.deltaMode === 2 ? ev.deltaY * 60
        : ev.deltaY;
    // Clamped per event so one flick of a notched wheel cannot leap the
    // width of the flight.
    const step = Math.max(-1, Math.min(1, -px / WHEEL_PX_PER_LEVEL));
    pending += ev.ctrlKey ? step * PINCH_GAIN : step;
    anchor = map.mouseEventToContainerPoint(ev);
    if (!frame) frame = requestAnimationFrame(apply);
    clearTimeout(settle);
    settle = window.setTimeout(() => {
      if (!moving) return;
      moving = false;
      inner._resetView(map.getCenter(), map.getZoom());
      // _resetView compares the zoom it is given against the map's own, and
      // the gesture has already moved that, so it sees no change and stays
      // quiet. Anything waiting on zoomend -- the spot thinning, for one --
      // would never hear that the zoom had finished changing.
      if (map.getZoom() !== startZoom) map.fire("zoomend");
    }, WHEEL_SETTLE_MS);
  };

  el.addEventListener("wheel", onWheel, { passive: false });
  // The live view rebuilds its map on every refresh, into the same element:
  // `map.remove()` disposes the map but leaves the container standing. A
  // listener left on it would outlive its map, and the next scroll would
  // reach into a torn-down one.
  map.on("unload", () => {
    el.removeEventListener("wheel", onWheel);
    if (frame) cancelAnimationFrame(frame);
    clearTimeout(settle);
    // Leaflet leaves one of its own behind as well: 1.9.4 listens for
    // "scroll" on the container and `remove()` never takes it off, so the
    // element kept every map ever drawn in it, layers and all. By "unload"
    // Leaflet is done with the container, so this clears whatever it still
    // has there rather than naming that one listener.
    L.DomEvent.off(el);
  });
}

/** Keep tiles covering the whole box. A globe-spanning track is fitted on
 * longitude, so the world can end up no taller than the box, and fitBounds
 * then centres on the track's latitude, which pushes the world down and
 * leaves a bare strip along the top. Pin the box to the world's height and
 * centre on the equator: at that zoom it is the only position where the map
 * reaches both edges. */
function coverBoxWithWorld(
  map: L.Map, el: HTMLElement, fitted: L.LatLngBounds,
): void {
  const worldPx = map.getPixelWorldBounds().getSize().y;
  if (worldPx > el.clientHeight + 1) return;
  el.style.height = `${Math.round(Math.max(worldPx, 260))}px`;
  map.invalidateSize({ animate: false });
  map.setView([0, fitted.getCenter().lng], map.getZoom(), { animate: false });
}

/** Put a caller-built control (the flat/globe switch) in a map corner, with
 * the map's own gestures under it disabled the way Leaflet's controls do:
 * otherwise a click on it also pans-or-zooms whatever is beneath. */
export function addCornerControl(
  map: L.Map, el: HTMLElement, position: L.ControlPosition,
): void {
  const control = new L.Control({ position });
  control.onAdd = () => {
    L.DomEvent.disableClickPropagation(el);
    L.DomEvent.disableScrollPropagation(el);
    return el;
  };
  control.addTo(map);
}
