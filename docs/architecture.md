# Architecture

## The three-store split

| Store | Role | Holds | Loss tolerance |
|-------|------|-------|----------------|
| SQLite (local, `*.db`) | **The record** | Raw spots (append-only), pull coverage, derived telemetry | None. This is the authoritative flight record. |
| git (this repo) | **The archive and the site's data** | Code, channel table, test vectors, and the committed track each page ships with | None, but everything in it is reproducible or frozen-by-choice. |
| wspr.live | **The live source** | Every raw spot, queried by the visitor's browser | Total. If it is unreachable the page still renders its committed track. |

Why three stores rather than one:

- **SQLite is the record** because the mission constraint is "no network, no
  credentials, still correct." Everything derivable (the `telemetry` table)
  can be dropped and rebuilt from raw spots; raw spots are never updated or
  deleted (enforced with triggers). The `pulls` table records what was asked
  of wspr.live and when, which is what lets the tool distinguish "window never
  queried" from "balloon was silent" — the Fail/Wounded scoring depends on
  that distinction.
- **git is the archive** because a closed flight should render forever without
  any database. It holds
  `flights.toml`, the flight list the site and the tool both read, and
  `src/data/tracks/`, written by `picolog.export_site`: each flight's decoded
  track, which the site bundles into the page so a visitor sees the balloon
  on first paint with no round trip, and beside it the flight's ghosts, the
  slots heard without telemetry (docs/partial-spots.md).
- **wspr.live is the live source** because a live tracker must not depend on
  anything of ours being awake. The page queries it directly from the
  browser (it sends `access-control-allow-origin: *`) and decodes in place,
  using a TypeScript port of the same decoder, validated row-for-row against
  the same frozen vector (`dev/verify-port.ts`, `npm run verify`). A
  visitor therefore sees the newest fix that exists anywhere, whether or not
  the operator's machine is on and whether or not the scheduled export ran.

There is deliberately no database in the serving path. An earlier design put
a Supabase cache between the tool and the site; it made the site only as
fresh as the last scheduled write (30-45 minutes, since GitHub's cron runs
late), and it required publishing an API key in the page. Querying the source
directly is both fresher and simpler. The sink, its schema and its
credentials have been removed: nothing in this repo now holds a secret.

## Closed flights

A closed flight keeps its page at `/live/<flight_id>/`, built from its
committed track in `src/data/tracks/` exactly as a live one is, and serves
that track raw at `/live/<flight_id>/track.json`. Once the flight is closed
nothing pulls for it again, so the page renders from git alone, forever.

An earlier design called for a separate archive export on close:
`flights/<flight_id>/track.json` plus a hand-written `flight.mdx` outcome
page. It was never built and has been dropped. The committed track already
renders a closed flight with no database, and the site carries no outcome
pages; Pass / Fail / Wounded / Closed are the tool's scoring terms, not site
content.

`speed_kt` in the committed track is what the tracker sent and nothing else.
The field saturates at 82 kt (see docs/telemetry-format.md), so on a fast
flight it is a floor rather than a reading, and the site derives the real
speed from the distance flown around each saturated fix. That derivation is
deliberately not stored: it depends on the fixes either side of a point, and
the newest fix — the one anyone is actually watching — has none after it
yet. Storing it would freeze the worst version of it. `src/lib/speed.ts`
recomputes it over the whole track every time the track changes, in the
browser and at build time alike.

Fixes are paired in two tiers (docs/cross-receiver-pairing.md). The
**confirmed** tier is the same-station fingerprint every fix used to need.
The **inferred** tier takes telemetry heard by a different station from
the Regular message, when it passes stricter checks and is the only
candidate. Both the tool and the browser run both tiers. The committed
track marks an inferred fix with `tier` and `pairing` and leaves a
confirmed one exactly as it was. The site draws inferred fixes as rings,
reads them on the cards and the forecast, and leaves them out of records.

GPS-spoofed fixes are handled the same way. Over parts of the Middle East
the tracker's GPS can be spoofed, and it then reports a fake position,
usually the spoofer's own spot on the ground. The committed track and
`/live/<id>/track.json` keep those fixes exactly as sent. `src/lib/spoof.ts`
sets them aside before anything else reads the track. A fix is set aside
when its BME280 pressure altitude and its GPS altitude are more than 3 km
apart, or when the balloon could not have reached it from the last good fix:
300 kt across the ground, 4 m/s of climb, or a drop to ground level in one
step. The last is what catches a spoof on a tracker with no pressure sensor,
since a spoofer near enough to reach still has its ground twelve kilometres
down. A balloon falling fast is not taken for one: it passes through the
heights in between, and a fast drop that ends above any ground, or that the
next fix carries lower still, is believed. While a spoof goes on, further
fixes at the spoofer's height stay set aside however long it lasts. A
spoofer first heard after a long silence passes those tests, as a balloon
that came down in the night would; it is believed until a fix back at float
arrives, and is then set aside with the rest when its fixes were all at
ground level and all at one height. Its
ghosts go with it. A spoofed fix is not drawn and feeds no
stat, record or forecast. It still counts as the tracker being heard, so
"last heard" and time aloft stay true while the spoof lasts, and the footer
says that the position shown is from before it. The pass runs before the
speed pass, since a speed measured across a spoofed fix would be measuring
the jump to the spoofer and back.

`?spoofing=normal` turns detection off for the page: the spoofed fixes are
on the track like any other and feed every number, as before any of this
existed. `?spoofing=show` draws them anyway, for the reader who wants to see the
spoof. Each one is a rose ring where the GPS put it, with a dashed detour
from the last true fix out to it and back to the next. Spoofed fixes in
the same grid square share one ring, whose tooltip gives the GPS's claim
next to the pressure sensor's reading. The Signal panel's "GPS spoofed"
line toggles it. It changes only what is drawn, never what is counted, and
it is not remembered between visits.
