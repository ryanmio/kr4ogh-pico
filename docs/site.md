# The site

The public website for a callsign's pico balloon flights. Astro, static
output, no server and no database. These are the design notes; README.md is
where to start, and "Fly your own" there is how to run it for another
callsign.

## How a live flight reaches the page

1. **Bundled track, instant.** `flights.toml` names the flights and
   `src/data/tracks/<callsign>-<flight_id>.json` holds each one's track, with
   `<callsign>-<flight_id>.ghosts.json` beside it for the slots heard without
   telemetry (`docs/partial-spots.md`); all are in
   git and read at build time (`src/lib/config.ts`, `src/lib/flights.ts`),
   so the stats are in the HTML and the page has its numbers before any
   network round trip.
2. **Live tail, about a second later.** The page then queries
   [wspr.live](https://wspr.live/) directly from the browser for anything
   newer than the bundled track, decodes it in place, and merges. wspr.live
   sends `access-control-allow-origin: *`, so this needs no proxy. Two
   queries per refresh, the Regular messages and the telemetry candidates;
   a flight whose tracker carries a sensor (`sensor = "bme280"` in
   flights.toml) sends a third for the slot-3 message, and its reading
   rides on each fix as `pressure_hpa`, `board_temp_c` and `humidity_pct`.
   The reading is shown in the Data table, whose three sensor columns
   exist only on a flight that has sent one, and in the JSON download. It
   has no card: a pressure chart was built and judged not to add enough
   beside altitude, so the sidebar is the same seven metrics on every flight.
   Six are telemetry. The seventh, Sun angle, is not sent at all: it is
   worked out from each report's position and time (`src/lib/sun.ts`). Its
   card gives the range the tracker has been heard under.

The page refreshes every two minutes while it can be seen, and whenever a
backgrounded tab becomes visible again. A hidden tab asks only twice a day,
enough that its catch-up never has to reach past the three-day limit on a
refresh's window.

Consequences worth knowing:

- **Nothing of ours has to be awake.** No cron, no cache, no laptop. The site
  is current because the visitor's browser asks the source.
  The one exception is the predicted path, which the operator's notifier
  makes ("Where it goes next"); without it the site lacks that line and
  nothing else.
- **The committed track being stale is cosmetic, never wrong.** A visitor
  always ends up with the newest fixes; a stale export only means the browser
  fetches a slightly wider window to catch up.
- **wspr.live being down is survivable.** The bundled track still renders and
  the page says when it was last updated.
- **No credentials anywhere.** The build takes no secrets and the page
  publishes no API key.

How current is it, really? The tracker sends one telemetry fix per 10-minute
cycle, and receivers take 2-3 minutes to decode and upload, so the newest fix
in existence is 3-13 minutes old. The page shows that fix. Nothing can do
better, including Traquito's own dashboard.

The home page **is** the flight: while something is up, there is nothing to
click through to. With several flights on the site it is built around the
featured one (`[site].featured` in `flights.toml`, else the live flight that
launched first, else the flight that launched last) and switches to another
in place when the address says `?feature=<flight_id>`: the asked-for
flight's committed track is fetched from `/live/<flight_id>/track.json` and
the live refresh proceeds from there. A **Next flight** button walks the flights. `/live/<flight_id>/` is
the permalink for a particular flight and renders the same component.

The view is one flight, but the map can carry others for comparison:
`?overlay=all` (also `overlap=`, `with=`) draws every other shown flight's
track under the featured one in a quieter grey, each with its own named
beacon, and `?overlay=F2A` a particular one. An **All flights** button
writes the former. Overlays are context only -- no cards, no numbers --
and live ones are refreshed from wspr.live alongside the featured flight
(`src/lib/overlay.ts`, the `overlays` option of `map.ts` and `globe.ts`).

A closed flight (`status = "closed"`) is the same view with the clock
stopped: the committed track is final and wspr.live is not asked. The
weather switch stays, and draws today's weather. Its `end_utc` is also what
tells it apart from a later flight on the same channel under the same
callsign, which to wspr.live is the same signal: every path that pulls or
attributes spots, the tool's pull and decode, the export, and the browser
refresh, is bounded by each flight's launch and end.

Numbers are shown in metric or imperial, the reader's choice, remembered per
browser. The stored track is always metric and always knots; conversion
happens only at display, so there is one representation of the data.

The charts carry a range control — whole flight / ascent / last 24 h —
because a float ruins its own charts: the ascent ends up a couple of percent
of the width and the float a flat line across the rest. Slicing the track
fixes both axes at once, since each chart scales to the values it is handed.
It applies to the charts only: the map always shows the whole flight with the
current position on it, and the stats always describe now. The control hides
itself while a flight is still shorter than six hours, when every range would
show the same thing.

The map fits the whole track and then keeps clear air around the current
position as well. Fitting the track alone puts the balloon hard against the
frame — the newest fix is by definition the end of the line — which leaves
whatever it is flying into off the map. That is the half a reader wants, and
with the weather layer on it is the storm ahead.

The line across a night is a guess, and drawn as the best one. The tracker
is silent from dusk to dawn, so the fixes either side of a night can be a
thousand kilometres apart, and the straight line between them — the great
circle, on the globe as on the flat map — is a path the balloon almost
certainly did not take: a balloon drifting south-east at dusk and north-east
at dawn turned somewhere in between. So the line leaves the last fix before
the silence on the heading the balloon was flying then, and arrives at the
first fix after on the heading it was flying when it reappeared, as the
smoothest curve that agrees with both (`flightLine` in `src/lib/basemap.ts`).
Each heading is read over about 20 km of fixes rather than the last two
alone, since two fixes one grid square apart can point almost anywhere. With
fixes on one side of the gap only, the curve follows the one heading it has;
with none it falls back to the great circle. Any silence over two hours is
treated this way, a night and an afternoon out of range of every receiver
alike.

What is on screen travels in the link. `?u=i` pins imperial, `?w=c` the
cloud layer, and `?p=speed` the open panel — a card's own name (`journey`,
`altitude`, `speed`, `voltage`, `sun`, `temperature`, `receivers`), or `status`
(also `signal`), `tracker`, `records`, `data`, `about`. Opening a metric's panel colors
the map by it, so the link reproduces both. A link with no `p` opens
nothing, which is what closing a panel leaves behind: an open panel is where
the reader is right now, not a preference, so unlike the units and the
weather layer it is never remembered per browser and never written into the
URL as an explicit emptiness. `?p=none` is accepted anyway, for a link typed
by hand. All three compose: `?u=i&w=c&p=speed`, and `?overlay=` composes
with all of them.

A long flight can be read a day at a time (`src/lib/days.ts`). A click or
tap on a day in any panel chart zooms the chart to that day, at that day's
own scale; a mouse drag across several days picks those. On a chart where a
day is too narrow for a thumb, the first tap opens the week around it. The
map follows: it is fitted to that stretch, draws only its spots, and its
colours and legend run over those values alone. The panel's range toggle
gains a fourth segment naming the days, with a step to the days either
side, and the map gains a control with the same name beside "Whole flight",
which is the way back when the panel that picked the days is closed. The
days travel in the link as `?d=11` or `?d=10-12`: flight days, counted from
1 at launch. A flight day is one stretch of the balloon's own daylight (the
day turns over at solar midnight at the balloon's longitude), so the number
means the same fixes to every reader and does not move as the flight goes
on; the dates on screen are the reader's own. A `d` the flight does not
have is ignored. The stats above a chart still describe the whole flight.

## Weather on the map

A switch on the live map draws weather under the track. Two layers, because
neither one covers a whole flight:

- **Rain** — the RainViewer radar mosaic, newest frame, about ten minutes
  old. It is built from national radar networks, so it stops a couple of
  hundred km off any coast and is blank for most of an ocean crossing.
- **Clouds** — longwave infrared (cloud-top temperature) from five
  geostationary satellites at once, 40 to 70 minutes old, covering the
  whole planet from the tropics to about 60°. This is the layer that works
  over open ocean.

**Five satellites, two servers, one layer.** NASA GIBS has GOES-West,
GOES-East and Himawari as ready-cut tiles, and nothing from Meteosat.
EUMETSAT's own WMS (`view.eumetsat.int`) fills the gap with MTG at 0° and
Meteosat-9 at 45.5° E. Every satellite is drawn at the same time, each over
the longitudes it is nearest to. The seams fall halfway between neighbours
(106° W, 37.6° W, 22.75° E, 93° E, 178° W), so no slice is more than about
48° from its satellite. Across 4° either side of a seam one satellite fades
into the next. A hard cut would show as a line, because the two see each
cloud from different angles and minutes apart. `renderCloudTile()` in
`weather.ts` builds each finished tile by fetching only the satellites whose
slice touches it, so a tile away from a seam costs one request. The flat map
calls it from a Leaflet `GridLayer` and the globe from a MapLibre tile
protocol.

**EUMETSAT's tiles are grey, so they are painted to match.** MTG's grey is
linear from white at −80 °C to black at +30 °C. That is its published
legend, and it agreed with GOES-East to within about 3 °C over the
mid-Atlantic. Meteosat-9 publishes no legend, and its grey follows radiance,
not temperature. Its table was carried across from MTG by percentile
matching over the 0–45° E overlap. Each grey level is then painted the way
the GIBS tiles are: the same grey and fade for cloud, the same colours for
cold tops. A storm therefore looks the same on either side of a seam.

Four more things about the infrared are worth knowing before touching it.

**It is already an enhanced product, not a grey picture.** Its colour map is
grey from about +57 °C down to −19 °C and colour below that — cyan, blue,
green, yellow, orange, red, magenta, on past −90 °C. The colours are the
storms. A CSS filter cannot be used to make it transparent, and the attempt
is actively harmful: `grayscale()` turns a red −62 °C top into luminance 43,
and any contrast curve steep enough to clear the warm background then erases
it, keeping the harmless mid-level cloud instead. So `enhance()` in
`weather.ts` computes the alpha per pixel from the data — grey is converted
back to a temperature and fades in as cloud, colour is kept as published —
on a canvas, which works because both servers send CORS headers and so do
not taint it. The one band that is dropped is the warmest
colours, cyan through teal, −19 °C to −32 °C: GIBS starts colouring well
before convection does, and that band otherwise outlines every cloud edge on
the map. Colour therefore starts at green, near −33 °C.

**The frame is pinned, not `default`.** `TIME=default` resolves to whatever
the node answering has finished ingesting, which is not the same answer
twice — two probes seconds apart returned 12:30 and 12:50 — so one map gets
drawn from several moments with a tile-shaped hole wherever one is not ready.
So `irFrameTime()` asks each source for the newest ten-minute slot safely
older than its lag. GIBS' lag varies by satellite and by day: GOES-East has
been 30–44 minutes behind, GOES-West and Himawari 52–54. Asking for less than
an hour back cost a 404 and a retry on every tile much of the time, so GIBS
is asked for 60 minutes back. EUMETSAT ran 10–25 minutes behind and is asked
for 40. The seam between the two joins frames 20 minutes apart, and the blend
hides it.

**A missing frame steps back.** Even a pinned slot is sometimes not there.
GIBS' Himawari skips 02:40 and 14:40 every day, the GOES records have gaps,
and EUMETSAT answers the odd request with a 500. A GIBS tile that fails tries
up to two earlier slots before leaving that slice blank. Tiles that the disc
mask would clear completely (the polar ones) are never requested. So a 404
means a missing frame, not an empty patch of space. EUMETSAT is never asked
for an older slot: it answers any time with its nearest frame, so a failure
there means the server is struggling, and an older request would only add to
its queue.

**EUMETSAT is slow, so tiles are kept.** It draws every tile on request and
speaks only HTTP/1.1, so the browser holds six requests open to it and queues
the rest. In the evening a tile takes under a second. Under load, the eighth
tile of one map took 18 seconds, and Europe stayed blank for most of an
afternoon. Three things keep that from compounding:

- **Finished tiles are cached in memory**, keyed by frame slot and tile, up to
  128 of them. So are tiles still being drawn. The map is rebuilt whenever
  telemetry or a forecast arrives, or when the units change. Before this,
  every rebuild drew every tile again, because GIBS sends `no-store`. A
  rebuild that came while EUMETSAT was still working put a second copy of
  every request behind the first. `cloudTiles()` snaps its `now` to the
  ten-minute slot, so successive rebuilds ask for the same keys.
- **A request is dropped after 30 seconds**, which frees its connection.
- **A tile missing a slice is not cached, and on the flat map it tries again
  by itself** every minute, up to three times, for as long as it is on
  screen. Blocking EUMETSAT for the first 30 seconds of a page load left
  Europe blank; a minute later it had filled in without a reload.

The chosen layer is remembered per browser and can be pinned to a link:
`?w=c` for clouds, `?w=r` for rain, `?w=n` for none, with the long forms
(`?w=clouds`) accepted too. It follows the same rule as `?u=`, and for the
same reason — a link sent because of the storm has to arrive with the storm
on it, so the link outranks the recipient's stored preference, and following
it does not overwrite that preference. The two compose: `?u=i&w=c`.

Every source is keyless and sends `access-control-allow-origin: *`, so this
keeps the site's rule: no proxy, no secrets in the build, nothing of ours
awake. If a source is down its part of the layer does not appear and the map
under it is what it always was.

Offered on every flight, live or closed. The layers are always today's
weather and the track under them is always older, so a closed flight is no
worse a fit than a live one; the switch defaults to off and the reader
chooses.

## Where it goes next

A live flight's map carries a dotted line ahead of the balloon, the
**predicted path**: a float prediction from the newest report, at the altitude of the newest fix,
three days out, with a dot each day. It is `src/lib/forecast.ts`, drawn by
both renderers.

The predictor is Tawhiri, the Cambridge University Spaceflight engine that
SondeHub runs. Given a position, an altitude and a time it walks the GFS
wind field forward at that altitude. That is the same wind an animated wind
map shows, turned into the one thing a reader wants from it.

This is the one place the site's rule, that the visitor's browser asks the
source, does not hold. It did at first. In December 2026 SondeHub closed
the predictor to the public: sites asking from every visitor's browser,
again for every new report, cost them more than their donations cover.
Access is by arrangement now. So the pages never ask the predictor. The
operator's notifier does (`notify/forecast.ts`, in the Worker that taps the
phone), from its five-minute tick and only when a flight's newest report
has changed: one request per report, 144 a day at the very most, none while
no flight is live, and none caused by anything a visitor does. While the
balloon is silent it makes the line from the last report again every six
hours, which is how often a new GFS run comes out: one or two more requests
in a night, until the report is too old for the predictor to start at. It keeps the
answer in KV and serves it at `/forecast/<flight_id>`; the page reads that,
from the address in `forecast` under `[site]` in flights.toml. A site
without that setting has no predicted path and no button for one, and a
Worker without `PREDICTOR_URL` asks nothing. README.md, "The predicted
path", is the setup.

The notifier is polite when things go wrong. A report the predictor failed
on is tried again half an hour apart, three times in all, while it is still
the newest. Turned away with a 401 or 403, the notifier asks nothing at all
for six hours. A failure never costs a notification.

The prediction starts at the report itself: the tracker is silent
overnight, and running the wind forward from where it was last heard is the
best guess of where it is now as well as where it is going. The notifier
asks within minutes of each report and keeps the line, so the line and its
expected-wake mark last the whole night for every visitor. The predictor
holds only the newest GFS run and starts no earlier than three hours before
it, so a report more than eight to fourteen hours old is refused. That only
happens when the notifier first learns of a report that late, switched on
in the middle of a night, say. Then there is no line until the balloon is
heard again: the button reads **Predicted path paused** and cannot be
pressed, whether the line is switched on or off, and its title says why.

The page draws a kept line only when it starts at a report on the page's
own track: the newest, or one no more than half an hour before it. The
notifier wakes every five minutes and the page every two, so for a few
minutes after each report the page is ahead; it then draws the line from
the report before, leaving off the part behind the balloon. A line from
anything else is not drawn, which is also what keeps a fix the page set
aside as spoofed from ever starting one. When there is a report to predict
from and no line for it, the button reads **Predicted path unavailable**.
The page asks with the line off too, so the button is right from the start
rather than only when someone presses it.
The site says "predicted path", not "forecast", so it is never confused with
the weather layers.

To start the line where the page would, the notifier runs the page's own
rules: spoofed fixes set aside (`lib/spoof.ts`), then the altitude trend
below (`lib/predictor.ts`). It keeps each flight's newest forty fixes in
its state for that, and `npm run forecast-check` holds the two sides to the
same origin over every committed flight.

What the balloon is doing decides what is asked for, read off the altitude
trend over the newest half hour of fixes:

- **Level**: the line floats at the altitude of the newest fix, from the
  newest report of any kind. A ghost (a grid square, no telemetry) is the
  best position there is, and at float the fix's altitude still holds.
- **Climbing**, and well below the flight's expected float (`float_m` in
  flights.toml): the climb is modelled, from the newest full fix at the
  measured rate up to the expected float, then the float. This is what
  `float_m` is for. A balloon at 3 km is in a different wind from the one
  it will float in, and a line floated at 3 km wanders over the continent
  while the real flight crosses an ocean. Without `float_m` nothing honest
  can be drawn during the climb, and nothing is.
- **Coming down** faster than a float ever drifts: the flight is ending,
  there is no float to predict, and there is no line.

The page holds an answer for its newest report for half an hour, and any
other answer for a minute, so the two-minute rebuild asks the notifier at
most once each time. The notifier's answer is cached a minute at the edge.
The refresh waits two seconds for the answer and draws without it past
that; a late answer redraws when it lands. On arrival the page asks
alongside its wspr.live queries, not after them, and the two seconds run
from then. The answer is still judged against the track wspr.live brought
up to date, and used in place of the request that would have followed. So
a load asks once, as it would have; only a load that finds wspr.live out
of reach asks once where it would not have asked at all.

The line is on by default. A **Predicted path** button beside the weather switch
turns it off, remembered per browser; `?f=n` in a link hides it and `?f=y`
shows it, on the same rule as `?w=`. Closed flights have no line and no
button: the balloon is nowhere, so there is nothing to predict.

## Records

The Records card, last in the column, opens a panel of the records across
every flight on the site: the longest flight, the farthest travelled, the
farthest from launch, the highest, the fastest, the most receivers on one
report and the coldest tracker, each naming the flight that holds it and
the day it was set, and under them one row per flight with the record
cells lit. A flight id means little on its own, so every row carries the
dates it flew, and every flight but the one on screen is a link to its
page. `?p=records` opens the panel from a link like any other. With one
flight on the site there is nothing to compare and no card.

Three more records are crossings, timed from first heard (the start the
longest flight counts from) to the moment a line was crossed, the fastest
holding each. The **Atlantic crossing** finishes on a coarse line
along the eastern shore of the ocean, Norway to Cape Palmas, so a balloon
that makes landfall in Africa has crossed as much as one reaching Europe,
and the Azores, Canaries and Cape Verde, on the ocean side, do not count.
Only a flight first heard west of 50°W is in the running for it. The
**half circumnavigation** and **circumnavigation** count longitude
unwrapped along the track through the date line: 180° and 360° from the
first fix, either way round. A crossing counts once a confirmed fix
is past the line. Solar trackers sleep at night, so that fix is often the
next morning's, hundreds of kilometres on; the record is instead an
estimate of when and where the line was crossed, read off the line the map
draws between the last fix short of it and the first past it (bent across
the night, as the map bends it), with the balloon taken as keeping a steady
speed across the gap. The star sits on the track where it crossed, the time
reads "≈6d 4h", and the tile's tooltip names the two fixes it was estimated
between. Most flights make
no crossing, so a crossing has no value until a flight makes it: its tile
and star appear only once some flight has, the card's "Holds N of M"
counts only the records someone holds, and the table puts every crossing
in one Crossings column, shown once there is something in it.

A record is a place as much as a number, so while the panel is open the
map carries every flight's track, in the overlay grey, with a star at the
fix where each record was set and the record on a label beside it.
Pressing a record flies the map to its star; a track or beacon opens that
flight, as an overlay does. Records set at the same fix share one star,
since two labels on one spot would cover each other: a flight whose last
fix ends both the longest flight and the farthest gets one star saying
both.

Nothing is typed in. `src/lib/records.ts` reduces each track to a summary,
one value per record and the fix it happened at, by the same code the
cards use, so a record never disagrees with the flight's own page: time
aloft counts the ghosts as the Signal card does, speed carries the floor
where the telemetry field saturated and is shown with the same trailing
`+`, and a record changes hands only when beaten, never matched, so the
earlier flight keeps a tie. The build runs it over the committed tracks and
embeds the summaries, a few numbers per flight rather than every track; the
browser runs it again over the live track, so a flight still up moves its
own records with every refresh, and over another flight's track whenever
that is on the map.

```sh
npm run records-check   # the records as the site would show them
```

## The camera

A flight whose `flights.toml` entry says `camera = "v31"` carries the
camera helper, and its page gets a Camera card under the Signal card and a
Camera panel (`?p=camera`). No other flight has either, and a page showing
one never downloads the camera code: the page opens `src/lib/camera/` with
a dynamic import, only when the flight has the field.

The camera sends a 96 × 96 grey picture in the tracker's spare slots (1, 2
and 3 of each 10-minute cycle), 22 bits a message. A picture is 372
messages and any 192 or so rebuild it, so it takes days. There is no
partial picture: the panel shows how many messages are in, and the picture
itself when the file is whole and passes its check.

- **One query per refresh**, beside the tracker's own: one row per message
  heard in the camera slots, on the channel's lane (± 50 Hz), with the
  number of stations that heard it. Two stations or more is a confirmed
  message; one is tentative and counts once the rest agree with it.
- **Decoded in the browser**, by a port of the camera project's reference
  decoder (`v31.ts`, `messages.ts`). A whole flight decodes in a few tens
  of milliseconds, so the rows are the only state and the view is rebuilt
  from them.
- **The card** says which picture is coming and how far along it is, or
  how many are whole. **The panel** has the picture (or a ring with the
  share that is in), a roll of every picture heard, one sentence on
  whether the camera is doing what it should, and a grid with one square
  per message: heard by two stations, by one, sent and not heard, not sent
  yet.
- **The first hours** of a picture have nothing on the grid. A message
  carries only the last six bits of its number; the rest comes from a
  status message, sent once in every 47. Until one is heard the messages
  are counted ("33 of ~192") and not placed.
- A closed flight is asked once. Nothing about the camera is committed to
  the repository or touched by the daily refresh.

On a camera flight the tracker gives up slot 1 to the camera in four
cycles of six, so a full position (grid square plus Basic Telemetry) comes
in two cycles of six and the rest show as grid-square-only reports.

```sh
npm run camera-check    # the port against the reference, and its speed
```

`dev/fixtures/camera-v31-vectors.json` is written by the camera project's
`tools/dashboard_fixtures.py`: simulated flights as the rows the query
returns, with what the Python decoder made of each. Any divergence fails
the check. On the dev server, `/live/<id>/?camera=demo&p=camera` shows the
panel on a simulated flight (`dev/fixtures/camera-demo.json`, not in a
build).

## The decoder

`src/lib/wspr/` is a TypeScript port of the Python in `tool/picolog/` —
`decode.ts`, `match.ts`, `channels.ts`, `query.ts`, `track.ts`. Both must
agree exactly.

```sh
npm run verify        # 67 rows of the frozen vector, field by field
```

That runs the port over `tool/tests/vectors/basic_telemetry.json`, the same
real flight day the Python is tested against, whose expected output was
verified row-by-row against the Traquito Flight Search Dashboard. Any
divergence between the two implementations fails it.

`src/lib/wspr/channels-20m.json` is generated from the frozen channel table,
never hand-edited:

```sh
npm run gen:channels  # regenerate from tool/picolog/channels_20m.csv
```

## Speeds above 94 mph

The telemetry speed field tops out at 82 knots — 94 mph — and the tracker
clamps rather than rolling over, so a balloon in the jet stream transmits 82
and stays there. That is a floor, not a reading, and taken literally it
flattens the fastest part of every flight into a straight line.

`src/lib/speed.ts` fills those fixes in from the one thing the track knows
that the tracker could not say: where the balloon actually was. It measures
the distance flown over a window centred on each saturated fix, wide enough
(40 minutes) that grid-square quantisation averages out. Where the track
has no 40 minutes to measure, as in the first reports of a morning, the fix
stays a floor and reads "94+". Below the ceiling
nothing is touched — the tracker's own GPS speed is far better than anything
positions this coarse can give.

Speeds are derived, never stored: the newest fix is the one people are
watching, it arrives with nothing after it to measure against, and its
estimate sharpens as the next reports land. So `track.json` keeps what the
tracker sent and the pass re-runs over the whole track on every refresh.

```sh
npm run speed-check   # accuracy, invariants, and the estimator vs real GPS
```

That flies synthetic balloons at known speeds through the real grid6
quantisation and checks the recovered speed (worst case 6.1 kt at every
bearing), then runs the same estimator over the committed F1B track — which
never saturated, so every fix carries the tracker's own GPS speed as ground
truth. It agrees to 3.5 kt RMS over 86 fixes.

## Run

```sh
npm install
npm run dev            # http://localhost:4321
npm run build          # static output in dist/
npm run live-check     # fetch + decode the live flight in the terminal;
                       # -- 6 F4B for a named flight, closed ones too
npm run speed-check    # derived speeds above the telemetry ceiling
npm run records-check  # the records across the committed tracks
npm run browser-check  # drive the page in Chrome: map draws, survives refresh
```

`npm run browser-check` needs a running dev server and the system Chrome. It
exists because a refresh once blanked the map and nothing in the build or the
typecheck could see it.

`npm run dev` shows real flights immediately: the data is in git, so there is
nothing to configure and no local services to start.

## Refreshing the committed data

From the repo root, against the authoritative SQLite record (the tool
installed per README.md, "Development"):

```sh
python -m picolog.run         --db tool/picolog.db --window-hours 1
python -m picolog.export_site --db tool/picolog.db
```

Both read `flights.toml` at the root by default. The export **merges** into
the committed track, so running it from a short-window database extends a
long flight rather than truncating it. `.github/workflows/ingest.yml` does
exactly this once a day and commits the result, and runs `--from-launch`
whenever `flights.toml` changes, which is what seeds a fresh instance's
track.

## Alerts

`notify/worker.ts` is a Cloudflare Worker, optional and outside the serving
path, that pushes a notification when a flight is heard again after a
silence. Every five minutes it reads `/flights.json` from the deployed site
(the checked flight list, `src/pages/flights.json.ts`), asks wspr.live for
each live flight's newest spots through the same `src/lib/wspr/` code the
browser runs, and sends through ntfy. Its one piece of state is
the newest hearing already reported per flight, in a KV key. It lives on
Cloudflare rather than in the daily GitHub Action because a cron there
fires on the minute and GitHub's runs tens of minutes late at busy hours,
which is fine for refreshing a track and useless for a wrist-tap. README.md,
"Alerts on your phone", is the walkthrough.

## Analytics

Vercel Web Analytics counts page views (one per load: toggles rewrite the
address with replaceState and the Astro component does not auto-track, so
they are not views). A view says nothing about whether anyone was there,
so `src/lib/analytics.ts` sends custom events, and only after the page has
felt a trusted pointer, touch, key or wheel input. A renderer that loads
the page and leaves, or a script calling `.click()`, sends none of them.

| Event | Properties | Sent when |
| --- | --- | --- |
| `Human` | `input` (touch/mouse/pen/key/wheel), `visit` (first/return) | the first real input on a page |
| `Engaged` | `after` (30s/2m/10m), `flight` | that much visible time after it |
| `Panel` | `panel`, `flight` | a card or chip opens a panel |
| `Chart read` | `panel`, `flight` | the pointer crosses a chart; once per panel per load |
| `Panel info` | `panel`, `flight` | a panel title's info button is opened |
| `Panel details` | `panel`, `flight` | a panel's More details is opened |
| `Range` | `range`, `panel` | a chart range is picked |
| `Days` | `via` (`tap`, `tap week`, `drag`, `step`, `map`, `range`), `days`, `flight` | days are picked on a chart, stepped, or cleared (`days` is `all`) |
| `Record` | `record`, `flight` | a record tile is pressed; the map flies to it |
| `Map moved` | `view`, `flight` | the first pan or zoom of a load |
| `Map spot` | `view`, `flight` | the first spot tooltip of a load |
| `View` / `Weather` / `Forecast` / `Overlay` | the new setting, `flight` | that switch is flipped |
| `Units` | `to` | the unit toggle |
| `Switch flight` | `via` (next/map), `to` | another flight is opened |
| `Download` | `flight` | the JSON download |
| `Outbound` | `host`, `place` | a link off the site |

Two properties each, because that is the Pro plan's limit; custom events
are not recorded on Hobby at all. `visit` comes from a date in
localStorage (`kr4ogh.seen`), so it is per browser. Visitors on `Human` is
the count of people; the rest is what they did.

The owner is left out: `?notrack=1` once in each browser sets a
localStorage flag, and an inline script in `layouts/Base.astro` then hands
the analytics a `beforeSend` that drops everything, page views included.
`?notrack=0` undoes it.

## Deploy

Vercel builds the repository root on push to `main`: Astro is detected,
nothing to configure, no secrets. The absolute origin the share cards need
comes from `[site].url` in `flights.toml`, else `SITE_URL`, else the
production host Vercel names for every build (`VERCEL_PROJECT_PRODUCTION_URL`).
`SITE_BASE` exists for a deploy under a subpath and defaults to root.
