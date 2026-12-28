"""Once-a-minute check-in that drives the public status lights."""

from __future__ import annotations

import threading
import time
from collections.abc import Callable
from datetime import datetime, timezone
from pathlib import Path

from heartbeat import newest_mtime

REPORT_INTERVAL_SECONDS = 60.0
# The feeder stops writing segments while it uploads a visit, so allow for that.
STREAMING_FRESH_SECONDS = 150.0


class StatusReporter:
    """
    Report whether new segments are reaching disk, on a thread of its own so a
    stuck or retrying capture loop cannot silence the check-in.
    """

    def __init__(
        self,
        segment_dir: Path,
        send: Callable[[dict], object],
        *,
        interval_seconds: float = REPORT_INTERVAL_SECONDS,
        fresh_seconds: float = STREAMING_FRESH_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.segment_dir = segment_dir
        self._send = send
        self._interval = interval_seconds
        self._fresh = fresh_seconds
        self._clock = clock
        self._upload: dict = {}

    def note_upload(self, ok: bool) -> None:
        upload = dict(self._upload, lastUploadOk=ok)
        if ok:
            moment = datetime.fromtimestamp(self._clock(), tz=timezone.utc)
            upload["lastUploadAt"] = moment.strftime("%Y-%m-%dT%H:%M:%SZ")
        self._upload = upload

    def body(self) -> dict:
        modified = newest_mtime(self.segment_dir)
        streaming = modified is not None and self._clock() - modified <= self._fresh
        return {"cameraStreaming": streaming, **self._upload}

    def report_once(self) -> bool:
        try:
            self._send(self.body())
        except Exception as error:
            # A failed check-in must never take the recorder down.
            print(f"status report failed: {type(error).__name__}")
            return False
        return True

    def start(self) -> None:
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        while True:
            self.report_once()
            time.sleep(self._interval)
