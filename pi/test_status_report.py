import os
import sys
import tempfile
import unittest
from pathlib import Path

_PI_DIR = Path(__file__).resolve().parent
if str(_PI_DIR) not in sys.path:
    sys.path.insert(0, str(_PI_DIR))

from status_report import StatusReporter  # noqa: E402

NOW = 1_800_000_000.0


class StatusReporterTest(unittest.TestCase):
    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.segments = Path(self._temp.name)
        self.sent: list[dict] = []
        self.reporter = StatusReporter(
            self.segments, self.sent.append, clock=lambda: NOW
        )

    def _segment(self, age_seconds: float) -> None:
        path = self.segments / "seg_1.mp4"
        path.write_bytes(b"x")
        os.utime(path, (NOW - age_seconds, NOW - age_seconds))

    def test_not_streaming_without_segments(self) -> None:
        self.assertEqual(self.reporter.body(), {"cameraStreaming": False})

    def test_streaming_only_while_segments_are_fresh(self) -> None:
        self._segment(10)
        self.assertTrue(self.reporter.body()["cameraStreaming"])
        self._segment(600)
        self.assertFalse(self.reporter.body()["cameraStreaming"])

    def test_reports_the_last_upload_and_later_failures(self) -> None:
        self.reporter.note_upload(True)
        self.reporter.note_upload(False)

        self.assertTrue(self.reporter.report_once())

        self.assertEqual(
            self.sent,
            [
                {
                    "cameraStreaming": False,
                    "lastUploadOk": False,
                    "lastUploadAt": "2027-01-15T08:00:00Z",
                }
            ],
        )

    def test_a_failed_send_is_swallowed(self) -> None:
        def refuse(_body: dict) -> None:
            raise OSError("offline")

        reporter = StatusReporter(self.segments, refuse)

        self.assertFalse(reporter.report_once())


if __name__ == "__main__":
    unittest.main()
