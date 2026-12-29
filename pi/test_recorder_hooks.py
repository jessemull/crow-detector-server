"""The recorders' check-in, retry and clean-up wiring (no network or camera)."""

import importlib.util
import os
import sys
import tempfile
import threading
import time
import unittest
import urllib.error
from pathlib import Path
from unittest import mock

_PI_DIR = Path(__file__).resolve().parent
if str(_PI_DIR) not in sys.path:
    sys.path.insert(0, str(_PI_DIR))

from record_on_motion_lib import BackgroundJob  # noqa: E402


def load(file_name: str, name: str):
    spec = importlib.util.spec_from_file_location(name, _PI_DIR / file_name)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def refused(code: int) -> urllib.error.HTTPError:
    return urllib.error.HTTPError("https://api.example", code, "no", {}, None)


class _Temp(unittest.TestCase):
    def temp(self) -> Path:
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        return Path(temp.name)


class PorchHookTests(_Temp):
    def setUp(self) -> None:
        self.recorder = load("record-on-motion.py", "porch_hooks")
        self.recorder.OUTPUT_DIR = self.temp()
        self.reporter = mock.Mock()

    def _clip(self) -> Path:
        path = self.recorder.OUTPUT_DIR / "clip-1.mp4"
        path.write_bytes(b"x")
        return path

    def test_a_failed_upload_is_kept_and_sent_later(self) -> None:
        with (
            mock.patch.object(self.recorder, "upload_clip", side_effect=OSError),
            mock.patch.object(self.recorder.time, "sleep"),
        ):
            self.assertFalse(self.recorder.upload_and_remove(self._clip()))
        self.assertEqual(len(self.recorder.pending_clips()), 1)

        with (
            mock.patch.object(self.recorder, "upload_clip", return_value="porch/a.mp4"),
            mock.patch.object(
                self.recorder, "report_recorded_with_retries", return_value=True
            ),
        ):
            self.recorder.retry_and_report(self.reporter)

        self.assertEqual(self.recorder.pending_clips(), [])
        self.reporter.note_upload.assert_called_once_with(True)

    def test_an_unsent_count_report_is_retried(self) -> None:
        with (
            mock.patch.object(self.recorder, "upload_clip", return_value="porch/a.mp4"),
            mock.patch.object(
                self.recorder, "report_recorded_with_retries", return_value=False
            ),
        ):
            self.assertTrue(self.recorder.upload_and_remove(self._clip()))
        with mock.patch.object(
            self.recorder, "report_recorded_with_retries", return_value=True
        ) as report:
            self.recorder.retry_pending()

        report.assert_called_once_with("porch/a.mp4", attempts=1)
        self.assertEqual(list(self.recorder.pending_dir().glob("*.key")), [])

    def test_an_empty_count_note_is_dropped(self) -> None:
        self.recorder.park_count_report(self._clip(), "")
        with mock.patch.object(
            self.recorder, "report_recorded_with_retries"
        ) as report:
            self.recorder.retry_pending()

        report.assert_not_called()
        self.assertEqual(list(self.recorder.pending_dir().glob("*.key")), [])

    def test_an_old_clip_is_given_up_and_the_warning_cleared(self) -> None:
        self.recorder.park_clip(self._clip())
        old = time.time() - self.recorder.PENDING_TTL_SECONDS - 60
        os.utime(self.recorder.pending_clips()[0], (old, old))

        self.recorder.retry_and_report(self.reporter)

        self.assertEqual(self.recorder.pending_clips(), [])
        self.reporter.clear_upload_failure.assert_called_once_with()

    def test_the_loop_starts_the_reporter_and_reports_a_dead_camera(self) -> None:
        recorder = self.recorder
        recorder.API_BASE_URL = "https://api.example"
        with (
            mock.patch.object(recorder, "require_ffmpeg", return_value="ffmpeg"),
            mock.patch.object(recorder, "pipeline_rtsp_url", return_value="rtsp://x"),
            mock.patch.object(
                recorder, "ContinuousRetainPipeline", side_effect=RuntimeError
            ),
            mock.patch.object(recorder, "StatusReporter") as reporter,
            mock.patch("builtins.print"),
        ):
            with self.assertRaises(RuntimeError):
                recorder.run_loop()

        reporter.return_value.start.assert_called_once_with()
        reporter.return_value.report_once.assert_called_once_with(force=True)


class FeederHookTests(_Temp):
    def setUp(self) -> None:
        self.feeder = load("feeder-recorder.py", "feeder_hooks")
        self.feeder.STAGING_DIR = self.temp()

    def test_visits_mode_starts_the_reporter(self) -> None:
        self.feeder.API_BASE_URL = "https://api.example"
        key = self.temp() / "key.pem"
        key.write_text("k")
        self.feeder.PRIVATE_KEY_PATH = key
        with (
            mock.patch.object(sys, "argv", ["feeder", "--visits"]),
            mock.patch.object(self.feeder.signal, "signal"),
            mock.patch.object(self.feeder, "StatusReporter") as reporter,
            mock.patch.object(
                self.feeder, "handle_visit_once", side_effect=KeyboardInterrupt
            ),
        ):
            with self.assertRaises(KeyboardInterrupt):
                self.feeder.main()

        reporter.return_value.start.assert_called_once_with()

    def test_a_visit_the_api_refused_is_sent_again(self) -> None:
        self.feeder.park_visit(1, {"videoKey": "feeder/a.mp4"})
        with mock.patch.object(self.feeder, "api_json", side_effect=refused(503)):
            self.feeder.retry_pending_visits()
        self.assertEqual(len(list(self.feeder.pending_visits_dir().iterdir())), 1)

        with mock.patch.object(self.feeder, "api_json") as api:
            self.feeder.retry_pending_visits()

        api.assert_called_once_with(
            "POST", "/feeder/visits", {"videoKey": "feeder/a.mp4"}
        )
        self.assertEqual(list(self.feeder.pending_visits_dir().iterdir()), [])

    def test_an_unreadable_note_does_not_block_the_next(self) -> None:
        self.feeder.park_visit(2, {"videoKey": "feeder/b.mp4"})
        (self.feeder.pending_visits_dir() / "1.json").write_text("")

        with mock.patch.object(self.feeder, "api_json") as api, mock.patch(
            "builtins.print"
        ):
            self.feeder.retry_pending_visits()

        api.assert_called_once_with(
            "POST", "/feeder/visits", {"videoKey": "feeder/b.mp4"}
        )
        self.assertEqual(list(self.feeder.pending_visits_dir().iterdir()), [])

    def test_waiting_drops_old_segments_only(self) -> None:
        old = self.feeder.STAGING_DIR / "old.mp4"
        new = self.feeder.STAGING_DIR / "new.mp4"
        for path in (old, new):
            path.write_bytes(b"x")
        pipeline = mock.Mock()
        pipeline.refresh_segment_index.return_value = [
            (old, time.time() - 600),
            (new, time.time()),
        ]

        self.feeder.tidy_while_waiting(pipeline, 60)

        self.assertFalse(old.exists())
        self.assertTrue(new.exists())


class BackgroundJobTests(unittest.TestCase):
    def test_runs_off_the_caller_one_at_a_time(self) -> None:
        job = BackgroundJob()
        release = threading.Event()

        self.assertTrue(job.start(release.wait))
        self.assertFalse(job.start(release.wait))

        release.set()
        job.wait(5)
        self.assertTrue(job.start(release.wait))
        job.wait(5)


class RelayAckTests(_Temp):
    def test_a_permanent_refusal_is_not_retried(self) -> None:
        relay = load("feeder-relay.py", "relay_hooks")
        root = self.temp()
        relay.mark_pulsed("abc", root)
        with (
            mock.patch.object(relay, "ack_dispense", side_effect=refused(400)) as ack,
            mock.patch("builtins.print"),
        ):
            self.assertTrue(relay.flush_pending_acks(root=root, retry_seconds=0))

        ack.assert_called_once_with("abc")
        self.assertEqual(list(root.iterdir()), [])


if __name__ == "__main__":
    unittest.main()
