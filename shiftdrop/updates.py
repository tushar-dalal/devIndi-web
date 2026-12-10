"""Update checks against devindi.in.

Shared by devIndi's Python apps (Shotly, ShiftDrop): keep the two copies identical.
Each app has a small feed on the website, https://devindi.in/updates/<app>.json, for example:

    {
      "app": "shotly",
      "version": "1.0.1",
      "released": "2026-12-11",
      "notes": "One or two sentences about what's new.",
      "page": "https://devindi.in/shotly/",
      "downloads": {
        "windows":   {"url": "https://github.com/tushar-dalal/devIndi-web/releases/download/shotly-v1.0.1/Shotly-Setup.exe",
                      "sha256": "<64 hex characters>", "install": true},
        "mac-arm64": {"url": "https://github.com/.../ShiftDrop-1.2.0-mac-arm64.dmg"},
        "linux":     {"url": "https://github.com/.../ShiftDrop-1.2.0-linux-x86_64.tar.gz"}
      }
    }

The app downloads that one file about once a day. Nothing about the user is sent: it's a plain web
request (the user agent names the app and its version). When the feed's version is newer:
  * a download with "install": true (a Windows setup .exe) is downloaded, its SHA-256 checked, and run;
  * anything else (a portable .exe, .dmg, AppImage, .tar.gz) is opened in the browser.
Only links on devindi.in or the devIndi-web GitHub releases are ever followed.
"""
from __future__ import annotations

import hashlib
import json
import os
import platform as _platform
import re
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from dataclasses import dataclass
from typing import Callable

FEED_URL = "https://devindi.in/updates/{app}.json"
ALLOWED_PREFIXES = (
    "https://devindi.in/",
    "https://github.com/tushar-dalal/devIndi-web/releases/download/",
)
CHECK_EVERY = 20 * 3600            # about once a day
MAX_FEED_BYTES = 64 * 1024
MAX_DOWNLOAD_BYTES = 600 * 1024 * 1024
# Where to look in "downloads" for each platform, most specific first.
_PLATFORM_KEYS = {
    "windows": ("windows",),
    "windows-portable": ("windows-portable",),
    "mac-arm64": ("mac-arm64", "mac"),
    "mac-x64": ("mac-x64", "mac"),
    "linux-appimage": ("linux-appimage", "linux"),
    "linux": ("linux",),
}


class UpdateError(Exception):
    """A message that can be shown to the user as-is."""


@dataclass(frozen=True)
class Update:
    version: str
    notes: str
    page: str          # the app's page on devindi.in
    url: str           # what to download (or open, when install is False)
    sha256: str        # required when install is True
    install: bool      # True: download, verify and run it; False: open url in the browser


# ---- versions and platforms -----------------------------------------------------
def parse_version(v: str) -> tuple[int, int, int]:
    """'1.2' -> (1, 2, 0); '1.0.1-beta' -> (1, 0, 1). Raises ValueError if there's no number."""
    m = re.match(r"^\s*v?(\d+)(?:\.(\d+))?(?:\.(\d+))?", str(v))
    if not m:
        raise ValueError(f"not a version: {v!r}")
    return tuple(int(x or 0) for x in m.groups())  # type: ignore[return-value]


def is_newer(latest: str, current: str) -> bool:
    try:
        return parse_version(latest) > parse_version(current)
    except ValueError:
        return False


def platform_key() -> str:
    if sys.platform.startswith("win"):
        return "windows"
    if sys.platform == "darwin":
        return "mac-arm64" if _platform.machine().lower() in ("arm64", "aarch64") else "mac-x64"
    return "linux-appimage" if os.environ.get("APPIMAGE") else "linux"


def due(last_check: float, now: float | None = None) -> bool:
    now = time.time() if now is None else now
    return not last_check or now - last_check >= CHECK_EVERY or last_check > now + 3600  # clock went back


def _allowed(url: object) -> bool:
    return isinstance(url, str) and url.startswith(ALLOWED_PREFIXES) and not any(c in url for c in "\r\n ")


# ---- reading the feed -----------------------------------------------------------
def parse_feed(feed: object, app: str, current: str, platform: str | None = None) -> Update | None:
    """The update this copy should offer, or None (up to date, or the feed doesn't make sense)."""
    if not isinstance(feed, dict) or feed.get("app") != app:
        return None
    version = feed.get("version")
    if not isinstance(version, str) or not is_newer(version, current):
        return None
    page = feed.get("page") if _allowed(feed.get("page")) else "https://devindi.in/"
    notes = feed.get("notes") if isinstance(feed.get("notes"), str) else ""
    downloads = feed.get("downloads") if isinstance(feed.get("downloads"), dict) else {}
    platform = platform or platform_key()
    for key in _PLATFORM_KEYS.get(platform, (platform,)):
        dl = downloads.get(key)
        if not isinstance(dl, dict) or not _allowed(dl.get("url")):
            continue
        sha = str(dl.get("sha256") or "").strip().lower()
        install = (dl.get("install") is True and platform == "windows"
                   and re.fullmatch(r"[0-9a-f]{64}", sha) is not None)
        return Update(version, notes[:2000], page, dl["url"], sha if install else "", install)
    # Nothing for this platform: point at the app's page instead.
    return Update(version, notes[:2000], page, page, "", False)


def _user_agent(app: str, current: str) -> str:
    return f"devIndi-{app}/{current} ({platform_key()})"


def _fetch_json(url: str, user_agent: str, timeout: float) -> object:
    req = urllib.request.Request(url, headers={"User-Agent": user_agent, "Accept": "application/json",
                                               "Cache-Control": "no-cache"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            body = r.read(MAX_FEED_BYTES + 1)
    except urllib.error.HTTPError as e:
        if e.code == 404:
            return None  # no feed published for this app yet
        raise ConnectionError(f"The update server answered with an error ({e.code}).")
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ConnectionError("Couldn't reach devindi.in to check for updates.")
    if len(body) > MAX_FEED_BYTES:
        return None
    try:
        return json.loads(body.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        return None


def check(app: str, current: str, *, platform: str | None = None, timeout: float = 10,
          fetch: Callable[[str, str, float], object] | None = None) -> Update | None:
    """Ask devindi.in whether there's a newer version. Raises ConnectionError when offline."""
    fetch = fetch or _fetch_json
    feed = fetch(FEED_URL.format(app=app), _user_agent(app, current), timeout)
    return parse_feed(feed, app, current, platform)


# ---- downloading and running an installer ------------------------------------------
def _open_stream(url: str, user_agent: str, timeout: float):
    req = urllib.request.Request(url, headers={"User-Agent": user_agent})
    return urllib.request.urlopen(req, timeout=timeout)


def download(update: Update, app: str, current: str, *, dest_dir: str | None = None,
             progress: Callable[[int, int], bool] | None = None, timeout: float = 30,
             opener: Callable[[str, str, float], object] | None = None) -> str:
    """Download update.url, check its SHA-256 and return the file's path.

    progress(done_bytes, total_bytes or 0) is called as it goes; return False from it to cancel.
    Raises UpdateError (bad file, cancelled) or ConnectionError (offline).
    """
    if not update.install or not update.sha256:
        raise UpdateError("This update can't be installed automatically. Download it from the website.")
    name = re.sub(r"[^A-Za-z0-9._-]", "_", update.url.rsplit("/", 1)[-1]) or "setup.exe"
    folder = dest_dir or tempfile.mkdtemp(prefix=f"{app}-update-")
    path = os.path.join(folder, name)
    digest = hashlib.sha256()
    done = 0
    opener = opener or _open_stream
    try:
        resp = opener(update.url, _user_agent(app, current), timeout)
    except urllib.error.HTTPError as e:
        raise UpdateError(f"The download isn't available ({e.code}). Try again later, or download it "
                          f"from {update.page}")
    except (urllib.error.URLError, TimeoutError, OSError):
        raise ConnectionError("Couldn't download the update. Check your internet connection.")
    try:
        total = int(getattr(resp, "headers", {}).get("Content-Length") or 0)
        with resp, open(path, "wb") as f:
            while True:
                try:
                    chunk = resp.read(256 * 1024)
                except (TimeoutError, OSError):
                    raise ConnectionError("The download stopped. Check your internet connection and try again.")
                if not chunk:
                    break
                done += len(chunk)
                if done > MAX_DOWNLOAD_BYTES:
                    raise UpdateError("The download is far bigger than expected, so it was stopped.")
                digest.update(chunk)
                f.write(chunk)
                if progress and progress(done, total) is False:
                    raise UpdateError("Update cancelled.")
        if digest.hexdigest() != update.sha256:
            raise UpdateError("The downloaded file didn't match the expected fingerprint, so it wasn't run. "
                              "Try again later, or download it from the website.")
    except BaseException:
        try:
            os.remove(path)
        except OSError:
            pass
        raise
    return path


def run_installer(path: str) -> None:
    """Start the downloaded installer on its own, so this app can quit and be replaced."""
    if not sys.platform.startswith("win"):
        raise UpdateError("Automatic install only works on Windows.")
    flags = getattr(subprocess, "DETACHED_PROCESS", 0) | getattr(subprocess, "CREATE_NEW_PROCESS_GROUP", 0)
    subprocess.Popen([path], close_fds=True, creationflags=flags, cwd=os.path.dirname(path))
