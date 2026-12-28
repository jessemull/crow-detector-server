"""
Keep the porch recorder attached to its camera, and say so while it is.

The router hands out camera addresses by DHCP, so the address in the RTSP URL
can stop being right. The camera's hardware (MAC) address does not change.
"""

from __future__ import annotations

import http.client
import ipaddress
import socket
import threading
import time
import urllib.error
import urllib.request
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlsplit, urlunsplit

ARP_TABLE_PATH = Path("/proc/net/arp")
RTSP_PORT = 554
CONNECT_TIMEOUT_SECONDS = 1.0
SWEEP_WORKERS = 64
SWEEP_COOLDOWN_SECONDS = 60.0
HEARTBEAT_INTERVAL_SECONDS = 300.0
HEARTBEAT_FRESH_SECONDS = 60.0

PortProbe = Callable[[str, int], bool]


def normalize_mac(value: str) -> str:
    """Lower-case colon form. Raises ValueError when it is not a MAC."""
    parts = value.strip().replace("-", ":").lower().split(":")
    if len(parts) != 6 or not all(
        len(part) == 2 and all(char in "0123456789abcdef" for char in part)
        for part in parts
    ):
        raise ValueError(f"not a MAC address: {value!r}")
    return ":".join(parts)


def port_is_open(host: str, port: int) -> bool:
    try:
        with socket.create_connection((host, port), CONNECT_TIMEOUT_SECONDS):
            return True
    except OSError:
        return False


def addresses_for_mac(mac: str, arp_table: Path = ARP_TABLE_PATH) -> list[str]:
    """IPv4 addresses the kernel has resolved to this MAC."""
    try:
        lines = arp_table.read_text(encoding="utf-8").splitlines()[1:]
    except OSError:
        return []
    found: list[str] = []
    for line in lines:
        fields = line.split()
        # IP, HW type, flags, MAC, mask, device. Flags 0x0 is unresolved.
        if len(fields) >= 4 and fields[2] != "0x0" and fields[3].lower() == mac:
            found.append(fields[0])
    return found


def subnet_hosts(address: str) -> list[str]:
    """
    Hosts in the /24 around a private IPv4 address.

    Anything else returns nothing, so the recorder never sweeps a public range.
    """
    try:
        parsed = ipaddress.IPv4Address(address)
    except ValueError:
        return []
    if not parsed.is_private or parsed.is_loopback:
        return []
    network = ipaddress.IPv4Network(f"{address}/24", strict=False)
    return [str(host) for host in network.hosts()]


def open_hosts(hosts: Iterable[str], port: int, probe: PortProbe) -> list[str]:
    """Connecting to each host also fills the ARP table."""
    candidates = list(hosts)
    if not candidates:
        return []
    with ThreadPoolExecutor(max_workers=SWEEP_WORKERS) as pool:
        results = pool.map(lambda host: probe(host, port), candidates)
        return [host for host, is_open in zip(candidates, results) if is_open]


def replace_host(url: str, host: str) -> str:
    parsed = urlsplit(url)
    userinfo, at, hostport = parsed.netloc.rpartition("@")
    _, colon, port = hostport.partition(":")
    return urlunsplit(parsed._replace(netloc=f"{userinfo}{at}{host}{colon}{port}"))


class CameraLocator:
    """Turn a stale RTSP URL into one that points at the camera again."""

    def __init__(
        self,
        mac: str,
        *,
        arp_table: Path = ARP_TABLE_PATH,
        probe: PortProbe = port_is_open,
        cooldown_seconds: float = SWEEP_COOLDOWN_SECONDS,
        monotonic: Callable[[], float] = time.monotonic,
    ) -> None:
        self.mac = normalize_mac(mac)
        self._arp_table = arp_table
        self._probe = probe
        self._cooldown = cooldown_seconds
        self._monotonic = monotonic
        self._last_sweep: float | None = None

    def __call__(self, url: str) -> str:
        """Return the URL to use next. Unchanged when nothing better is known."""
        parsed = urlsplit(url)
        host = parsed.hostname
        if not host:
            return url
        port = parsed.port or RTSP_PORT
        if self._probe(host, port) and host in addresses_for_mac(
            self.mac, self._arp_table
        ):
            return url
        now = self._monotonic()
        if self._last_sweep is not None and now - self._last_sweep < self._cooldown:
            return url
        self._last_sweep = now
        listening = open_hosts(subnet_hosts(host), port, self._probe)
        known = addresses_for_mac(self.mac, self._arp_table)
        for candidate in listening:
            if candidate in known:
                if candidate != host:
                    print(f"camera {self.mac} moved from {host} to {candidate}")
                return replace_host(url, candidate)
        print(f"camera {self.mac} not found near {host}")
        return url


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
    ) -> None:
        self.url = url
        self.segment_dir = segment_dir
        self._interval = interval_seconds
        self._fresh = fresh_seconds
        self._send = send
        self._clock = clock
        self._last_sent: float | None = None

    def beat(self) -> bool:
        """Send when due and capture is healthy. Returns True when sent."""
        if not self.url:
            return False
        now = self._clock()
        if self._last_sent is not None and now - self._last_sent < self._interval:
            return False
        modified = newest_mtime(self.segment_dir)
        if modified is None or now - modified > self._fresh:
            return False
        self._last_sent = now
        self._send(self.url)
        return True
