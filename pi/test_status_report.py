import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

_PI_DIR = Path(__file__).resolve().parent
if str(_PI_DIR) not in sys.path:
    sys.path.insert(0, str(_PI_DIR))

import status_report  # noqa: E402
from status_report import StatusReporter  # noqa: E402

NOW = 1_800_000_000.0


class StatusReporterTest(unittest.TestCase):
    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.segments = Path(self._temp.name)
        self.sent: list[dict] = []
        self.now = NOW
        self.reporter = self._reporter()

    def _reporter(self, **options) -> StatusReporter:
        return StatusReporter(
            self.segments, self.sent.append, clock=lambda: self.now, **options
        )

    def _segment(self, age_seconds: float) -> None:
        path = self.segments / "seg_1.mp4"
        path.write_bytes(b"x")
        os.utime(path, (self.now - age_seconds, self.now - age_seconds))

    def test_streaming_only_while_segments_are_fresh(self) -> None:
        self.assertFalse(self.reporter.body()["cameraStreaming"])
        self._segment(10)
        self.assertTrue(self.reporter.body()["cameraStreaming"])
        self.now += 600
        self.assertFalse(self.reporter.body()["cameraStreaming"])

    def test_says_nothing_about_a_quiet_camera_while_starting(self) -> None:
        self.assertFalse(self.reporter.report_once())
        self.assertTrue(self.reporter.report_once(force=True))
        self.now += status_report.STARTUP_GRACE_SECONDS
        self.assertTrue(self.reporter.report_once())
        self.assertEqual(self.sent, [{"cameraStreaming": False}] * 2)

    def test_holds_the_answer_while_capture_is_paused(self) -> None:
        self._segment(10)
        with self.reporter.hold():
            (self.segments / "seg_1.mp4").unlink()
            self.now += 600
            self.assertTrue(self.reporter.body()["cameraStreaming"])
        self.assertTrue(self.reporter.body()["cameraStreaming"])
        self.now += 600
        self.assertFalse(self.reporter.body()["cameraStreaming"])

    def test_remembers_the_last_upload_across_a_restart(self) -> None:
        state = self.segments / "state" / "last-upload.txt"
        first = self._reporter(state_path=state)
        first.note_upload(True)
        first.note_upload(False)
        self.assertEqual(first.body()["lastUploadOk"], False)
        first.clear_upload_failure()
        self.assertNotIn("lastUploadOk", first.body())

        second = self._reporter(state_path=state)
        self.assertEqual(second.body()["lastUploadAt"], "2027-01-15T08:00:00Z")

    def test_a_failed_send_is_swallowed_and_names_the_status(self) -> None:
        class Refused(OSError):
            code = 403

        def refuse(_body: dict) -> None:
            raise Refused()

        reporter = StatusReporter(self.segments, refuse)

        with mock.patch("builtins.print") as printed:
            self.assertFalse(reporter.report_once(force=True))
        printed.assert_called_once_with("status report failed: Refused 403")

    def test_the_loop_keeps_sending(self) -> None:
        sleeps: list[float] = []

        def stop_after_two(seconds: float) -> None:
            sleeps.append(seconds)
            if len(sleeps) == 2:
                raise KeyboardInterrupt

        self._segment(10)
        with mock.patch.object(status_report.time, "sleep", stop_after_two):
            with self.assertRaises(KeyboardInterrupt):
                self.reporter._run()

        self.assertEqual(len(self.sent), 2)
        self.assertEqual(sleeps, [status_report.REPORT_INTERVAL_SECONDS] * 2)


if __name__ == "__main__":
    unittest.main()
