#!/usr/bin/env python3
"""Feeder GPIO relay poller.

Claims motor work via GET /feeder/dispense/relay/pending (does not steal the
video proof claim), double-pulses the SunFounder relay on GPIO, then acks with
PATCH /feeder/dispense/:id/relay.

After a successful pulse, the request id is written under
~/.feeder-relay-pending-acks so a failed or delayed PATCH cannot cause a second
pulse on reclaim. Startup and each poll flush pending acks first.

Reads ~/feeder-relay.env. Signs as pi-feeder with the existing feeder key.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

_PI_DIR = Path(__file__).resolve().parent
if str(_PI_DIR) not in sys.path:
    sys.path.insert(0, str(_PI_DIR))

from record_on_motion_lib import (  # noqa: E402
    env_float,
    load_env_file,
    signed_payload,
)

ENV_PATH = Path.home() / "feeder-relay.env"
PENDING_ACK_DIR = Path.home() / ".feeder-relay-pending-acks"
DEVICE_ID = "pi-feeder"
DEFAULT_GPIO_PIN = 17
DEFAULT_PULSE_SECONDS = 0.3
DEFAULT_GAP_SECONDS = 1.0
ACK_ATTEMPTS = 5
ACK_RETRY_SECONDS = 2.0


def load_relay_env(path: Path = ENV_PATH) -> None:
    load_env_file(path)


load_relay_env()

API_BASE_URL = os.environ.get("FEEDER_API_BASE_URL", "").rstrip("/")
PRIVATE_KEY_PATH = Path(
    os.environ.get(
        "PI_FEEDER_PRIVATE_KEY_PATH",
        str(Path.home() / "keys" / "pi-feeder-private.pem"),
    )
)


def gpio_pin(environ: dict[str, str] | None = None) -> int:
    source = os.environ if environ is None else environ
    raw = source.get("FEEDER_RELAY_GPIO_PIN", str(DEFAULT_GPIO_PIN)).strip()
    try:
        pin = int(raw)
    except ValueError as error:
        raise SystemExit(
            f"FEEDER_RELAY_GPIO_PIN must be an integer, got {raw!r}"
        ) from error
    if pin < 0:
        raise SystemExit("FEEDER_RELAY_GPIO_PIN must be non-negative")
    return pin


def pulse_seconds(environ: dict[str, str] | None = None) -> float:
    return env_float("FEEDER_RELAY_PULSE_SECONDS", DEFAULT_PULSE_SECONDS, environ)


def gap_seconds(environ: dict[str, str] | None = None) -> float:
    return env_float("FEEDER_RELAY_GAP_SECONDS", DEFAULT_GAP_SECONDS, environ)


def sign_request(method: str, path: str, body: dict, timestamp: str) -> str:
    payload = signed_payload(method, path, body, timestamp)
    result = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", str(PRIVATE_KEY_PATH)],
        input=payload.encode("utf-8"),
        capture_output=True,
        check=True,
    )
    return base64.b64encode(result.stdout).decode("ascii")


def api_json(method: str, path: str, body: dict | None = None) -> dict:
    payload = body if body is not None else {}
    raw_text = json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    raw = raw_text.encode("utf-8")
    timestamp = str(int(time.time() * 1000))
    signature = sign_request(method, path, payload, timestamp)
    request = urllib.request.Request(
        f"{API_BASE_URL}{path}",
        data=raw if method != "GET" else None,
        method=method,
        headers={
            "Content-Type": "application/json",
            "x-device-id": DEVICE_ID,
            "x-signature": signature,
            "x-timestamp": timestamp,
        },
    )
    with urllib.request.urlopen(request, timeout=60) as response:
        return json.loads(response.read().decode("utf-8"))


def pending_ack_path(request_id: str, root: Path = PENDING_ACK_DIR) -> Path:
    return root / request_id


def mark_pulsed(request_id: str, root: Path = PENDING_ACK_DIR) -> Path:
    """Record that GPIO already ran so reclaim cannot pulse again."""
    root.mkdir(parents=True, exist_ok=True)
    path = pending_ack_path(request_id, root)
    path.write_text("pulsed\n", encoding="utf-8")
    return path


def ack_dispense(request_id: str) -> None:
    api_json("PATCH", f"/feeder/dispense/{request_id}/relay", {})


def flush_pending_acks(
    root: Path = PENDING_ACK_DIR,
    attempts: int = ACK_ATTEMPTS,
    retry_seconds: float = ACK_RETRY_SECONDS,
) -> bool:
    """Ack any pulsed dispenses still waiting. Returns False if any remain."""
    if not root.is_dir():
        return True
    pending = sorted(path for path in root.iterdir() if path.is_file())
    if not pending:
        return True
    all_ok = True
    for path in pending:
        request_id = path.name
        acked = False
        for attempt in range(attempts):
            try:
                ack_dispense(request_id)
                path.unlink(missing_ok=True)
                acked = True
                break
            except urllib.error.HTTPError as error:
                # 400 and 404 never change, so retrying would go on forever.
                if error.code in (400, 404):
                    print(f"relay ack refused for {request_id}: {error.code}")
                    path.unlink(missing_ok=True)
                    acked = True
                    break
                print(f"relay ack retry for {request_id}: {error.code}")
                if attempt + 1 < attempts:
                    time.sleep(retry_seconds)
            except (
                OSError,
                urllib.error.URLError,
                subprocess.CalledProcessError,
                json.JSONDecodeError,
            ) as error:
                print(f"relay ack retry for {request_id}: {type(error).__name__}")
                if attempt + 1 < attempts:
                    time.sleep(retry_seconds)
        if not acked:
            all_ok = False
    return all_ok


def double_pulse(
    pin: int,
    on_seconds: float,
    between_seconds: float,
    output_device_factory=None,
) -> None:
    """Active-low double pulse: wake, gap, feed (proven on the SunFounder board)."""
    if output_device_factory is None:
        from gpiozero import OutputDevice  # type: ignore[import-untyped]

        output_device_factory = OutputDevice

    relay = output_device_factory(pin, active_high=False, initial_value=False)
    try:
        relay.on()
        time.sleep(on_seconds)
        relay.off()
        time.sleep(between_seconds)
        relay.on()
        time.sleep(on_seconds)
        relay.off()
    finally:
        relay.close()


def handle_relay(
    request_id: str,
    *,
    pending_root: Path = PENDING_ACK_DIR,
) -> None:
    """Pulse once (unless already pulsed), then ack with retries."""
    pin = gpio_pin()
    on_seconds = pulse_seconds()
    between_seconds = gap_seconds()
    ack_path = pending_ack_path(request_id, pending_root)
    try:
        if not ack_path.is_file():
            double_pulse(pin, on_seconds, between_seconds)
            mark_pulsed(request_id, pending_root)
        if not flush_pending_acks(root=pending_root):
            raise RuntimeError("relay ack pending")
    except Exception as error:
        print(f"relay failed for {request_id}: {type(error).__name__}")
        raise


def poll_once() -> bool:
    flush_pending_acks()
    claimed = api_json("GET", "/feeder/dispense/relay/pending")
    request = claimed.get("request")
    if not request:
        return False
    handle_relay(request["id"])
    return True


def main() -> None:
    parser = argparse.ArgumentParser(description="Feeder GPIO relay poller")
    parser.add_argument(
        "--once",
        action="store_true",
        help="Claim and pulse at most one dispense, then exit",
    )
    args = parser.parse_args()

    if not API_BASE_URL:
        raise SystemExit("Set FEEDER_API_BASE_URL")
    if not PRIVATE_KEY_PATH.is_file():
        raise SystemExit(f"Feeder private key missing at {PRIVATE_KEY_PATH}")

    def _stop(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, _stop)

    flush_pending_acks()

    if args.once:
        poll_once()
        return

    while True:
        try:
            worked = poll_once()
        except KeyboardInterrupt:
            raise
        except (OSError, urllib.error.URLError, subprocess.CalledProcessError) as error:
            print(f"relay loop error: {type(error).__name__}")
            worked = False
        except Exception as error:
            print(f"relay loop error: {type(error).__name__}")
            worked = False
        time.sleep(2 if not worked else 0.2)


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        sys.exit(0)
