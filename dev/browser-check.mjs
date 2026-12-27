/** Load the live flight page in a real browser and assert the things a
 * typecheck cannot: that the map actually draws, that it survives the
 * refresh cycle, and that no JS error is thrown along the way.
 *
 * It also checks that the weather overlay's chosen layer survives a refresh,
 * which is the same class of bug: the control is rebuilt with the map.
 *
 * This exists because a refresh used to blank the map. Leaflet stamps its
 * container with a _leaflet_id and refuses to initialise it twice, so
 * emptying the element and re-rendering threw and left a sized but empty
 * box. Nothing in the build or the typecheck could see that.
 *
 * Needs a running dev server (npm run dev) and the system Chrome.
 * Run:  npm run browser-check
 */
import { chromium } from "playwright-core";

const browser = await chromium.launch({ channel: "chrome", headless: true });
const page = await browser.newPage({ viewport: { width: 1200, height: 900 } });

const errors = [];
page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });

// Every redraw puts a new map in the same element, and a listener left on
// that element by the old one keeps the old one, and all its layers, in
// memory for as long as the page is open. Leaflet itself forgets one (see
// smoothWheelZoom in lib/map.ts), so count what the element is holding.
await page.addInitScript(() => {
  const { addEventListener: add, removeEventListener: remove } = EventTarget.prototype;
  const isSlot = (t) => t instanceof Element && t.classList.contains("fv-map-slot");
  const held = [];
  const find = (type, fn) => held.findIndex((h) => h.type === type && h.fn === fn);
  EventTarget.prototype.addEventListener = function (type, fn, opts) {
    if (isSlot(this) && find(type, fn) < 0) held.push({ type, fn });
    return add.call(this, type, fn, opts);
  };
  EventTarget.prototype.removeEventListener = function (type, fn, opts) {
    const i = isSlot(this) ? find(type, fn) : -1;
    if (i >= 0) held.splice(i, 1);
    return remove.call(this, type, fn, opts);
  };
  window.slotListeners = () => held.map((h) => h.type).sort().join(" ");
});

// The home page: the featured flight, which has to be a live one for the
// refresh and weather steps below to have anything to do.
await page.goto("http://localhost:4321/", { waitUntil: "networkidle" });
// With more than one flight the column ends in a Records card.
const flightCount = await page.evaluate(() =>
  JSON.parse(document.querySelector(".fv").dataset.flights).length);
const expectedCards = 9 + (flightCount > 1 ? 1 : 0);

const probe = async (label) => {
  const r = await page.evaluate(() => {
    const slot = document.querySelector(".fv-map-slot");
    return {
      height: slot ? Math.round(slot.getBoundingClientRect().height) : 0,
      tiles: document.querySelectorAll(".leaflet-tile").length,
      loadedTiles: document.querySelectorAll(".leaflet-tile-loaded").length,
      markers: document.querySelectorAll(".leaflet-marker-icon, canvas.leaflet-zoom-animated").length,
      hasLeafletPane: !!document.querySelector(".leaflet-map-pane"),
      cards: document.querySelectorAll(".fv-card").length,
      activeCard: document.querySelector('.fv-card[aria-pressed="true"]')
        ?.dataset.metric,
      updated: document.getElementById("updated")?.textContent?.trim().slice(0, 60),
    };
  });
  console.log(`${label}: height=${r.height}px tiles=${r.tiles} (loaded ${r.loadedTiles}) ` +
    `leafletPane=${r.hasLeafletPane} cards=${r.cards} active=${r.activeCard}`);
  console.log(`   updated: ${r.updated}`);
  return r;
};

const first = await probe("initial paint    ");

// Force the exact path that was breaking it: a refresh that adds points.
// There is no refresh button; a tab becoming visible asks for one, and a
// headless page is always visible.
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await page.waitForTimeout(4000);
const after = await probe("after refresh    ");

// And a second refresh, to catch anything that only breaks on repeat.
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await page.waitForTimeout(4000);
const twice = await probe("after 2nd refresh");

// Pressing a card is the new core interaction: the map recolors by that
// metric and the panel opens with its chart. Both have to survive a refresh
// too, since the sidebar is re-rendered and the map rebuilt around them.
await page.evaluate(() =>
  document.querySelector('.fv-card[data-metric="speed"]').click());
await page.waitForTimeout(1500);
const panelProbe = async (label) => {
  const r = await page.evaluate(() => ({
    open: !document.getElementById("panel").hidden,
    title: document.getElementById("panel-title")?.textContent?.trim(),
    chart: !!document.querySelector(".fv-panel-chart svg"),
    active: document.querySelector('.fv-card[aria-pressed="true"]')
      ?.dataset.metric,
    legend: document.querySelector(".map-legend-name")?.textContent?.trim(),
  }));
  console.log(`${label}: open=${r.open} title=${r.title} chart=${r.chart} ` +
    `active=${r.active} legend=${r.legend}`);
  return r;
};
const panelOn = await panelProbe("speed card       ");
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await page.waitForTimeout(4000);
const panelAfter = await panelProbe("speed, refresh   ");
const panelOk =
  panelOn.open && panelOn.title === "Ground speed" && panelOn.chart &&
  panelOn.active === "speed" && panelOn.legend === "Ground speed" &&
  panelAfter.open && panelAfter.active === "speed" &&
  panelAfter.legend === "Ground speed";
await page.evaluate(() => document.getElementById("panel-close").click());

// By now the map has been drawn again at least once, and the element should
// hold what the one map on it needs and nothing from the maps before.
const slotNow = () => page.evaluate(() => window.slotListeners());
const slotOnce = await slotNow();
for (const metric of ["altitude", "speed", "altitude"]) {
  await page.evaluate((m) =>
    document.querySelector(`.fv-card[data-metric="${m}"]`).click(), metric);
  await page.waitForTimeout(500);
}
await page.evaluate(() => document.getElementById("panel-close").click());
const slotLater = await slotNow();
const releasedOk = slotOnce.split(" ").filter((t) => t === "scroll").length === 1
  && slotLater === slotOnce;
console.log(`old maps released: ${releasedOk} (${slotOnce.split(" ").length} listeners, ` +
  `then ${slotLater.split(" ").length} after more redraws)`);

// The tracker card opens a text panel, no chart, no range toggle.
await page.evaluate(() =>
  document.querySelector('[data-panel="tracker"]').click());
const tracker = await page.evaluate(() => ({
  open: !document.getElementById("panel").hidden,
  minis: document.querySelectorAll(".fv-tracker .fv-mini").length,
  rangeHidden: document.querySelector(".fv-panel .range-toggle").hidden,
}));
console.log(`tracker card     : open=${tracker.open} minis=${tracker.minis} ` +
  `rangeHidden=${tracker.rangeHidden}`);
// Build details come from the flight's [flights.tracker] table, which a
// freshly launched flight may not have yet; then the panel is rightly empty.
const hasDetails = await page.evaluate(() =>
  !!JSON.parse(document.querySelector(".fv").dataset.flight).tracker);
const trackerOk = tracker.open && tracker.rangeHidden
  && (hasDetails ? tracker.minis > 5 : tracker.minis === 0);
await page.evaluate(() => document.getElementById("panel-close").click());

// The records card opens a panel about every flight, and while it is open
// the map carries the other flights and a star where each record was set.
// Pressing a record lights its tile, grows its star and flies the map to
// it; both survive a refresh; closing the panel takes the stars away.
let recordsOk = true;
if (flightCount > 1) {
  const recordsProbe = async (label) => {
    const r = await page.evaluate(() => ({
      open: !document.getElementById("panel").hidden,
      title: document.getElementById("panel-title")?.textContent?.trim(),
      tiles: document.querySelectorAll(".fv-record").length,
      lit: document.querySelector('.fv-record[aria-pressed="true"]')?.dataset.record,
      rows: document.querySelectorAll(".records-table tbody tr").length,
      pins: document.querySelectorAll(".record-pin").length,
      // Distinct records, not pins: every pin is drawn once per copy of
      // the world the reader can pan to (worldCopies in lib/map.ts), so
      // the focused record alone is three or more pins.
      focused: new Set([...document.querySelectorAll(".record-label-focus")]
        .map((e) => e.textContent)).size,
      card: document.querySelector('[data-panel="records"]')?.getAttribute("aria-pressed"),
    }));
    console.log(`${label}: open=${r.open} title=${r.title} tiles=${r.tiles} ` +
      `lit=${r.lit} rows=${r.rows} pins=${r.pins} focused=${r.focused} card=${r.card}`);
    return r;
  };
  await page.evaluate(() => document.querySelector('[data-panel="records"]').click());
  await page.waitForTimeout(2500);
  const rec = await recordsProbe("records panel    ");
  await page.evaluate(() =>
    document.querySelector('.fv-record[data-record="highest"]').click());
  await page.waitForTimeout(2000);
  const recLit = await recordsProbe("records, highest ");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await page.waitForTimeout(4000);
  const recAfter = await recordsProbe("records, refresh ");
  await page.screenshot({ path: "dev/browser-check-records.png", fullPage: false });
  await page.evaluate(() => document.getElementById("panel-close").click());
  await page.waitForTimeout(1000);
  const recClosed = await recordsProbe("records, closed  ");
  recordsOk = rec.open && rec.title.startsWith("Records") && rec.tiles === 7
    && rec.rows >= 2 && rec.pins > 0 && rec.focused === 0 && rec.card === "true"
    && recLit.lit === "highest" && recLit.focused === 1
    && recAfter.lit === "highest" && recAfter.focused === 1
    && !recClosed.open && recClosed.pins === 0 && recClosed.card === "false";
} else {
  console.log("records          : one flight on the site, no card (skipped)");
}

// The weather layer is the other thing a rebuilt map can lose. Its control
// is created fresh with each map, so the chosen layer has to be handed back
// in or a refresh quietly switches it off under the reader.
const setWeather = async (label) => {
  await page.evaluate((l) => {
    [...document.querySelectorAll(".weather-toggle:not(.view-toggle) button")]
      .find((b) => b.textContent === l)?.click();
  }, label);
  await page.waitForTimeout(4000);
};
const weatherProbe = async (label) => {
  const r = await page.evaluate(() => ({
    // :not(.view-toggle): the flat/globe switch wears the same pill class.
    on: document.querySelector('.weather-toggle:not(.view-toggle) button[aria-pressed="true"]')?.textContent,
    // The view and forecast toggles share the weather toggle's styling
    // class; only the weather one is counted.
    buttons: document.querySelectorAll(
      ".weather-toggle:not(.view-toggle):not(.forecast-toggle):not(.days-toggle) button").length,
    tiles: document.querySelectorAll(".weather-tiles .leaflet-tile-loaded").length,
  }));
  console.log(`${label}: on=${r.on} buttons=${r.buttons} weatherTiles=${r.tiles}`);
  return r;
};

await setWeather("Clouds");
const wx = await weatherProbe("weather on       ");
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await page.waitForTimeout(4000);
const wxAfter = await weatherProbe("weather, refresh ");
// The tiles come from third parties: the count is reported, never asserted,
// so someone else's outage cannot fail our check. The state surviving the
// rebuild is the part that is ours.
const weatherOk =
  wx.buttons === 3 && wx.on === "Clouds" && wxAfter.on === "Clouds";
await setWeather("Off");

await page.screenshot({ path: "dev/browser-check.png", fullPage: false });

// The globe is the other renderer entirely: maplibre, lazy-loaded on first
// use. Switching must swap Leaflet's panes for a canvas, survive the same
// refresh rebuild as everything else (the view choice is held outside the
// map), keep the weather switch on offer, and switch back cleanly.
const setView = async (label) => {
  await page.evaluate((l) => {
    [...document.querySelectorAll(".view-toggle button")]
      .find((b) => b.textContent === l)?.click();
  }, label);
  await page.waitForTimeout(4000);
};
const viewProbe = async (label) => {
  const r = await page.evaluate(() => ({
    on: document.querySelector('.view-toggle button[aria-pressed="true"]')?.textContent,
    canvas: !!document.querySelector(".maplibregl-canvas"),
    leaflet: !!document.querySelector(".leaflet-map-pane"),
    weatherButtons: document.querySelectorAll(
      ".weather-toggle:not(.view-toggle):not(.forecast-toggle):not(.days-toggle) button").length,
    search: location.search,
  }));
  console.log(`${label}: on=${r.on} canvas=${r.canvas} leaflet=${r.leaflet} ` +
    `weatherButtons=${r.weatherButtons} search=${r.search || "(none)"}`);
  return r;
};
await setView("Globe");
const gOn = await viewProbe("globe on         ");
await page.screenshot({ path: "dev/browser-check-globe.png", fullPage: false });
await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
await page.waitForTimeout(4000);
const gAfter = await viewProbe("globe, refresh   ");
await setView("Flat");
const gOff = await viewProbe("flat again       ");
const globeOk =
  gOn.canvas && !gOn.leaflet && gOn.on === "Globe" && gOn.weatherButtons === 3 &&
  gAfter.canvas && gAfter.on === "Globe" &&
  gOff.leaflet && !gOff.canvas && gOff.on === "Flat";

// Trackpad zoom is not something a typecheck can see. Leaflet's own handler
// batches 40 ms of wheel events and applies them in one jump, which turns a
// two-finger swipe into about one zoom level; map.ts replaces it with a
// continuous one. Read the zoom back out of the DOM -- tile level plus the
// log of the container's scale -- since the map lives in a module closure.
const zoomNow = () => page.evaluate(() => {
  const c = document.querySelector(".leaflet-tile-container");
  const t = document.querySelector(".leaflet-tile");
  if (!c || !t) return null;
  const m = new DOMMatrixReadOnly(getComputedStyle(c).transform);
  const z = Number(t.src.match(/\/(\d+)\/\d+\/\d+/)?.[1]);
  return Number((z + Math.log2(m.a || 1)).toFixed(3));
});
const swipe = async (deltaY, count) => {
  const before = await zoomNow();
  // Sample the loaded-tile count *during* the gesture. Zooming with setView
  // per frame aborts each frame's tile requests, so the map goes black under
  // the reader's fingers; the pinch path transforms what is on screen and
  // this stays healthy throughout.
  const min = await page.evaluate(async ({ deltaY, count }) => {
    const el = document.querySelector(".leaflet-container");
    const r = el.getBoundingClientRect();
    let lowest = Infinity;
    for (let i = 0; i < count; i++) {
      el.dispatchEvent(new WheelEvent("wheel", {
        deltaY, deltaMode: 0, bubbles: true, cancelable: true,
        clientX: r.left + r.width / 2, clientY: r.top + r.height / 2,
      }));
      await new Promise((done) => setTimeout(done, 16));
      lowest = Math.min(lowest, document.querySelectorAll(".leaflet-tile-loaded").length);
    }
    return lowest;
  }, { deltaY, count });
  await page.waitForTimeout(400);
  return { moved: (await zoomNow()) - before, tilesDuring: min };
};
const inSwipe = await swipe(-4.2, 40);
const outSwipe = await swipe(4.2, 40);
console.log(`wheel zoom       : in=${inSwipe.moved.toFixed(2)} out=${outSwipe.moved.toFixed(2)} levels ` +
  `tiles during gesture>=${Math.min(inSwipe.tilesDuring, outSwipe.tilesDuring)}`);
// The map must move, come back to where it started, and never blank out on
// the way. The exact rate is a matter of taste and lives in map.ts.
const wheelOk =
  inSwipe.moved > 0.4 && outSwipe.moved < -0.4 &&
  Math.abs(inSwipe.moved + outSwipe.moved) < 0.05 &&
  inSwipe.tilesDuring > 0 && outSwipe.tilesDuring > 0;

// A link is the last piece of shared state: `?p=speed` has to arrive with
// the speed panel open and the map colored by it, without rewriting the URL
// that asked for it, and closing a panel has to take the parameter back out
// so the next copy of the URL shares the empty view it shows.
const linkProbe = async (label) => {
  const r = await page.evaluate(() => ({
    search: location.search,
    open: !document.getElementById("panel").hidden,
    title: document.getElementById("panel-title")?.textContent?.trim(),
    legend: document.querySelector(".map-legend-name")?.textContent?.trim(),
  }));
  console.log(`${label}: search=${r.search || "(none)"} open=${r.open} ` +
    `title=${r.title} legend=${r.legend}`);
  return r;
};
await page.goto("http://localhost:4321/live/F1B/?p=speed", { waitUntil: "networkidle" });
await page.waitForSelector(".map-legend-name", { timeout: 10000 }).catch(() => {});
const linked = await linkProbe("link ?p=speed    ");
await page.evaluate(() => document.getElementById("panel-close").click());
const linkClosed = await linkProbe("link, closed     ");
const linkOk =
  linked.search === "?p=speed" && linked.open &&
  linked.title === "Ground speed" && linked.legend === "Ground speed" &&
  !linkClosed.open && linkClosed.search === "";
console.log(`\nJS errors: ${errors.length ? "\n  " + errors.join("\n  ") : "none"}`);
const ok = after.hasLeafletPane && after.height > 200 && after.tiles > 0
  // seven metrics, the Tracker card and the Signal card, plus the Records
  // card with several flights, and a refresh keeps every card it started
  // with
  && twice.hasLeafletPane && twice.tiles > 0 && twice.cards === expectedCards
  && twice.cards === first.cards
  && panelOk && trackerOk && recordsOk && weatherOk && globeOk && linkOk && wheelOk
  && releasedOk
  && errors.length === 0;
// Name what failed: a bare "broken" sends the reader back through the log.
const failed = Object.entries({
  map: after.hasLeafletPane && after.height > 200 && after.tiles > 0,
  cards: twice.hasLeafletPane && twice.tiles > 0 && twice.cards === expectedCards
    && twice.cards === first.cards,
  panel: panelOk, tracker: trackerOk, records: recordsOk, weather: weatherOk,
  globe: globeOk,
  link: linkOk, wheel: wheelOk, released: releasedOk, errors: errors.length === 0,
}).filter(([, pass]) => !pass).map(([name]) => name);
console.log(ok
  ? "\nRESULT: map, panel, records, weather and globe survive refreshes; links share the panel"
  : `\nRESULT: STILL BROKEN (${failed.join(", ")})`);
await browser.close();
process.exit(ok ? 0 : 1);
