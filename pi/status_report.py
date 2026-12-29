"""Once-a-minute check-in that drives the public status lights."""

from __future__ import annotations

import contextlib
import re
import threading
import time
from collections.abc import Callable, Iterator
from datetime import datetime, timezone
from pathlib import Path

from heartbeat import newest_mtime

REPORT_INTERVAL_SECONDS = 60.0
# A skipped or failed check-in is tried again sooner.
RETRY_INTERVAL_SECONDS = 10.0
STREAMING_FRESH_SECONDS = 150.0
# No video has reached disk yet just after a start, which is not a dead camera.
STARTUP_GRACE_SECONDS = 60.0
_UPLOAD_TIME_FORMAT = "%Y-%m-%dT%H:%M:%SZ"
_UPLOAD_TIME_PATTERN = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$")


def error_detail(error: BaseException) -> str:
    """Error type and HTTP status only. Messages can carry secret URLs."""
    code = getattr(error, "code", None)
    name = type(error).__name__
    return f"{name} {code}" if isinstance(code, int) else name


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
        state_path: Path | None = None,
        interval_seconds: float = REPORT_INTERVAL_SECONDS,
        fresh_seconds: float = STREAMING_FRESH_SECONDS,
        grace_seconds: float = STARTUP_GRACE_SECONDS,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.segment_dir = segment_dir
        self._send = send
        self._state_path = state_path
        self._interval = interval_seconds
        self._fresh = fresh_seconds
        self._grace = grace_seconds
        self._clock = clock
        self._started_at = clock()
        self._seen_at: float | None = None
        self._held: bool | None = None
        self._upload: dict = self._load_upload()

    def note_upload(self, ok: bool) -> None:
        upload = dict(self._upload, lastUploadOk=ok)
        if ok:
            moment = datetime.fromtimestamp(self._clock(), tz=timezone.utc)
            upload["lastUploadAt"] = moment.strftime(_UPLOAD_TIME_FORMAT)
            self._save_upload(upload["lastUploadAt"])
        self._upload = upload

    def clear_upload_failure(self) -> None:
        """Nothing is waiting to be sent any more."""
        self._upload = {
            key: value for key, value in self._upload.items() if key != "lastUploadOk"
        }

    @contextlib.contextmanager
    def hold(self) -> Iterator[None]:
        """Keep the current answer while capture is deliberately paused."""
        streaming = self._streaming()
        self._held = streaming
        try:
            yield
        finally:
            self._held = None
            if streaming:
                # Gives the next capture time to write its first segment.
                self._seen_at = self._clock()

    def body(self) -> dict:
        return {"cameraStreaming": self._streaming(), **self._upload}

    def report_once(self, *, force: bool = False) -> bool:
        body = self.body()
        starting = self._clock() - self._started_at < self._grace
        if not force and starting and not body["cameraStreaming"]:
            return False
        try:
            self._send(body)
        except Exception as error:
            # A failed check-in must never take the recorder down.
            print(f"status report failed: {error_detail(error)}")
            return False
        return True

    def start(self) -> None:
        threading.Thread(target=self._run, daemon=True).start()

    def _run(self) -> None:
        while True:
            sent = self.report_once()
            time.sleep(self._interval if sent else RETRY_INTERVAL_SECONDS)

    def _streaming(self) -> bool:
        if self._held is not None:
            return self._held
        modified = newest_mtime(self.segment_dir)
        if modified is not None and (self._seen_at is None or modified > self._seen_at):
            self._seen_at = modified
        return self._seen_at is not None and self._clock() - self._seen_at <= self._fresh

    def _load_upload(self) -> dict:
        if self._state_path is None:
            return {}
        try:
            value = self._state_path.read_text(encoding="utf-8").strip()
        except OSError:
            return {}
        return {"lastUploadAt": value} if _UPLOAD_TIME_PATTERN.match(value) else {}

    def _save_upload(self, value: str) -> None:
        if self._state_path is None:
            return
        try:
            self._state_path.parent.mkdir(parents=True, exist_ok=True)
            self._state_path.write_text(value, encoding="utf-8")
        except OSError as error:
            print(f"could not save last upload time: {type(error).__name__}")
