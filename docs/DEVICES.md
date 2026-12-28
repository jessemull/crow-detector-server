# Physical devices plan

> **AI agents — read this when:** working on porch clips, feeder hardware, motion/detection upload, `pi/`, or device auth.
> This doc **supersedes** the physical-device sections of `README.md` where they conflict.

---

## Decisions (current)

| Role (API `x-device-id`)                        | Job                                                                | Hardware plan                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Shelter / porch video** (`pi-porch` uploader) | Motion clips → S3 `porch/` → `/porch` Shelter Cam                  | **2× outdoor sealed IP cams** (e.g. Tapo C120/C121): IP66, IR, on-camera motion, **RTSP local**, Tapo Care / vendor cloud **off**, WAN blocked after setup. **Always-on LAN computer** (home laptop/server) pulls RTSP, cuts visit clips, ECDSA-uploads. **Not** CAM008 / COM1708 outdoors. **Not** a Pi CSI camera in a DIY box.                                                                                                                                                                                                                                                                                            |
| **Feeder video** (`pi-feeder`)                  | Dispense proofs and animal-visit clips → S3 `feeder/` → Feeder Cam | A sealed RTSP camera that is **not** the porch camera, pulled by `pi/feeder-recorder.py` on a LAN host. Proofs are 12 seconds from the public dispense. Animal visits use the shared motion detector and may sample frames for `POST /feeder/classify` (Claude). The still-photo `pi-motion` / `feed/` / `detection/` path is removed. The relay is a separate Pi process (below), not this recorder.                                                                                                                                                                                                                        |
| **Feeder relay** (`pi-feeder`)                  | GPIO double-pulse on public Feed                                   | Raspberry Pi Zero with a SunFounder relay across the feeder Feed switch. Runs `pi/feeder-relay.py`, signs as `pi-feeder` with the **same private key** as the LAN video host, and uses `GET /feeder/dispense/relay/pending` + `PATCH /feeder/dispense/{id}/relay` so the claim lane never steals the video proof claim. **Trust note:** that key can also call every other `pi-feeder` host route (proof claim, classify, visits, and `POST /status/report`, which sets the public feeder state and the feed gate). Treat the relay Pi like the video host: protect the key and do not point other software at those routes. |
| **User device** (`pi-user`)                     | LCD / captcha / user UI                                            | Unchanged / later; not part of porch shelter work.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

Device id `pi-porch` may still be the ECDSA identity for uploads even if the recorder runs on a laptop, not a Pi.

---

## Porch / shelter stack (end-to-end)

1. Cat enters shelter → camera motion (and IR at night).
2. Camera exposes local RTSP only (no vendor clip cloud).
3. LAN host records one mp4 for the visit (`pi/record-on-motion.py`): a compact change that repeats, joined while the animal returns within two minutes, closed at ten minutes.
4. Host signs and uploads via existing porch URL API → S3 → public `/porch` list.

**Do not** invent outdoor Pi camera enclosures, clear-box IR builds, or “buy another CSI module” for this path.

---

## Shelter hardware (porch)

- K&H **Heated A-Frame** outdoor cat house (compact, two flap exits) on **covered** porch.
- Straw optional; **no food inside** the shelter (feed separately).
- One Tapo (or equivalent) aimed at an entrance; invisible IR preferred; power + heated-pad outlets on the porch.

---

## Deprecated for outdoor video

- Pimoroni **CAM008** night-vision board
- Bare **COM1708** PIR in a project box
- Waterproof “Pi camera cans” for those modules
- Vendor cloud subscriptions as the archive of record

Keep bare Pi camera / PIR parts for indoor experiments only.

---

## First camera bring-up (LAN host)

1. **Tapo app:** join LAN Wi‑Fi, leave Privacy Mode **off**, skip Tapo Care, prefer invisible IR, create **Camera Account** (Advanced Settings). Optional: static IP + router WAN block after RTSP works.
2. **Prove RTSP** from any LAN machine (do not paste passwords into chat/shell history if avoidable — VLC GUI is fine):

   `rtsp://CAMERA_USER:CAMERA_PASS@CAMERA_IP:554/stream1`

3. **On the always-on laptop** (Tailscale host `juzu-inui`): install `ffmpeg` + `python3`, clone into `~/Development/crow-detector-server`, place `~/keys/pi-porch-private.pem`, copy `pi/porch.env.example` → `~/porch.env` and fill `PORCH_API_BASE_URL` + `PORCH_RTSP_URL` (`chmod 600`).
4. **Smoke upload:**  
   `cd ~/Development/crow-detector-server && python3 pi/record-on-motion.py --once`  
   Confirm a clip on the API’s Shelter Cam list (api-dev for bring-up).
5. **Daemon:** install `scripts/porch-recorder.service` (paths target `juzu-inui`), `systemctl enable --now porch-recorder`. Prevent host sleep while recording.
6. **SSH from the Mac:** use `~/.ssh/id_ed25519_porch` (Host `juzu-inui` in `~/.ssh/config`). Confirm: `ssh juzu-inui 'echo ok'`.
7. **Ship code from a dev machine:** push the branch, then  
   `DEPLOY_HOST=juzu-inui PORCH_GIT_REF=main ./scripts/deploy-porch-host.sh`  
   (SSH + `git pull` in `~/Development/crow-detector-server` + restart unit). Override with `PORCH_REPO_DIR='~/…'` if the clone path differs — quote so `~` expands on the remote.

Recorder: `pi/record-on-motion.py` (ffmpeg RTSP + software motion; ECDSA `pi-porch`). Helpers/tests: `pi/record_on_motion_lib.py`, `pi/test_record_on_motion_lib.py`.

Apply `scripts/db-seed/porch-clip-count.sql` on the API database, then seed the lifetime total with `S3_BUCKET_NAME=… npm run db:seed-porch-count` (no-op when the total row already exists). Merge deploys the image and does not run those scripts. After a successful upload the recorder calls `POST /porch/clips/recorded` so `GET /porch/clips` can return `totalCount` above the newest-50 gallery. **Breaking for crow-detector-client:** that route returns `{ clips, totalCount }` instead of a bare array — deploy the matching client change in the same window.

**Host load note:** one long-lived ffmpeg on the **substream** (`stream2` by default) continuously remuxes short `-c copy` segments to disk **and** emits low-res gray frames. Motion is a compact patch of pixels that changed against a slow background, repeated for a few frames. A change that covers too much of the picture is a light, not an animal. One visit stays open while new motion arrives within two minutes, then the segments are joined once and uploaded. Local disk holds the open visit; AWS only gets the finished file. The feeder camera uses this same detector for animal visits.

## Camera address changes and alerts

The shelter camera gets its IP from the router. Reserve that address in the router (DHCP reservation) so it stays put. If the stream stops because the address changed anyway, update `PORCH_RTSP_URL` in `~/porch.env` and restart `porch-recorder`.

For alerts, create a check in a dead-man's-switch service (for example healthchecks.io) with a 5 minute period and a 10 minute grace time, and set `PORCH_HEARTBEAT_URL` to its ping URL. The recorder pings while new video segments reach disk, so the service alerts when the camera, the recorder, the host, or its internet connection stops. It does not watch uploads.

## Public status lights

`record-on-motion.py` and `feeder-recorder.py --visits` send `POST /status/report` every minute from their own thread. The camera counts as streaming while new video segments reach disk. The feeder relay needs no change: its poll for work is its check-in. The API marks a device silent after three minutes. The Feeder Cam shows Closed when its host is reporting and its camera is not streaming.

## Feeder video bring-up

The feeder camera is a second RTSP source. Do not point it at `PORCH_RTSP_URL` or `PORCH_API_BASE_URL`.

1. Apply `scripts/db-seed/feeder-video.sql` to the API database. Merge deploys the image and does not run the script. Until the tables exist, the feeder routes error.
2. On the LAN host, copy `pi/feeder.env.example` to `~/feeder.env` (`chmod 600`). Set `FEEDER_API_BASE_URL` (bring-up: `https://api-dev.crittercanteen.com`) and `FEEDER_RTSP_URL`. The private key defaults to `~/keys/pi-feeder-private.pem` (`PI_FEEDER_PRIVATE_KEY_PATH` overrides it).
3. Prove RTSP, then `python3 pi/feeder-recorder.py --once` after `POST /feeder/dispense`.
4. Animal visits are not part of that loop. Run `python3 pi/feeder-recorder.py --visits` to watch the feeder camera with the shelter motion detector. `--visit-once` records the next visit and exits. Pass `--dispense-id <uuid>` when that visit belongs to a proof. By default (`FEEDER_REQUIRE_ANIMAL=false`) every motion visit is published; set `FEEDER_REQUIRE_ANIMAL=true` to classify via Claude and drop empty frames.
5. **Daemons:** install `scripts/feeder-recorder.service` and `scripts/feeder-visits.service` (paths target `juzu-inui`). `systemctl enable --now feeder-recorder feeder-visits`. The first records the dispense proof. The second runs `pi/feeder-recorder.py --visits`.
6. **Ship code from a dev machine:** push the branch, then run both  
   `DEPLOY_HOST=juzu-inui FEEDER_GIT_REF=feat/feeder-video ./scripts/deploy-feeder-host.sh`  
   `DEPLOY_HOST=juzu-inui FEEDER_GIT_REF=feat/feeder-video ./scripts/deploy-feeder-visits-host.sh`  
   Each pulls the same clone and restarts its own unit.
7. Local clips stay in `~/feeder-staging` until the database write succeeds, then a 45-minute sweeper removes anything left behind.
8. Feeder Cam clients poll `GET /feeder/status` for the 10-minute cooldown and `GET /feeder/feeds` for proof-first feed sections (visits grouped by time window or `dispenseRequestId`). `GET /feeder/clips` remains a flat visit list.

Public `POST /feeder/dispense` and the `feeder/` lifecycle rule in `cloudformation/crow-detector-s3.yaml` need human review before production (`docs/GOVERNANCE.md`).

## Feeder relay bring-up (GPIO Pi)

The relay Pi is separate hardware from the LAN video host. It must not call `GET /feeder/dispense/pending` (that claims the proof). It shares the `pi-feeder` private key with the video host — see the trust note in the decisions table and `docs/SECURITY.md`. Apply `scripts/db-seed/feeder-relay.sql` on the API database before the relay routes are used. After a GPIO pulse, `pi/feeder-relay.py` records the id under `~/.feeder-relay-pending-acks` so a failed PATCH cannot re-pulse on reclaim.

1. On the Pi (`critter-canteen-feeder` / user `juzo-inui`): clone into `~/Development/crow-detector-server`, place `~/keys/pi-feeder-private.pem`, copy `pi/feeder-relay.env.example` → `~/feeder-relay.env` (`chmod 600`), set `FEEDER_API_BASE_URL`.
2. Install `gpiozero` for the system Python used by systemd.
3. Prove wiring: `python3 pi/feeder-relay.py --once` after `POST /feeder/dispense` (api-dev for bring-up).
4. **Daemon:** install `scripts/feeder-relay.service` (paths target `juzo-inui`), `systemctl enable --now feeder-relay`.
5. **Ship code:** push the branch, then  
   `DEPLOY_HOST=critter-canteen-feeder FEEDER_GIT_REF=main ./scripts/deploy-feeder-relay-host.sh`

## Agent rules

- Prefer adapting porch recording to **RTSP → clip → existing ECDSA upload** over new device types.
- New device ids / auth schemes still need governance approval (`docs/GOVERNANCE.md`).
- Client `/porch` UI stays a consumer of the API; no Pi hardware assumptions in the static site.
