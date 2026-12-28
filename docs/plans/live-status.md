# Live status for Shelter Cam and Feeder Cam

## Context

The status row, weather and "Feeder Closed" state on both pages are a visually approved **mock** (sample data, development only). This makes them real end to end.

Repos: `crow-detector-server` (API + `pi/`) and `crow-detector-client` (site).

Decisions made:

- The feeder shows **Closed** when its camera is not streaming. Weather is information only.
- Website only. No new alerting service.

## Step 0: save the work

- Client: commit the mock on `feat/system-status` (no push). Save this plan as `docs/plans/live-status.md` in the server repo so it survives the move to VS Code.
- Server: `fix/porch-camera-rediscovery` holds the unmerged `pi/heartbeat.py`. Branch `feat/system-status` from it.

## Step 1: server API

New `src/status/` module:

- `POST /status/report`, signed with the existing `EcdsaAuthGuard` (`pi-porch`, `pi-feeder` only). Body: `cameraStreaming`, `lastUploadAt`, `lastUploadOk`.
- Relay check-in needs **no device change**: record last-seen when `GET /feeder/dispense/relay/pending` is called (`feeder-host.controller.ts`).
- `GET /status`, public, behind `InMemoryRateLimitGuard`. Returns only states, last clip time and the weather summary. No hostnames, IPs or locations.
- Keep last-seen times in memory (ECS runs one task), so no database change. Stale after 3 minutes. For the first 3 minutes after a restart, answer "Checking" rather than Closed or Offline.

Weather service in the same module:

- US National Weather Service, called only by the server, cached 15 minutes, generic User-Agent with no personal details.
- Coordinates from `WEATHER_LAT` / `WEATHER_LON` (a nearby city center), set at deploy time. **Never committed.**
- Rain chance under 30% = Good, 30–59% = Fair, 60% or more = Poor. If the call fails, omit weather.

| Feeder condition        | Light | Text                |
| ----------------------- | ----- | ------------------- |
| Home Hub not reporting  | red   | Offline             |
| Camera not streaming    | grey  | Closed              |
| Camera ok, relay silent | red   | Feeding unavailable |
| Both ok                 | green | Ready to feed       |

Shelter: Online / Offline / New clips delayed, as in `mockStatus.ts`. "Status unavailable" is what the site shows when it cannot reach the API.

Feed rule: `POST /feeder/dispense` refuses unless the feeder is Ready, behind `FEEDER_GATE_ENABLED` (off by default).

Also update `api.yaml`, `docs/ENVIRONMENT.md`, `docs/DEVICES.md`, `cloudformation/crow-detector-ecs-task.yaml`, with tests. Check `docs/GOVERNANCE.md`: a new public route and feed refusal likely need your review.

## Step 2: devices

- New `pi/status_report.py`: send every 60s from a background thread, never blocking recording. Reuse `newest_mtime` (`pi/heartbeat.py`) and `signed_payload` (`record_on_motion_lib.py`).
- Call it from `pi/record-on-motion.py` and the `--visits` loop of `pi/feeder-recorder.py`, including while the camera is unreachable (verify the loop keeps running then).
- Home Hub and the relay Pi need the existing deploy scripts run.

## Step 3: website

- Replace `SCENARIOS` / `FORECASTS` in `SystemStatus` with a small hook that fetches `/status` every 30s. Reuse the fetch-with-timeout pattern in `FeedButton.tsx`.
- Feed button's `unavailable` comes from the same data: "Feeder Closed".
- Remove the Preview dropdown and the development-only checks. Keep the layout exactly as approved.
- Tests for each state; update the `FeederClips` / `PorchClips` tests. User-facing text says "Home Hub", never "laptop".

## Rollout order

1. Deploy the API with the gate **off**.
2. Deploy the device scripts.
3. Confirm `GET /status` matches reality.
4. Ship the site.
5. Turn the gate on.

Check first: the shelter camera reports to the live API and the feeder to the test API (`api-dev`). The live site can only show the feeder's status once it reports to the API that site reads.

## Verification

- Server: `make preflight` (includes `make porch-test`). Client: its lint, typecheck and test scripts.
- On `api-dev`: unplug the feeder camera → Closed and Feed refused; plug in → Ready; stop the relay → Feeding unavailable; stop the recorder → Offline.
- Screenshot both pages at 1440 and 500 wide.
