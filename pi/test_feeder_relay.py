from __future__ import annotations

import contextlib
import importlib.util
import io
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SPEC = importlib.util.spec_from_file_location(
    "feeder_relay",
    Path(__file__).with_name("feeder-relay.py"),
)
relay = importlib.util.module_from_spec(SPEC)
assert SPEC.loader is not None
SPEC.loader.exec_module(relay)


class FakeRelay:
    def __init__(self, pin: int, active_high: bool = False, initial_value: bool = False):
        self.pin = pin
        self.active_high = active_high
        self.initial_value = initial_value
        self.events: list[str] = []
        self.closed = False

    def on(self) -> None:
        self.events.append("on")

    def off(self) -> None:
        self.events.append("off")

    def close(self) -> None:
        self.closed = True
        self.events.append("close")


class ConfigTests(unittest.TestCase):
    def test_gpio_pin_defaults_to_seventeen(self) -> None:
        self.assertEqual(relay.gpio_pin({}), 17)

    def test_gpio_pin_rejects_non_integer(self) -> None:
        with self.assertRaises(SystemExit):
            relay.gpio_pin({"FEEDER_RELAY_GPIO_PIN": "bcm17"})

    def test_pulse_and_gap_defaults(self) -> None:
        self.assertEqual(relay.pulse_seconds({}), 0.3)
        self.assertEqual(relay.gap_seconds({}), 1.0)


class SignerTests(unittest.TestCase):
    def test_canonical_json_keeps_non_ascii_characters(self) -> None:
        self.assertEqual(
            relay.canonical_json({"note": "café"}),
            '{"note":"café"}',
        )


class DoublePulseTests(unittest.TestCase):
    def test_double_pulse_is_active_low_wake_then_feed(self) -> None:
        created: list[FakeRelay] = []

        def factory(pin: int, active_high: bool = False, initial_value: bool = False):
            device = FakeRelay(pin, active_high=active_high, initial_value=initial_value)
            created.append(device)
            return device

        sleeps: list[float] = []

        with mock.patch.object(relay.time, "sleep", side_effect=lambda s: sleeps.append(s)):
            relay.double_pulse(17, 0.3, 1.0, output_device_factory=factory)

        self.assertEqual(len(created), 1)
        device = created[0]
        self.assertEqual(device.pin, 17)
        self.assertFalse(device.active_high)
        self.assertEqual(device.events, ["on", "off", "on", "off", "close"])
        self.assertTrue(device.closed)
        self.assertEqual(sleeps, [0.3, 1.0, 0.3])


class PollTests(unittest.TestCase):
    def test_poll_once_returns_false_when_idle(self) -> None:
        relay.api_json = lambda method, path, body=None: {"request": None}
        self.assertFalse(relay.poll_once())

    def test_poll_once_pulses_and_acks(self) -> None:
        calls: list[tuple[str, str]] = []
        pulsed: list[str] = []

        def api(method: str, path: str, body: dict | None = None) -> dict:
            calls.append((method, path))
            if method == "GET":
                return {"request": {"id": "req-1"}}
            return {"id": "req-1", "relayFiredAt": "2026-11-29T20:00:00.000Z"}

        def pulse(request_id: str) -> None:
            pulsed.append(request_id)
            relay.api_json("PATCH", f"/feeder/dispense/{request_id}/relay", {})

        relay.api_json = api
        relay.handle_relay = pulse
        self.assertTrue(relay.poll_once())
        self.assertEqual(pulsed, ["req-1"])
        self.assertEqual(
            calls,
            [
                ("GET", "/feeder/dispense/relay/pending"),
                ("PATCH", "/feeder/dispense/req-1/relay"),
            ],
        )

    def test_handle_relay_acks_after_pulse(self) -> None:
        bodies: list[tuple[str, str, dict | None]] = []
        pulses: list[tuple[int, float, float]] = []

        def api(method: str, path: str, body: dict | None = None) -> dict:
            bodies.append((method, path, body))
            return {"id": "req-9", "relayFiredAt": "2026-11-29T20:00:00.000Z"}

        def fake_pulse(pin: int, on_seconds: float, between_seconds: float, **kwargs):
            pulses.append((pin, on_seconds, between_seconds))

        relay.api_json = api
        relay.double_pulse = fake_pulse
        with contextlib.redirect_stdout(io.StringIO()):
            relay.handle_relay("req-9")

        self.assertEqual(pulses, [(17, 0.3, 1.0)])
        self.assertEqual(bodies, [("PATCH", "/feeder/dispense/req-9/relay", {})])

    def test_handle_relay_prints_exception_type_only(self) -> None:
        def boom(*_args, **_kwargs):
            raise RuntimeError("gpio secret pin wiring")

        relay.double_pulse = boom
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(RuntimeError):
            relay.handle_relay("req-err")
        text = buf.getvalue()
        self.assertIn("RuntimeError", text)
        self.assertNotIn("gpio secret", text)


class MainTests(unittest.TestCase):
    def test_main_once_requires_api_base(self) -> None:
        original = relay.API_BASE_URL
        try:
            relay.API_BASE_URL = ""
            with mock.patch.object(relay.sys, "argv", ["feeder-relay.py", "--once"]):
                with self.assertRaises(SystemExit) as raised:
                    relay.main()
            self.assertIn("FEEDER_API_BASE_URL", str(raised.exception))
        finally:
            relay.API_BASE_URL = original

    def test_main_once_requires_key_file(self) -> None:
        original_url = relay.API_BASE_URL
        original_key = relay.PRIVATE_KEY_PATH
        try:
            relay.API_BASE_URL = "https://api-dev.example"
            with tempfile.TemporaryDirectory() as tmp:
                relay.PRIVATE_KEY_PATH = Path(tmp) / "missing.pem"
                with mock.patch.object(relay.sys, "argv", ["feeder-relay.py", "--once"]):
                    with self.assertRaises(SystemExit) as raised:
                        relay.main()
            self.assertIn("private key missing", str(raised.exception))
        finally:
            relay.API_BASE_URL = original_url
            relay.PRIVATE_KEY_PATH = original_key


if __name__ == "__main__":
    unittest.main()
