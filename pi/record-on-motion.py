#!/usr/bin/env python3
"""
Porch recorder — continuous segments, one file per visit.

Always remux short RTSP segments to disk. Decode a cheap gray view of the
same stream. A visit opens when a compact patch keeps changing, stays open
while new motion arrives inside the quiet gap, then joins once and uploads.
"""

from __future__ import annotations

import argparse
import http.client
import base64
import json
import os
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime
from pathlib import Path

_PI_DIR = Path(__file__).resolve().parent
if str(_PI_DIR) not in sys.path:
    sys.path.insert(0, str(_PI_DIR))

from camera_health import CameraLocator, Heartbeat  # noqa: E402
from record_on_motion_lib import (  # noqa: E402
    ContinuousRetainPipeline,
    concat_segments,
    drop_incomplete_newest_segment,
    env_float,
    follow_visit,
    load_env_file,
    motion_tracker_from_env,
    prune_segments_older_than,
    rtsp_substream_url,
    segments_covering,
    select_segments_overlapping_window,
    signed_payload,
    visit_keep_after_epoch,
    visit_limits_from_env,
    wait_for_motion,
)

# Seconds of segments kept around the first and last confirmed motion.
PRE_ROLL_SECONDS = 4
POST_ROLL_SECONDS = 20
SEGMENT_TIME_SECONDS = 2
# Idle cleanup. An open visit keeps its own segments back to the pre-roll.
LOCAL_RETENTION_SECONDS = 900
OUTPUT_DIR = Path.home() / "clips"
SEGMENT_DIR = OUTPUT_DIR / "segments"
DEVICE_ID = "pi-porch"
PORCH_ENV_PATH = Path.home() / "porch.env"
SAMPLE_WIDTH = 160
SAMPLE_HEIGHT = 90
DETECT_FPS = 5.0


def load_porch_env(path: Path = PORCH_ENV_PATH) -> None:
    load_env_file(path)


load_porch_env()

API_BASE_URL = os.environ.get("PORCH_API_BASE_URL", "").rstrip("/")
RTSP_URL = os.environ.get("PORCH_RTSP_URL", "").strip()
RTSP_SAMPLE_URL = os.environ.get("PORCH_RTSP_SAMPLE_URL", "").strip()
CAMERA_MAC = os.environ.get("PORCH_CAMERA_MAC", "").strip()
HEARTBEAT_URL = os.environ.get("PORCH_HEARTBEAT_URL", "").strip()
PRIVATE_KEY_PATH = Path(
    os.environ.get(
        "PI_PORCH_PRIVATE_KEY_PATH",
        str(Path.home() / "keys" / "pi-porch-private.pem"),
    )
)
VISIT_GAP, VISIT_CAP = visit_limits_from_env("PORCH")
PRE_ROLL = int(env_float("PORCH_PRE_ROLL_SECONDS", float(PRE_ROLL_SECONDS)))
POST_ROLL = int(env_float("PORCH_POST_ROLL_SECONDS", float(POST_ROLL_SECONDS)))
SEGMENT_TIME = int(
    env_float("PORCH_SEGMENT_TIME_SECONDS", float(SEGMENT_TIME_SECONDS))
)
LOCAL_RETENTION = int(
    env_float("PORCH_LOCAL_RETENTION_SECONDS", float(LOCAL_RETENTION_SECONDS))
)


def require_ffmpeg() -> str:
    path = shutil.which("ffmpeg")
    if not path:
        raise SystemExit("ffmpeg not found on PATH — install ffmpeg on the LAN host")
    return path


def require_rtsp_url() -> str:
    if not RTSP_URL:
        raise SystemExit(
            "Set PORCH_RTSP_URL to the camera RTSP URL "
            "(rtsp://user:pass@host:554/stream1)"
        )
    return RTSP_URL


def pipeline_rtsp_url() -> str:
    if RTSP_SAMPLE_URL:
        return RTSP_SAMPLE_URL
    return rtsp_substream_url(require_rtsp_url())


def redacted_rtsp_host(url: str) -> str:
    return url.rsplit("@", 1)[-1] if "@" in url else "(rtsp)"


def camera_locator() -> CameraLocator | None:
    """Follow the camera to a new address when its MAC is configured."""
    if not CAMERA_MAC:
        return None
    try:
        return CameraLocator(CAMERA_MAC)
    except ValueError as error:
        raise SystemExit(f"Invalid PORCH_CAMERA_MAC: {error}") from error


def prune_old_clips(keep_after_epoch: float, directory: Path = OUTPUT_DIR) -> None:
    """Delete uploaded-or-abandoned clips older than the local retention window."""
    for path in directory.glob("clip-*.mp4"):
        try:
            if path.stat().st_mtime < keep_after_epoch:
                path.unlink(missing_ok=True)
        except OSError as error:
            print(f"failed to prune {path.name}: {type(error).__name__}")


def prune_local_segments(
    pipeline: ContinuousRetainPipeline,
    *,
    keep_after_epoch: float,
) -> None:
    index = pipeline.refresh_segment_index()
    for path in prune_segments_older_than(index, keep_after_epoch=keep_after_epoch):
        path.unlink(missing_ok=True)
    pipeline.refresh_segment_index()
    prune_old_clips(keep_after_epoch)


def retain_event_clip(
    pipeline: ContinuousRetainPipeline,
    *,
    ffmpeg_bin: str,
    motion_epoch: float,
    pre_roll_seconds: int,
    post_roll_seconds: int,
) -> Path:
    """
    Wait out post-roll while segments keep writing, then join overlapping
    segments for [motion - pre, motion + post].
    """
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = OUTPUT_DIR / f"clip-{stamp}.mp4"
    window_start = motion_epoch - float(pre_roll_seconds)
    window_end = motion_epoch + float(post_roll_seconds)
    print(
        f"retaining {path.name} "
        f"(pre={pre_roll_seconds}s post={post_roll_seconds}s)"
    )
    pipeline.drain_for(float(post_roll_seconds) + float(SEGMENT_TIME))
    # Newest file is usually still open for writing — drop it before select.
    index = drop_incomplete_newest_segment(pipeline.refresh_segment_index())
    retained = select_segments_overlapping_window(
        index,
        window_start=window_start,
        window_end=window_end,
        segment_seconds=float(SEGMENT_TIME),
    )
    if not retained:
        raise RuntimeError("no complete segments overlap the retain window")
    print(f"retained {len(retained)} segments")
    concat_segments(retained, path, ffmpeg_bin)
    print(f"saved {path}")
    prune_local_segments(
        pipeline,
        keep_after_epoch=time.time() - float(LOCAL_RETENTION),
    )
    return path


def sign_request(method: str, path: str, body: dict, timestamp: str) -> str:
    payload = signed_payload(method, path, body, timestamp)
    result = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", str(PRIVATE_KEY_PATH)],
        input=payload.encode("utf-8"),
        capture_output=True,
        check=True,
    )
    return base64.b64encode(result.stdout).decode("ascii")


def signed_api_json(method: str, path: str, body: dict, *, timeout: float = 30) -> dict:
    body_bytes = json.dumps(body, separators=(",", ":")).encode("utf-8")
    timestamp = str(int(time.time() * 1000))
    signature = sign_request(method, path, body, timestamp)
    request = urllib.request.Request(
        f"{API_BASE_URL}{path}",
        data=body_bytes,
        method=method,
        headers={
            "Content-Type": "application/json",
            "x-device-id": DEVICE_ID,
            "x-signature": signature,
            "x-timestamp": timestamp,
        },
    )
    with urllib.request.urlopen(request, timeout=timeout) as response:
        return json.loads(response.read().decode("utf-8"))


def request_upload_url(file_name: str, content_length: int) -> dict:
    return signed_api_json(
        "POST",
        "/urls/porch",
        {"fileName": file_name, "contentLength": content_length},
    )


def report_recorded(key: str) -> dict:
    """Tell the API a porch object landed so the lifetime total can bump once."""
    return signed_api_json("POST", "/porch/clips/recorded", {"key": key})


def upload_clip(path: Path) -> str:
    if not PRIVATE_KEY_PATH.is_file():
        raise FileNotFoundError(
            f"Porch private key missing at {PRIVATE_KEY_PATH}"
        )
    size = path.stat().st_size
    upload = request_upload_url(path.stem, size)
    signed_url = upload["signedUrl"]
    key = upload["key"]
    with path.open("rb") as handle:
        put = urllib.request.Request(
            signed_url,
            data=handle,
            method="PUT",
            headers={
                "Content-Type": "video/mp4",
                "Content-Length": str(size),
                "x-amz-server-side-encryption": "AES256",
            },
        )
        with urllib.request.urlopen(put, timeout=120) as response:
            response.read()
    print(f"uploaded {path.name}")
    return key


def _upload_failure_detail(error: BaseException) -> str:
    detail = type(error).__name__
    code = getattr(error, "code", None)
    if isinstance(code, int):
        return f"{detail} {code}"
    return detail


def report_recorded_with_retries(key: str, *, attempts: int = 3) -> bool:
    last_error: BaseException | None = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            report_recorded(key)
            return True
        except (
            OSError,
            urllib.error.URLError,
            http.client.IncompleteRead,
            json.JSONDecodeError,
            KeyError,
            subprocess.SubprocessError,
        ) as error:
            last_error = error
            if attempt < attempts:
                time.sleep(1.0)
    detail = _upload_failure_detail(last_error) if last_error else "error"
    print(f"count report failed for {key}: {detail}")
    return False


def upload_and_remove(path: Path, *, attempts: int = 3) -> None:
    last_error: BaseException | None = None
    for attempt in range(1, max(1, attempts) + 1):
        try:
            key = upload_clip(path)
        except (
            OSError,
            urllib.error.URLError,
            http.client.IncompleteRead,
            json.JSONDecodeError,
            KeyError,
            subprocess.SubprocessError,
        ) as error:
            last_error = error
            if attempt < attempts:
                time.sleep(1.0)
            continue
        # Object is in S3. Retry only the count call; do not upload again.
        # Keep the local file until the count report succeeds so a later pass
        # can re-drive POST /porch/clips/recorded (idempotent per key).
        if not report_recorded_with_retries(key, attempts=attempts):
            print(f"keeping local {path.name} until count report succeeds")
            return
        try:
            path.unlink(missing_ok=True)
        except OSError as error:
            print(f"uploaded but failed to remove {path.name}: {type(error).__name__}")
        else:
            print(f"removed local {path.name}")
        return
    detail = _upload_failure_detail(last_error) if last_error else "error"
    print(f"upload failed for {path.name}: {detail}")
    prune_old_clips(time.time() - float(LOCAL_RETENTION))


def run_once() -> None:
    """Warm continuous segments briefly, retain a window, upload."""
    if not API_BASE_URL:
        raise SystemExit(
            "Set PORCH_API_BASE_URL to the Critter Canteen API base URL"
        )
    ffmpeg_bin = require_ffmpeg()
    url = pipeline_rtsp_url()
    with ContinuousRetainPipeline(
        url,
        segment_dir=SEGMENT_DIR,
        width=SAMPLE_WIDTH,
        height=SAMPLE_HEIGHT,
        ffmpeg_bin=ffmpeg_bin,
        fps=DETECT_FPS,
        segment_time=SEGMENT_TIME,
        resolve_url=camera_locator(),
    ) as pipeline:
        print(f"warming continuous segments on {redacted_rtsp_host(url)}")
        pipeline.drain_for(float(PRE_ROLL + SEGMENT_TIME + 1))
        motion_epoch = time.time()
        clip_path = retain_event_clip(
            pipeline,
            ffmpeg_bin=ffmpeg_bin,
            motion_epoch=motion_epoch,
            pre_roll_seconds=PRE_ROLL,
            post_roll_seconds=POST_ROLL,
        )
        upload_and_remove(clip_path)


def retain_window_clip(
    pipeline: ContinuousRetainPipeline,
    *,
    ffmpeg_bin: str,
    window_start: float,
    window_end: float,
) -> Path:
    """Join the segments that cover one visit and return the clip path."""
    OUTPUT_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
    path = OUTPUT_DIR / f"clip-{stamp}.mp4"
    print(f"retaining {path.name} ({window_end - window_start:.0f}s)")
    retained = segments_covering(
        pipeline,
        window_start,
        window_end,
        float(SEGMENT_TIME),
    )
    print(f"retained {len(retained)} segments")
    concat_segments(retained, path, ffmpeg_bin)
    print(f"saved {path}")
    prune_local_segments(
        pipeline,
        keep_after_epoch=time.time() - float(LOCAL_RETENTION),
    )
    return path


def run_loop() -> None:
    if not API_BASE_URL:
        raise SystemExit(
            "Set PORCH_API_BASE_URL to the Critter Canteen API base URL"
        )
    ffmpeg_bin = require_ffmpeg()
    url = pipeline_rtsp_url()
    tracker = motion_tracker_from_env(
        "PORCH",
        width=SAMPLE_WIDTH,
        height=SAMPLE_HEIGHT,
    )
    print(
        "continuous segments, one file per visit "
        f"(stream={redacted_rtsp_host(url)}, segment={SEGMENT_TIME}s, "
        f"gap={VISIT_GAP:.0f}s, cap={VISIT_CAP:.0f}s)"
    )
    visit_start: dict[str, float | None] = {"epoch": None}
    heartbeat = Heartbeat(HEARTBEAT_URL, SEGMENT_DIR)

    def prune_for_state() -> None:
        start = visit_start["epoch"]
        if start is None:
            keep_after = time.time() - float(LOCAL_RETENTION)
        else:
            keep_after = visit_keep_after_epoch(
                start,
                pre_roll_seconds=float(PRE_ROLL),
                segment_seconds=float(SEGMENT_TIME),
            )
        prune_local_segments(pipeline, keep_after_epoch=keep_after)
        heartbeat.beat()

    try:
        with ContinuousRetainPipeline(
            url,
            segment_dir=SEGMENT_DIR,
            width=SAMPLE_WIDTH,
            height=SAMPLE_HEIGHT,
            ffmpeg_bin=ffmpeg_bin,
            fps=DETECT_FPS,
            segment_time=SEGMENT_TIME,
            resolve_url=camera_locator(),
        ) as pipeline:
            pipeline.drain_for(float(SEGMENT_TIME + 1))
            while True:
                try:
                    visit_start["epoch"] = None
                    sample = wait_for_motion(
                        pipeline,
                        tracker,
                        on_tick=prune_for_state,
                    )
                    print(
                        "visit started "
                        f"changed={sample.changed_ratio:.3f} fill={sample.blob_fill:.2f}"
                    )

                    def remember_start(start_epoch: float) -> None:
                        visit_start["epoch"] = start_epoch

                    window_start, window_end, reason = follow_visit(
                        pipeline,
                        tracker,
                        gap_seconds=VISIT_GAP,
                        cap_seconds=VISIT_CAP,
                        pre_roll_seconds=float(PRE_ROLL),
                        post_roll_seconds=float(POST_ROLL),
                        segment_seconds=float(SEGMENT_TIME),
                        on_open=remember_start,
                        on_tick=prune_for_state,
                    )
                    print(f"visit ended ({reason})")
                    clip_path = retain_window_clip(
                        pipeline,
                        ffmpeg_bin=ffmpeg_bin,
                        window_start=window_start,
                        window_end=window_end,
                    )
                    upload_and_remove(clip_path)
                except (
                    RuntimeError,
                    OSError,
                    urllib.error.URLError,
                    http.client.IncompleteRead,
                    json.JSONDecodeError,
                    subprocess.SubprocessError,
                ) as error:
                    # Empty/failed harvest or transient ffmpeg — stay alive.
                    print(f"retain/upload error (continuing): {type(error).__name__}")
                    time.sleep(2.0)
    except KeyboardInterrupt:
        print("\nstopped")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Porch RTSP recorder — continuous retain-on-motion (approach A)"
    )
    parser.add_argument(
        "--once",
        action="store_true",
        help="Warm segments, retain one window, upload, exit",
    )
    args = parser.parse_args()

    def stop_for_sigterm(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, stop_for_sigterm)
    if args.once:
        run_once()
    else:
        run_loop()


if __name__ == "__main__":
    main()
