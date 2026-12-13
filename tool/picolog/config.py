"""Site and flight configuration, read from flights.toml at the repo root.

The same file the site reads at build time (src/lib/config.ts), so the tool
and the site never disagree about what is flying. The checks here mirror
that file's, and each failure names the field and says what was expected:
the person editing flights.toml is the reader, and the first place a mistake
shows up is a failed build or a failed Actions run.

Callsign, channel, band and dates are configuration, never hardcoded.
"""

import re
import tomllib
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

# wspr.live band codes: first digits of frequency (bands table on
# https://wspr.live/).
BAND_CODES = {"20m": 14}

# Default location, relative to the repo root the tool is run from.
DEFAULT_PATH = "flights.toml"

_FLIGHT_ID = re.compile(r"^[A-Za-z0-9_-]{1,32}$")
_CALLSIGN = re.compile(r"^[A-Z0-9/]{3,10}$")
_LAUNCH_UTC = re.compile(r"^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$")
_FLIGHT_FIELDS = {
    "flight_id", "callsign", "band", "channel", "active", "launch_utc", "end_utc",
    "launch_lat", "launch_lon", "status", "close_reason", "float_m", "tracker",
    "sensor",
    # The picture format of a flight's camera. Site-only so far: the page
    # fetches and decodes the camera's messages itself (src/lib/camera/),
    # so the tool checks the value and reads nothing from it.
    "camera",
    # [[flights.spoofed]]: fixes set aside as spoofed by hand. Site-only:
    # the tool never decodes them, so it accepts them and reads nothing from
    # them; src/lib/config.ts validates them, and the site build fails on a
    # bad one.
    "spoofed",
}

# Sensors a tracker can declare. "bme280" is the Petrel tracker's board
# sensor, sent as extended telemetry in slot 3 (decode.decode_bme280_slot3).
SENSORS = ("bme280",)

# Picture formats a flight's camera can declare (src/lib/config.ts, CAMERAS).
CAMERAS = ("v31",)


class ConfigError(ValueError):
    """flights.toml is missing, malformed, or says something impossible."""


@dataclass(frozen=True)
class Site:
    callsign: str
    url: str | None = None
    repo: str | None = None
    # The flight_id the home page shows; the site chooses when None.
    featured: str | None = None


@dataclass(frozen=True)
class Flight:
    flight_id: str
    callsign: str
    band: str
    channel: int
    active: bool = True
    launch_utc: str | None = None
    # When the flight was last heard, or declared over. Nothing after it is
    # this flight's: it is what keeps two flights on one channel apart.
    end_utc: str | None = None
    launch_lat: float | None = None
    launch_lon: float | None = None
    status: str = "live"
    close_reason: str | None = None
    # Metres the balloon is expected to float at. The site's forecast uses
    # it to model the climb; the tool carries it through untouched.
    float_m: float | None = None
    # Build details for the site's Tracker panel, label -> value, in the
    # order written. The tool carries it through untouched.
    tracker: dict[str, str] | None = None
    # The sensor the tracker carries, or None for a stock tracker. With
    # "bme280" the slot-3 message is pulled, decoded and attached to each
    # fix as pressure, board temperature and humidity.
    sensor: str | None = None
    # The picture format the flight's camera sends, or None. The site shows
    # a Camera card and panel for such a flight; the tool does not read the
    # camera's messages.
    camera: str | None = None

    @property
    def band_code(self) -> int:
        return BAND_CODES[self.band]

    @property
    def launch(self) -> datetime | None:
        """launch_utc as a naive UTC datetime, the convention wspr.live
        stores and this tool queries with."""
        return _parse_utc(self.launch_utc)

    @property
    def end(self) -> datetime | None:
        """end_utc as a naive UTC datetime, or None while open-ended."""
        return _parse_utc(self.end_utc)

    def clip(self, start: datetime, end: datetime) -> tuple[datetime, datetime]:
        """The part of [start, end) that lies within this flight: after its
        launch and before its end. Empty (end <= start) when none does."""
        if self.launch is not None:
            start = max(start, self.launch)
        if self.end is not None:
            end = min(end, self.end)
        return start, end


def _parse_utc(text: str | None) -> datetime | None:
    if text is None:
        return None
    return datetime.strptime(text, "%Y-%m-%d %H:%M:%S")


def _read(path: str | Path) -> dict:
    path = Path(path)
    try:
        with open(path, "rb") as f:
            return tomllib.load(f)
    except FileNotFoundError:
        raise ConfigError(f"{path}: not found (expected at the repo root)") from None
    except tomllib.TOMLDecodeError as err:
        raise ConfigError(f"{path}: not valid TOML: {err}") from None


def _fail(where: str, msg: str) -> None:
    raise ConfigError(f"flights.toml: {where}: {msg}")


def _optional_str(entry: dict, where: str, key: str) -> str | None:
    value = entry.get(key)
    if value is None or value == "":
        return None
    if not isinstance(value, str):
        _fail(f"{where}.{key}", "must be text in quotes")
    return value


def _utc_str(entry: dict, where: str, key: str) -> str | None:
    """A "YYYY-MM-DD HH:MM:SS" UTC timestamp, or None when absent. The form
    is fixed so that two of them compare as text."""
    value = _optional_str(entry, where, key)
    if value is None:
        return None
    if not _LAUNCH_UTC.match(value):
        _fail(f"{where}.{key}", 'must look like "2026-08-30 12:44:00" (UTC, in quotes)')
    try:
        datetime.strptime(value, "%Y-%m-%d %H:%M:%S")
    except ValueError:
        _fail(f"{where}.{key}", f'"{value}" is not a real date and time')
    return value


def _optional_num(entry: dict, where: str, key: str) -> float | None:
    value = entry.get(key)
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        _fail(f"{where}.{key}", "must be a number")
    return float(value)


def _flight(entry: object, index: int) -> Flight:
    where = f"[[flights]] #{index + 1}"
    if not isinstance(entry, dict):
        _fail(where, "must be a table")
    for key in entry:
        if key not in _FLIGHT_FIELDS:
            _fail(f"{where}.{key}", "unknown field; see the comments at the top of the file")

    flight_id = entry.get("flight_id")
    if not isinstance(flight_id, str) or not _FLIGHT_ID.match(flight_id):
        _fail(f"{where}.flight_id",
              'required; letters, digits, "-" or "_" only, e.g. "F1" (it is used in the URL)')
    where = f"[[flights]] {flight_id}"

    callsign = entry.get("callsign")
    if not isinstance(callsign, str):
        _fail(f"{where}.callsign", 'required, e.g. "N0CALL"')
    callsign = callsign.strip().upper()
    if not _CALLSIGN.match(callsign):
        _fail(f"{where}.callsign", f'"{entry["callsign"]}" does not look like a callsign')

    band = entry.get("band")
    if band not in BAND_CODES:
        _fail(f"{where}.band",
              f'must be one of {sorted(BAND_CODES)} (only 20 m is supported so far)')

    channel = entry.get("channel")
    if isinstance(channel, bool) or not isinstance(channel, int) or not 0 <= channel <= 599:
        _fail(f"{where}.channel", "must be a whole number from 0 to 599 (the Traquito channel)")

    active = entry.get("active", True)
    if not isinstance(active, bool):
        _fail(f"{where}.active", "must be true or false")

    launch_utc = _utc_str(entry, where, "launch_utc")
    end_utc = _utc_str(entry, where, "end_utc")
    if launch_utc is not None and end_utc is not None and end_utc <= launch_utc:
        _fail(f"{where}.end_utc", f'"{end_utc}" is not after launch_utc "{launch_utc}"')

    status = entry.get("status", "live")
    if status not in ("live", "closed"):
        _fail(f"{where}.status", 'must be "live" or "closed"')

    float_m = _optional_num(entry, where, "float_m")
    if float_m is not None and not 0 < float_m < 50_000:
        _fail(f"{where}.float_m", "must be metres above sea level, e.g. 10700")

    launch_lat = _optional_num(entry, where, "launch_lat")
    if launch_lat is not None and not abs(launch_lat) <= 90:
        _fail(f"{where}.launch_lat", "must be degrees north, -90 to 90, e.g. 39.2645")
    launch_lon = _optional_num(entry, where, "launch_lon")
    if launch_lon is not None and not abs(launch_lon) <= 180:
        _fail(f"{where}.launch_lon", "must be degrees east, -180 to 180, e.g. -77.9759")
    if (launch_lat is None) != (launch_lon is None):
        _fail(f"{where}.{'launch_lat' if launch_lat is None else 'launch_lon'}",
              "launch_lat and launch_lon go together; set both or neither")

    sensor = _optional_str(entry, where, "sensor")
    if sensor is not None and sensor not in SENSORS:
        _fail(f"{where}.sensor", f'must be one of {list(SENSORS)}, or left out')

    camera = _optional_str(entry, where, "camera")
    if camera is not None and camera not in CAMERAS:
        _fail(f"{where}.camera", f'must be one of {list(CAMERAS)}, or left out')

    tracker = entry.get("tracker")
    if tracker is not None:
        if not isinstance(tracker, dict):
            _fail(f"{where}.tracker", "must be a table of label = value lines")
        # Same check as src/lib/config.ts: a flight setting written after the
        # [flights.tracker] header belongs to that table and would not apply.
        strayed = next((k for k in tracker if k in _FLIGHT_FIELDS), None)
        if strayed is not None:
            _fail(f"{where}.tracker.{strayed}",
                  "this is a flight setting, but it sits under [flights.tracker], "
                  "so it would be shown as a label instead of taking effect. "
                  "Move it above the [flights.tracker] line")
        tracker = {str(k): str(v) for k, v in tracker.items()}

    return Flight(
        flight_id=flight_id,
        callsign=callsign,
        band=band,
        channel=channel,
        active=active,
        launch_utc=launch_utc,
        end_utc=end_utc,
        launch_lat=launch_lat,
        launch_lon=launch_lon,
        status=status,
        close_reason=_optional_str(entry, where, "close_reason"),
        float_m=float_m,
        tracker=tracker,
        sensor=sensor,
        camera=camera,
    )


def load_flights(path: str | Path = DEFAULT_PATH) -> list[Flight]:
    """Every [[flights]] entry, in file order, validated."""
    data = _read(path)
    entries = data.get("flights", [])
    if not isinstance(entries, list):
        _fail("flights", "must be written as [[flights]] tables")
    flights = [_flight(entry, i) for i, entry in enumerate(entries)]
    seen: set[str] = set()
    for f in flights:
        if f.flight_id in seen:
            _fail(f"[[flights]] {f.flight_id}", "flight_id used twice")
        seen.add(f.flight_id)
    return flights


def load_site(path: str | Path = DEFAULT_PATH) -> Site:
    """The [site] table."""
    data = _read(path)
    site = data.get("site")
    if not isinstance(site, dict):
        _fail("[site]", "required: a [site] table with at least a callsign")
    callsign = site.get("callsign")
    if not isinstance(callsign, str) or not _CALLSIGN.match(callsign.strip().upper()):
        _fail("[site].callsign", 'required, e.g. "N0CALL"')
    featured = _optional_str(site, "[site]", "featured")
    if featured is not None:
        # Mirrors src/lib/config.ts: the featured flight has to be on the
        # site, which export_site.py defines as active or closed.
        flights = {f.flight_id: f for f in load_flights(path)}
        f = flights.get(featured)
        if f is None:
            _fail("[site].featured",
                  f'"{featured}" is not the flight_id of any [[flights]] entry')
        if not f.active and f.status != "closed":
            _fail("[site].featured", f"{featured} has active = false, so it is not on the site")
    return Site(
        callsign=callsign.strip().upper(),
        url=_optional_str(site, "[site]", "url"),
        repo=_optional_str(site, "[site]", "repo"),
        featured=featured,
    )
