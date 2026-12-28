"""Unit tests for the porch heartbeat (no network)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import URLError

import heartbeat as heartbeat_module
from heartbeat import Heartbeat, send_ping


class HeartbeatTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.segments = Path(tmp.name)
        self.now = 10_000.0
        self.sent: list[str] = []

    def segment(self, modified: float) -> None:
        path = self.segments / "seg_1.mp4"
        path.write_bytes(b"x")
        os.utime(path, (modified, modified))

    def heartbeat(self, url: str = "https://ping.example/token") -> Heartbeat:
        return Heartbeat(
            url,
            self.segments,
            send=self.sent.append,
            clock=lambda: self.now,
            monotonic=lambda: self.now,
        )

    def test_sends_once_per_interval(self) -> None:
        heartbeat = self.heartbeat()
        self.segment(self.now)
        self.assertTrue(heartbeat.beat())
        self.assertFalse(heartbeat.beat())
        self.now += heartbeat_module.HEARTBEAT_INTERVAL_SECONDS
        self.segment(self.now)
        self.assertTrue(heartbeat.beat())
        self.assertEqual(len(self.sent), 2)

    def test_silent_when_segments_are_stale_or_missing(self) -> None:
        heartbeat = self.heartbeat()
        self.assertFalse(heartbeat.beat())
        self.segment(self.now - heartbeat_module.HEARTBEAT_FRESH_SECONDS - 1)
        self.assertFalse(heartbeat.beat())
        self.assertEqual(self.sent, [])

    def test_off_without_url(self) -> None:
        self.segment(self.now)
        self.assertFalse(self.heartbeat("").beat())

    def test_failed_ping_does_not_log_the_url(self) -> None:
        with (
            mock.patch("urllib.request.urlopen", side_effect=URLError("down")),
            mock.patch("builtins.print") as printed,
        ):
            send_ping("https://ping.example/token")
        self.assertNotIn("token", str(printed.call_args))


if __name__ == "__main__":
    unittest.main()
