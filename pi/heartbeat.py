"""Dead-man's-switch ping sent while the porch recorder is capturing."""

from __future__ import annotations

import http.client
import threading
import time
import urllib.request
from collections.abc import Callable
from pathlib import Path

HEARTBEAT_INTERVAL_SECONDS = 300.0
HEARTBEAT_FRESH_SECONDS = 60.0


def newest_mtime(directory: Path, pattern: str = "seg_*.mp4") -> float | None:
    newest: float | None = None
    for path in directory.glob(pattern):
        try:
            modified = path.stat().st_mtime
        except OSError:
            continue
        if newest is None or modified > newest:
            newest = modified
    return newest


def send_ping(url: str) -> None:
    try:
        with urllib.request.urlopen(url, timeout=10) as response:
            response.read()
    except (OSError, ValueError, http.client.HTTPException) as error:
        # The URL is a secret token, so only the error type is logged.
        print(f"heartbeat failed: {type(error).__name__}")


def send_ping_in_background(url: str) -> None:
    threading.Thread(target=send_ping, args=(url,), daemon=True).start()


class Heartbeat:
    """
    Ping a dead-man's-switch URL while new segments are reaching disk.

    The monitoring service alerts when the pings stop, which also covers the
    host being off or offline.
    """

    def __init__(
        self,
        url: str,
        segment_dir: Path,
        *,
        interval_seconds: float = HEARTBEAT_INTERVAL_SECONDS,
        fresh_seconds: float = HEARTBEAT_FRESH_SECONDS,
        send: Callable[[str], None] = send_ping_in_background,
        clock: Callable[[], float] = time.time,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self.url = url
        self.segment_dir = segment_dir
        self._interval = interval_seconds
        self._fresh = fresh_seconds
        self._send = send
        self._clock = clock
        self._monotonic = monotonic
        self._last_sent: float | None = None

    def beat(self) -> bool:
        """Send when due and capture is healthy. Returns True when sent."""
        if not self.url:
            return False
        now = self._clock()
        # A wall clock set backwards must not silence the pings.
        tick = self._monotonic()
        if self._last_sent is not None and tick - self._last_sent < self._interval:
            return False
        modified = newest_mtime(self.segment_dir)
        if modified is None or now - modified > self._fresh:
            return False
        self._last_sent = tick
        self._send(self.url)
        return True
