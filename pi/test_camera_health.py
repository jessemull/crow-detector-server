"""Unit tests for camera rediscovery and the heartbeat (no network)."""

from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock
from urllib.error import URLError

import camera_health
from camera_health import (
    CameraLocator,
    Heartbeat,
    addresses_for_mac,
    normalize_mac,
    replace_host,
    send_ping,
    subnet_hosts,
)

MAC = "aa:bb:cc:dd:ee:ff"
OLD_URL = "rtsp://user:p%40ss@192.168.0.10:554/stream2"
ARP_HEADER = "IP address  HW type  Flags  HW address  Mask  Device\n"


class NormalizeMacTests(unittest.TestCase):
    def test_accepts_dashes_and_capitals(self) -> None:
        self.assertEqual(normalize_mac("AA-BB-CC-DD-EE-FF"), MAC)

    def test_rejects_other_values(self) -> None:
        for value in ("", "aa:bb:cc", "zz:bb:cc:dd:ee:ff"):
            with self.assertRaises(ValueError):
                normalize_mac(value)


class AddressHelperTests(unittest.TestCase):
    def test_reads_only_resolved_entries(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            table = Path(tmp) / "arp"
            table.write_text(
                ARP_HEADER
                + f"192.168.0.10 0x1 0x0 {MAC} * wlan0\n"
                + f"192.168.0.11 0x1 0x2 {MAC.upper()} * wlan0\n",
                encoding="utf-8",
            )
            self.assertEqual(addresses_for_mac(MAC, table), ["192.168.0.11"])

    def test_missing_table_is_empty(self) -> None:
        self.assertEqual(addresses_for_mac(MAC, Path("/nonexistent/arp")), [])

    def test_sweeps_private_ranges_only(self) -> None:
        self.assertEqual(len(subnet_hosts("192.168.0.10")), 254)
        self.assertEqual(subnet_hosts("8.8.8.8"), [])
        self.assertEqual(subnet_hosts("camera.local"), [])

    def test_replace_host_keeps_credentials_port_and_path(self) -> None:
        self.assertEqual(
            replace_host(OLD_URL, "192.168.0.11"),
            "rtsp://user:p%40ss@192.168.0.11:554/stream2",
        )


class CameraLocatorTests(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.table = Path(tmp.name) / "arp"
        self.now = 1000.0
        self.open: set[str] = set()
        self.probed: list[str] = []

    def arp(self, *entries: tuple[str, str]) -> None:
        rows = "".join(f"{ip} 0x1 0x2 {mac} * wlan0\n" for ip, mac in entries)
        self.table.write_text(ARP_HEADER + rows, encoding="utf-8")

    def probe(self, host: str, _port: int) -> bool:
        self.probed.append(host)
        return host in self.open

    def locator(self) -> CameraLocator:
        return CameraLocator(
            MAC,
            arp_table=self.table,
            probe=self.probe,
            monotonic=lambda: self.now,
        )

    def test_keeps_url_while_camera_answers(self) -> None:
        self.arp(("192.168.0.10", MAC))
        self.open = {"192.168.0.10"}
        self.assertEqual(self.locator()(OLD_URL), OLD_URL)
        self.assertEqual(self.probed, ["192.168.0.10"])

    def test_follows_camera_to_new_address(self) -> None:
        self.arp(("192.168.0.11", MAC), ("192.168.0.12", "11:22:33:44:55:66"))
        self.open = {"192.168.0.11", "192.168.0.12"}
        self.assertIn("@192.168.0.11:554/", self.locator()(OLD_URL))

    def test_leaves_another_camera_that_took_the_old_address(self) -> None:
        self.arp(("192.168.0.10", "11:22:33:44:55:66"), ("192.168.0.11", MAC))
        self.open = {"192.168.0.10", "192.168.0.11"}
        self.assertIn("@192.168.0.11:554/", self.locator()(OLD_URL))

    def test_waits_out_cooldown_between_sweeps(self) -> None:
        self.arp()
        locator = self.locator()
        self.assertEqual(locator(OLD_URL), OLD_URL)
        self.probed.clear()
        self.assertEqual(locator(OLD_URL), OLD_URL)
        self.assertEqual(self.probed, ["192.168.0.10"])
        self.now += camera_health.SWEEP_COOLDOWN_SECONDS
        self.arp(("192.168.0.11", MAC))
        self.open = {"192.168.0.11"}
        self.assertIn("@192.168.0.11:554/", locator(OLD_URL))

    def test_url_without_host_is_unchanged(self) -> None:
        self.assertEqual(self.locator()("not-a-url"), "not-a-url")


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
            url, self.segments, send=self.sent.append, clock=lambda: self.now
        )

    def test_sends_once_per_interval(self) -> None:
        heartbeat = self.heartbeat()
        self.segment(self.now)
        self.assertTrue(heartbeat.beat())
        self.assertFalse(heartbeat.beat())
        self.now += camera_health.HEARTBEAT_INTERVAL_SECONDS
        self.segment(self.now)
        self.assertTrue(heartbeat.beat())
        self.assertEqual(len(self.sent), 2)

    def test_silent_when_segments_are_stale_or_missing(self) -> None:
        heartbeat = self.heartbeat()
        self.assertFalse(heartbeat.beat())
        self.segment(self.now - camera_health.HEARTBEAT_FRESH_SECONDS - 1)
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
