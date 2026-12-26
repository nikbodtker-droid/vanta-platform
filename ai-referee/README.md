# VANTA AI Referee (Self-Hosted)

A standalone, 100% self-hosted Python microservice that watches two public Twitch
livestreams at the same time and acts as an independent automated referee for
head-to-head matches.

- **Capture:** Streamlink resolves a public Twitch channel URL to a direct HLS
  (`.m3u8`) URL; OpenCV (`cv2.VideoCapture` over FFmpeg) keeps only the latest
  frame in memory. No video files are written to disk.
- **Vision/OCR:** 100% local open-source OCR — EasyOCR default, PaddleOCR for
  `/vision`, and an optional YOLOv8 HUD detector. Devices are detected
  automatically (`torch.cuda.is_available()`): RunPod uses `CUDA GPU`, Windows
  without CUDA uses `CPU Fallback`. No cloud vision APIs and no paid keys.
- **Security:** every endpoint requires `X-VANTA-WORKER-SECRET` matching the
  server-side `AI_WORKER_SECRET` env var. `/vision/eventsub` uses Twitch HMAC.
- **Web:** FastAPI + asyncio workers, multiple concurrent matches, webhook callback.
- **Proof storage:** compressed `.jpg` screenshots in `./proofs/{match_id}/`,
  auto-deleted after 7 days unless disputed (`disputed.lock`).

## Folder Structure

```
ai-referee/
├── main.py             # FastAPI app, endpoints, decision matrix, webhook, cleanup lifespan
├── clip_review.py      # Local clip reader API + AI Stream Sandbox VOD scan (POST /clip-review/sandbox-scan); standalone app too
├── gatekeeper.py       # Module A pre-match gatekeeper: Twitch Helix live/VOD/clip checks, Streamlink + FFprobe quality lock, HUD gamertag check, stream markers
├── vision_templates.py # Module B per-game OCR template catalog (16 games) + dynamic game_ocr_templates loader + PUBG TIEBREAKER_DAMAGE route
├── vision_engine.py    # Module B CV/OCR engine: 2-5 FPS adaptive sampler, 15s 60 FPS RAM ring buffer, ROI 2x-3x upscale + adaptive threshold, PaddleOCR, RapidFuzz gamertag row lock
├── vision_guardrails.py# Module C 7-of-10 temporal voting, monotonicity/sanity guard, spectator freeze, early forfeit, BR plane-infil reset, tie-breaker routing
├── vision_worker.py    # Module B/C FastAPI /vision router: sessions, 60 FPS burst rewind, match_integrity_states + anti_cheat_signals persistence, Twitch EventSub stream.offline watchdog
├── clip_ocr.py         # Free local OCR clip reader (OpenCV frames + ocr_readers.py + games_config.json; no API key)
├── stream_worker.py    # Streamlink resolver, OpenCV capture, FFmpeg audio probe, PlayerAnalyzer, RefereeWorker
├── ocr_readers.py      # ROI/preprocess, OCR engines, HUD counters, banners, scoreboards, match-end, gamertag fuzzy match
├── rules_engine.py     # Dynamic match rules (5 types), tie-breakers, state lock
├── cleanup_worker.py   # ProofRecorder, dispute locks, 7-day cleanup loop
├── twitch_auth.py      # Mock placeholders (verify_streamer_live, get_twitch_user, check_vod_enabled) + optional Helix mode
├── calibrate.py        # Local screenshot ROI overlay + OCR test CLI
├── games_config.json   # Prefilled templates: 7 sports games, 7 shooters, 2 racing, 2 fighting
├── config.py           # Environment-driven Settings (AI_WORKER_SECRET, OCR device, ...)
├── hardware.py         # CUDA / CPU auto-detection + startup device logging
├── models.py           # Internal PlayerJob / WagerJob dataclasses
├── requirements.txt    # Runtime: FFmpeg fallback, OpenCV, PaddleOCR, EasyOCR, YOLOv8
├── Dockerfile          # RunPod CUDA / CPU image (FFmpeg + OpenCV + PaddleOCR + YOLOv8)
├── .dockerignore
├── requirements-dev.txt
├── .env.example
└── tests/              # pytest unit + API integration tests (fake streams/OCR)
```

## Quick start — Windows ($0 local CPU testing + ngrok)

This Python service lives in `ai-referee/` (the worker folder referred to as
`/ai-worker` in deployment notes). All endpoints require the shared secret
header `X-VANTA-WORKER-SECRET`; the matching server value is `AI_WORKER_SECRET`.
Generate a strong value once: `python -c "import secrets; print(secrets.token_urlsafe(48))"`.

**PowerShell 1 — install and run the worker:**

```powershell
cd ai-referee
py -3.12 -m venv .venv
.\.venv\Scripts\Activate.ps1
python -m pip install --upgrade pip
# Optional on a PC without an NVIDIA GPU: smaller CPU-only PyTorch first.
python -m pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu
python -m pip install -r requirements.txt
Copy-Item .env.example .env
# Edit .env: set AI_WORKER_SECRET=<long-random-secret> and Twitch credentials.
# OCR_GPU/VISION_OCR_GPU/VISION_YOLO_GPU default to auto (CPU Fallback on Windows).
uvicorn main:app --port 8000
```

Startup logs show `PaddleOCR/OCR=CPU Fallback` and `YOLOv8=CPU Fallback` on a
Windows PC without CUDA, or `CUDA GPU` on a CUDA host. If CUDA initialization
fails, the worker logs a warning and retries on CPU.

**PowerShell 2 — expose the worker on HTTPS with ngrok:**

```powershell
ngrok http 8000
```

Copy the `https://<id>.ngrok-free.app` URL. Connect it to the app:

1. **Project root** `.env.local` (server-side Vite dev/preview proxy; restart `npm run dev`):
   ```dotenv
   AI_VISION_WORKER_URL=https://<id>.ngrok-free.app
   AI_WORKER_SECRET=<same long-random-secret>
   ```
   The browser calls same-origin `/wager`, `/vision`, `/clip-review`, `/gatekeeper`;
   the Vite proxy injects `X-VANTA-WORKER-SECRET` (the secret never reaches the browser).
2. **Supabase Edge Function secrets** (runpod-controller health probes):
   `AI_VISION_WORKER_URL=https://<id>.ngrok-free.app` and `AI_WORKER_SECRET=<same value>`.
3. **Netlify production** (Site configuration → Environment variables, for the
   `ai-worker-proxy` Edge Function): `AI_VISION_WORKER_URL=https://<id>.ngrok-free.app`
   (or the RunPod proxy URL) and `AI_WORKER_SECRET=<same value>`. The same site
   needs its public Supabase values (`VITE_SUPABASE_URL` and
   `VITE_SUPABASE_PUBLISHABLE_KEY`, or server-only `SUPABASE_URL` and
   `SUPABASE_ANON_KEY`): the Edge Function verifies the caller's Supabase session
   before it injects the worker secret. Public callers can only read
   `/wager/{id}?view=spectator` and `/health`; `/gatekeeper/*` requires any
   signed-in user and `/vision/*` + `/clip-review/*` require active staff
   (`owner`, `manager`, `support`). Match start, watch and score routes require a
   signed-in match participant, active staff or service-role caller. Add
   server-only `SUPABASE_SERVICE_ROLE_KEY` so the same Edge Function can read the
   live pod registry, store sticky routes and route work across scaled workers.

**Verify from Windows (must include the header):**

```powershell
curl.exe -H "X-VANTA-WORKER-SECRET: <long-random-secret>" http://127.0.0.1:8000/health
curl.exe -H "X-VANTA-WORKER-SECRET: <long-random-secret>" https://<id>.ngrok-free.app/healthz
```

A request without the header returns HTTP 401; with no `AI_WORKER_SECRET` set,
the worker fails closed with HTTP 503. `/vision/eventsub` is the only exception
because Twitch signs it with `TWITCH_EVENTSUB_SECRET` HMAC.

## Install on Linux / Docker / RunPod GPU

Python 3.10+ (tested on Python 3.12). `imageio-ffmpeg` provides an FFmpeg
fallback for local Windows installs; Docker installs system `ffmpeg`.

```bash
cd ai-referee
python3 -m venv .venv
source .venv/bin/activate
pip install torch torchvision --index-url https://download.pytorch.org/whl/cpu  # CPU-only only
pip install -r requirements.txt
cp .env.example .env
uvicorn main:app --host 0.0.0.0 --port 8000
```

### Docker (RunPod CUDA or local CPU)

The `Dockerfile` is based on `pytorch/pytorch:2.5.1-cuda12.4-cudnn9-runtime` and
installs FFmpeg, OpenCV runtime libs, PaddleOCR + PaddlePaddle, EasyOCR and
YOLOv8 (`ultralytics`). PyTorch/YOLO and EasyOCR use CUDA on RunPod. The image
installs CPU `paddlepaddle` by default; PaddleOCR then logs `CPU Fallback`
even when CUDA is present. To run PaddleOCR on CUDA too, replace it in the image
with a `paddlepaddle-gpu` wheel that matches the host CUDA/cuDNN version (or
install `paddlepaddle-gpu` and remove `paddlepaddle` in the Dockerfile).

```bash
cd ai-referee
docker build -t vanta-ai-worker .

# RunPod GPU host / CUDA Docker (omit --gpus all on CPU-only Docker Desktop):
docker run --gpus all --env-file .env -p 8000:8000 vanta-ai-worker
```

On RunPod: deploy the image, expose HTTP port `8000`, and add
`AI_WORKER_SECRET` (plus Twitch, Supabase service-role and optional YOLO/OCR
env vars) to the pod environment. The image healthcheck calls `/healthz` with
`X-VANTA-WORKER-SECRET`. The controller's `RUNPOD_WORKER_HEALTH_URL` /
`AI_VISION_WORKER_URL` health probes also send the Supabase secret
`AI_WORKER_SECRET`.

### RunPod production capacity and template settings

- **Capacity:** 1 worker container handles 4 concurrent 1v1 matches = 8 Twitch
  streams. Keep `MAX_CONCURRENT_MATCHES=4` (the default). `/health` reports
  `available_match_slots`; extra requests get `queue_full_manual_review`.
- **Container disk:** `15 GB` (OS, Python packages, OCR/YOLO models and proof
  frames).
- **Volume disk:** `0 GB` (no persistent volume; proofs are uploaded to
  Supabase Storage and cleaned after `RETENTION_DAYS`).
- **Scaling:** `runpod-controller` runs a multi-pod autoscaler on its 2-minute
  tick. Desired pods = `active > 0 ? min(RUNPOD_MAX_PODS, ceil(active / 4)) : 0`
  (default `RUNPOD_MAX_PODS=4`). The primary `RUNPOD_POD_ID` pod handles 4 matches
  (8 streams); extra pods are created from `RUNPOD_POD_TEMPLATE_ID` with
  `MAX_CONCURRENT_MATCHES=4`, `containerDiskInGb=15`, `volumeInGb=0` and tracked in
  `ai_worker_pods`. Surplus pods receive a RunPod stop action, and the Owner Force
  Sleep action stops every scaled pod. Set `RUNPOD_GPU_TYPE_IDS` for optional GPU
  type pinning. Without a template id, only the primary pod runs and the status
  card reports the missing scale-out template.
- **Request routing:** when the Netlify site has server-only
  `SUPABASE_SERVICE_ROLE_KEY`, `ai-worker-proxy` reads `ai_worker_pods` and
  `ai_worker_controller` (10-second cache) and distributes work across the awake
  primary pod and every healthy scaled pod. `POST /start-wager` (and
  `/stream/start`) sends the match to a live pod and, only after `accepted:true`,
  stores the pod in the service-role-only `ai_worker_match_routes` table. A pod
  that answers `accepted:false` (`queue_full_manual_review`) or cannot be reached
  is skipped for the next live pod; no route is saved when every pod is full.
  Public watch (`GET /wager/{id}?view=spectator`, canonical query only) and score
  submission (`POST /wager/{id}/submit-scores`, `/lock-dispute`) read that same
  sticky route, so they reach the pod that holds the in-memory wager. If a pod is
  offline, returns 5xx or returns 404, reads and buffered score submissions retry
  the other live pods and update the stored route. The autoscaler does not stop a
  scaled pod that owns a sticky route updated in the last 2 hours. The 2-minute
  controller tick deletes routes older than 24 hours, so the table stays bounded.
  The live Match Room calls `/start-wager` once, after the row is live, and calls
  `/wager/{id}/submit-scores` after a player reports and after the opponent
  confirms the score (best effort and non-blocking; a worker outage never blocks
  match actions). Start is limited to games whose result metrics the stream worker
  can verify (Warzone, Fortnite, Apex, Halo, R6, NBA 2K, Tekken, Street Fighter);
  other titles skip AI start and use the standard score flow. Start uses each
  captain's linked in-game gamertag from `profiles.linked_gamertags`.
  Vision sessions stay sticky by session id; `/gatekeeper/*` and `/clip-review/*`
  rotate across pods. Without the service role key, the proxy uses only
  `AI_VISION_WORKER_URL` (primary) and keeps sticky routes in memory.


### Twitch Helix token auto-manager

`TWITCH_CLIENT_ID` + `TWITCH_CLIENT_SECRET` enable the app access token manager
(`twitch_auth.py`, `gatekeeper.py`, `evidence_locker.py`). The OAuth token is
cached in memory and refreshed automatically on expiry or on any HTTP 401
before retrying `GET /helix/streams`, `GET /helix/videos`,
`POST /helix/clips` and stream markers. Broadcaster markers still use a user
token with `channel:manage:broadcast` and refresh via `TWITCH_REFRESH_TOKEN` /
`TWITCH_USER_REFRESH_TOKENS`.

### Endpoint names

All worker endpoints are protected by `X-VANTA-WORKER-SECRET`. The Netlify
Edge Function adds Supabase session/staff authorization before injecting that
header (see Quick start step 3):

| Deployment name | Worker route in this repository |
| --- | --- |
| `GET /health` | `GET /health` (alias of `GET /healthz`) |
| `POST /gatekeeper/test` | `POST /gatekeeper/test` (alias of `/gatekeeper/self-test`) |
| `POST /stream/start` | `POST /stream/start` (alias of `POST /start-wager`) |
| `POST /stream/stop` | `POST /stream/stop` with `{"match_id": "..."}` (cancels the capture task) |
| `POST /sandbox/run` | `POST /sandbox/run` with `{"url": "https://www.twitch.tv/videos/..."}` (alias of `POST /clip-review/sandbox-scan`) |

OpenAPI docs are protected by the same header; browser docs cannot add custom
headers, so use the health route or `curl` with the header for verification.

### Run only the clip reader / VOD scan service

`clip_review.py` is also a standalone FastAPI app. It uses the same shared-secret
guard as the main worker (`AI_WORKER_SECRET` + `X-VANTA-WORKER-SECRET` header;
HTTP 401 without it, HTTP 503 when the env var is unset). With the local OCR
packages from `requirements.txt` installed (`easyocr`, `opencv-python-headless`,
`numpy`, `rapidfuzz`) it reads every game in the local reader's GAME list with
**no API key**:

- **Sports games** (MLB The Show, NBA 2K, Madden NFL, EA FC / FIFA, College
  Football, NHL, eFootball): the game score from the score bug and who won.
- **Racing games** (Rocket League, Mario Kart): the player's place. Mario Kart
  reads the live position counter and the final placement screen; Rocket
  League has no placement screen, so a WIN maps to 1st and a LOSS to 2nd.
- **Shooters**: Warzone (kills, contracts, placement, After-Action Report),
  Fortnite, Apex Legends, Rainbow Six Siege, Valorant, Counter-Strike 2, Halo.
- **Fighting games** (Tekken, Street Fighter): the round score and the winner.


```bash
cd ai-referee
uvicorn clip_review:app --host 0.0.0.0 --port 8000
```

Gemini is optional: set `GEMINI_API_KEY` (or `GOOGLE_API_KEY`) to add it as a
second reader for other games, MLB The Show, long VODs and YouTube links.
When neither reader is available, `GET /clip-review/health` reports
`configured: false` with the missing packages. The AI Stream Sandbox uses
`POST /clip-review/sandbox-scan` from the same router.

## Environment (`.env`)

| Variable | Default | Purpose |
|---|---|---|
| `MAX_CONCURRENT_MATCHES` | `4` | Active 1v1 matches per pod (8 streams); further matches get `queue_full_manual_review` |
| `PROOFS_DIR` | `./proofs` | Root folder for proof screenshots |
| `RETENTION_DAYS` | `7` | Cleanup age threshold |
| `CLEANUP_INTERVAL_HOURS` | `6` | Cleanup loop interval |
| `AI_WORKER_SECRET` | unset (required) | Shared secret; every request must send matching `X-VANTA-WORKER-SECRET` (worker fails closed with 503 when unset) |
| `AI_DEVICE` | `auto` | `auto` detects `torch.cuda.is_available()`, `cpu` forces CPU, `cuda` prefers CUDA with CPU fallback |
| `OCR_BACKEND` | `easyocr` | `easyocr` or `paddleocr` |
| `OCR_GPU` | `auto` | `auto` detects CUDA; `true` requests CUDA with CPU fallback; `false` forces CPU |
| `OCR_CONFIDENCE_GATE` | `0.90` | Tokens below this confidence are discarded |
| `OCR_STABLE_FRAMES` | `3` | Identical frames required before trusting a number/banner/scoreboard |
| `SAMPLE_INTERVAL_SECONDS` | `3` | Early/mid-match sampling |
| `FAST_SAMPLE_INTERVAL_SECONDS` | `1` | Sampling at >= 80% of win condition, end signals, banner confirmation |
| `FAST_PROGRESS_THRESHOLD` | `0.80` | Progress point that switches to fast sampling |
| `PRE_MATCH_WINDOW_SECONDS` | `30` | HUD visibility check window |
| `FROZEN_FRAME_SECONDS` | `30` | Identical frame hash duration that flags a frozen stream |
| `AUDIO_PROBE_ENABLED` | `true` | FFmpeg `volumedetect` silence probing |
| `AUDIO_SILENCE_DB` | `-60` | Loudness at/below which audio counts as silent |
| `AUDIO_SILENT_CONFIRMATIONS` | `2` | Consecutive silent probes before flagging |
| `STREAM_CONNECT_TIMEOUT_SECONDS` | `20` | Max wait for a stream to connect |
| `OFFLINE_RETRY_SECONDS` | `5` | Reconnect polling interval |
| `MAX_WAGER_DURATION_SECONDS` | `14400` | Hard cap per match |
| `FINAL_GRACE_SECONDS` | `12` | Grace window after an end signal: waits for pending banner/scoreboard evidence and for both final scoreboards to settle |
| `WEBHOOK_URL` | unset | Default callback URL (per-match `webhook_url` overrides it) |
| `WEBHOOK_SECRET` | unset | If set, adds `X-Referee-Signature: sha256=<hmac-sha256(raw_body)>` |
| `WEBHOOK_MAX_ATTEMPTS` | `3` | Delivery attempts with exponential backoff |
| `GAMES_CONFIG_PATH` | `./games_config.json` | Vision template path |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | unset | Optional, only for real Helix calls in `twitch_auth.py`; capture works without them |
| `CLIP_REVIEW_OCR_ENABLED` | `1` | Free local OCR clip reader (no API key). Set `0` to turn it off |
| `CLIP_REVIEW_OCR_BACKEND` | `easyocr` | Local OCR backend for clip reviews (`OCR_BACKEND` is also read) |
| `CLIP_REVIEW_OCR_LANGUAGES` | `en` | Comma-separated EasyOCR languages (`OCR_LANGUAGES` is also read) |
| `CLIP_REVIEW_OCR_GPU` | `auto` | `auto` detects CUDA, `1` requests CUDA with CPU fallback, `0` forces CPU (`OCR_GPU` is also read) |
| `CLIP_REVIEW_OCR_SAMPLE_FPS` | `2.0` | Frames per second read from a clip by the local reader |
| `CLIP_REVIEW_OCR_MAX_SECONDS` | `120` | Longest part the local reader reads at a time (longer: `CLIP_TOO_LONG`; set `start_seconds` to read a short part of a long video) |
| `CLIP_REVIEW_OCR_STABLE_FRAMES` | `2` | Equal reads in a row before the local reader trusts a value |
| `GEMINI_API_KEY` / `GOOGLE_API_KEY` | unset | Optional second reader: Gemini watches one clip and returns the player's stats or game score (any game, long VODs, YouTube links). Key: https://aistudio.google.com/api-keys |
| `GEMINI_MODEL` | `gemini-3.8-flash` | Gemini model used for clip reviews |
| `CLIP_REVIEW_UPLOAD_LIMIT_MB` | `200` | Max size of an uploaded clip file |
| `CLIP_REVIEW_MAX_TWITCH_SECONDS` | `1200` | Reject longer Twitch clips/VODs before downloading |
| `CLIP_REVIEW_TIMEOUT_SECONDS` | `240` | Max time for one AI review call |
| `CLIP_REVIEW_DOWNLOAD_TIMEOUT_SECONDS` | `180` | Max time for a Twitch clip download (`yt-dlp`) |
| `YTDLP_BIN` | unset | Override the `yt-dlp` command; default uses `python -m yt_dlp` |
| `YTDLP_COOKIES_FILE` | unset | Optional Netscape `cookies.txt` for YouTube downloads. Helps when YouTube asks the server to sign in |
| `YTDLP_PROXY` | unset | Optional proxy URL for YouTube downloads (for example a residential proxy) when YouTube blocks the server IP |

## API

### `POST /start-wager`

```json
{
  "match_id": "match_abc123",
  "game": "warzone",
  "player1_stream_url": "https://www.twitch.tv/channel_one",
  "player2_stream_url": "https://www.twitch.tv/channel_two",
  "player1_gamertag": "NeonPhantom#8821",
  "player2_gamertag": "RivalAce#5521",
  "player1_id": "user_101",
  "player2_id": "user_202",
  "wager_config": { "type": "highest_total", "metric": "kills",
                    "tie_breakers": [{ "metric": "placement", "direction": "lower" }],
                    "target": 20 },
  "webhook_url": "https://your-site.example/api/referee-callback"
}
```

- `match_id` is optional (generated as `w_<12 hex>`); allowed characters are
  letters, digits, `.`, `_`, `-` (1–80, no `..`). Duplicate IDs return `409`.
- `player1_id` / `player2_id` default to `"player1"` / `"player2"` and are the
  IDs used in `winner_id` / `player*_reported_winner` (the literal strings
  `"player1"` / `"player2"` are also accepted in submissions).
- Stream URLs must be public Twitch channel URLs; they are normalized to
  `https://www.twitch.tv/<channel>`.
- If `MAX_CONCURRENT_MATCHES` is reached, the response is HTTP 200 with
  `{"status": "queue_full_manual_review", "accepted": false, ...}` so the site
  can fall back to normal player score submission.
- A successful start returns `{"status": "accepted", "accepted": true, "match_id": ...}`.

### `wager_config` types

| Type | Example |
|---|---|
| `first_to_target` | `{"type":"first_to_target","metric":"kills","target":15}` |
| `first_to_target` + contracts | `{"type":"first_to_target","metric":"contracts_completed","target":5,"contract_type":"bounty"}` |
| `highest_total` | `{"type":"highest_total","metric":"kills","tie_breakers":[{"metric":"placement","direction":"lower"}]}` |
| `lowest_total` | `{"type":"lowest_total","metrics":["deaths","placement"],"tie_breakers":[{"metric":"damage","direction":"higher"}]}` |
| `weighted_points` | `{"type":"weighted_points","weights":{"pts":1,"reb":1.2,"ast":1.5},"target_points":80,"tie_breakers":[{"metric":"pts","direction":"higher"}]}` |
| `team_round_match` | `{"type":"team_round_match","rounds_to_win":4,"win_by_two":true,"round_metric":"round_score"}` |

- `target` / `target_points` are optional progress hints (used for the 80% fast
  sampling switch); they do not decide the winner by themselves for `highest_total`,
  `lowest_total`, or `weighted_points` — those wait for the match-end signal.
- `first_to_target` logs `first_reached_at` / `verified_at` when a target is
  reached; earlier verified timestamp wins. If both reach on the same sample,
  higher value then configured tie-breakers apply.
- `team_round_match`: `win_by_two: false` is standard first-to-`rounds_to_win`
  (e.g. R6 4-3 ends). `win_by_two: true` requires reaching the target **and** a
  two-round lead (4-2 wins, 4-3 continues, 5-3 wins, 6-4 wins after 4-4). A
  verified `VICTORY`/`DEFEAT` end banner must agree with the round score; a
  score/banner conflict or missing evidence is inconclusive.

### `GET /wager/{match_id}`

- Default (`?view=full`): backend view with live verified metrics, per-player
  metric confidences, HUD status, gamertag verification, stream integrity,
  match evaluation, events, proof paths, resolution, and webhook delivery state.
  Includes a nested sanitized `spectator` object.
- `?view=spectator`: sanitized TikTok-style feed object for public overlays —
  display names are `Player 1` / `Player 2`, with metrics, scores, progress,
  leader/winner (only for final resolutions), confidence and timestamps. It
  contains **no** gamertags, stream URLs, proof paths, or resolution internals.
  Use this view for anything visible in the players' Match Room.

### `POST /wager/{match_id}/submit-scores`

```json
{
  "player1_reported_winner": "player1",
  "player2_reported_winner": "user_202",
  "player1_reported_score": { "kills": 15 },
  "player2_reported_score": { "kills": 12 },
  "timeout_expired": false
}
```

Decision matrix:

1. **Both players agree** → `confirmed_by_players`, `winner_id`, `admin_required: false`.
2. **Conflict + AI confidence >= 0.90 + gamertags verified + no blocking stream
   issue** → `resolved_by_ai_referee` with `winner_id`, `ai_confidence`,
   `proof_screenshot_paths`.
3. **Conflict + AI confidence < 0.90 / no verdict / gamertag mismatch or
   unverified / stream issue** → `needs_admin_review` with `winner_id: null` and
   saved proof paths.
4. **Single submission with `timeout_expired: true`** → a high-confidence AI
   verdict (>= 0.90) confirms the submitting player's reported winner; if the AI
   disagrees or is unavailable, `needs_admin_review`.

Final resolutions (`confirmed_by_players`, `resolved_by_ai_referee`) are
idempotent: later submissions return the stored result with `idempotent: true`.
`needs_admin_review` can be re-evaluated once AI evidence arrives.

### `POST /wager/{match_id}/lock-dispute`

Body: `{"reason": "optional text"}` (body optional). Creates
`<PROOFS_DIR>/<match_id>/disputed.lock` so cleanup never deletes that folder.
Works for safe match IDs even if the in-memory match record no longer exists.

### `GET /healthz`

Returns active worker count, concurrency cap, OCR settings, proof retention
settings, and supported games.

### Webhook

When the AI finishes recording a match, the service POSTs JSON to the per-match
`webhook_url` (or `WEBHOOK_URL`):

```json
{
  "event": "wager.ai_completed",
  "type": "ai_completed",
  "match_id": "match_abc123",
  "status": "ai_completed",
  "occurred_at": "2026-12-22T12:00:00.000000Z",
  "ai_result": { "winner_slot": "player1", "winner_id": "user_101", "confidence": 0.97, "...": "..." },
  "integrity": { "gamertags_verified": true, "blocking_issues": [], "can_ai_break_tie": true },
  "wager": { "...": "..." },
  "proof_screenshot_paths": ["/abs/path/proofs/match_abc123/gamertag_check_player1_....jpg"],
  "proof_folder": "/abs/path/proofs/match_abc123",
  "disputed_locked": false,
  "spectator": { "...": "..." }
}
```

Retries use exponential backoff (`WEBHOOK_MAX_ATTEMPTS`,
`WEBHOOK_RETRY_BASE_SECONDS`). If `WEBHOOK_SECRET` is set, verify
`X-Referee-Signature` = `"sha256=" + HMAC_SHA256(secret, raw_request_body)`.

### Clip reader API (local only)

Local read-only clip reader API kept for testing; the web app no longer has an
AI Clip Review panel. One clip in, one verdict out: the reader reports the
tracked player's stats for that clip — Kills / Assists / Deaths for shooters,
Runs / Hits / RBIs for MLB, Points / Rebounds / Assists for basketball, Goals
for soccer, and so on. It never touches wallets, matches, the ledger or
prize payments. The AI Stream Sandbox uses `POST /clip-review/sandbox-scan` from the
same router.

Two readers:

- **Free local OCR reader** (default, no API key): `clip_ocr.py` takes frames
  from the clip with OpenCV and runs the local readers in `ocr_readers.py`
  with the templates in `games_config.json`.
- **Gemini AI** (optional second reader, needs `GEMINI_API_KEY`): native video
  understanding for any game, MLB The Show, long VODs and YouTube links.

- `GET /clip-review/health` — `{status, service, configured, ai_configured,
  ocr_ready, ocr_backend, ocr_games, ocr_max_seconds, engines, model,
  downloader, upload_limit_mb, max_twitch_seconds, supported_sources}`.
  `configured` is true when at least one reader is ready.
- `POST /clip-review` — JSON `{ "url": "https://clips.twitch.tv/..." |
  "https://www.twitch.tv/videos/..." | "https://www.twitch.tv/<channel>" |
  "https://www.youtube.com/watch?v=...", "game_hint": "optional",
  "player_hint": "optional", "engine": "auto" | "ocr" | "gemini",
  "start_seconds": 90, "end_seconds": 300 }`. `start_seconds` and `end_seconds`
  are optional (0–86400) and apply to the free local reader only: they mark the
  start and stop of one game in the stream/video (absolute times from the start
  of the stream or video; stop alone means from 0:00). Returns `{review_id,
  status, created_at, reviewed_in_ms, model, engine, source, game, category,
  detail, tracked_player, answer, primary, stats, evidence, confidence,
  caveats}` (`engine` is `ocr` or `gemini`; local results use `model:
  "local-ocr:easyocr"`). When a start and/or stop time is used, the local
  result's `source` also has `clip_start_seconds` and `clip_end_seconds` for the
  part that was actually read, `selected_start_seconds` / `selected_end_seconds`
  for the requested game part, and `partial_segment: true` when only the end of
  that part was read. A resolved Twitch live channel result has `kind:
  "twitch_live"`, `channel` and `video_id` (the current VOD used for the cut).
- `POST /clip-review/upload` — raw video body with headers `X-Clip-Filename`,
  optional `X-Clip-Game-Hint`, `X-Clip-Player-Hint`, `X-Clip-Engine`,
  `X-Clip-Start-Seconds` and `X-Clip-End-Seconds` (URL-encoded; whole seconds,
  local reader only).

How it works:

- **Reader choice (`engine`)**: `auto` (default) uses the free local reader
  when the `game_hint` maps to a local template and OCR is installed, then
  Gemini when a key is set, then asks for a supported game (`OCR_GAME_REQUIRED`)
  or reports the reader missing (`OCR_NOT_INSTALLED`). `ocr` forces the local
  reader; `gemini` forces Gemini (`AI_REVIEWER_NOT_CONFIGURED` without a key).
  Another value gives `INVALID_ENGINE`.
- **Free local reader (every game in the GAME list)**: downloads Twitch
  clips/VODs/live channel VODs (`yt-dlp`) or YouTube videos/Shorts to a temp
  folder, then reads frames at `CLIP_REVIEW_OCR_SAMPLE_FPS` (HUD counters and
  the sports score bug every 2nd frame, event banners every frame, scoreboard
  every 2nd frame when a player name is given, end screen every 3rd frame,
  active contract box every 4th frame). One clip is read at a time; a second
  request gets `OCR_BUSY` (HTTP 429). Clips longer than
  `CLIP_REVIEW_OCR_MAX_SECONDS` with no start/stop time get `CLIP_TOO_LONG`
  before download. With a start and/or stop time, the reader picks one game
  part: a part that fits in `CLIP_REVIEW_OCR_MAX_SECONDS` is downloaded/reached
  whole; a longer part is read from its **end** (only the last
  `CLIP_REVIEW_OCR_MAX_SECONDS` before the stop time is downloaded via
  `--download-sections` + ffmpeg, or read from an upload by seeking with
  OpenCV), because the final score, HUD counters and end screen are there.
  `partial_segment` is then `true`, Warzone contracts show `Not shown`
  instead of a false `0`, and a caveat says earlier events were not counted.
  Evidence times use the original video/stream clock; `clip_start_seconds` /
  `clip_end_seconds` show the part actually read. The OCR read is capped at
  the stop time even when yt-dlp's keyframe cut adds a few extra seconds to the
  downloaded file, and `clip_end_seconds` reports the real read end when the
  file is shorter than planned. A start at or past the end
  gives `CLIP_START_OUT_OF_RANGE`; a stop past the end gives
  `CLIP_END_OUT_OF_RANGE`; a stop at or before the start gives
  `INVALID_TIME_RANGE`. On a CPU-only server a 40-second 1080p clip takes
  about 1.5–2 minutes.
- **Twitch live channel links (one game with start/stop)**: paste
  `https://www.twitch.tv/<channel>`, the raw channel name, `go.twitch.tv/<channel>`,
  `twitch.tv/popout/<channel>/chat` or `player.twitch.tv/?channel=<name>`
  while the channel is live and has a public VOD. The server runs `yt-dlp
  --live-from-start -J <channel URL>`, which returns the in-progress VOD
  (`webpage_url` = `https://www.twitch.tv/videos/<id>`) and the stream length so
  far (`duration`), then downloads only the selected start/stop section from
  that VOD URL. A start or stop time is required (`TWITCH_TIME_REQUIRED`). An
  offline channel gives `TWITCH_CHANNEL_OFFLINE` (paste the channel's VOD link
  from Past Broadcasts instead); a live stream with no public VOD gives
  `TWITCH_VOD_UNAVAILABLE`. Live channel links work with the free local reader
  only; Gemini returns `TWITCH_LIVE_NEEDS_LOCAL_READER`. For an in-progress
  Twitch VOD, a section starting at 0 is requested as `*0.001-<end>` because
  yt-dlp otherwise records from the live edge. A direct VOD link of an
  in-progress stream also works with start/stop. The game start and end are
  given by the caller; the API does not auto-detect game boundaries in a long
  stream.
- **What the Warzone template reads**: kills from the top-right HUD counter
  (ROI `0.895, 0.116, 0.042, 0.048`, calibrated on a real 1080p Twitch clip:
  14 → 16 → 17 → 19 kills), `CONTRACT COMPLETE` banners (count + contract type
  from the active-contract box; cooldown 15 s), final placement
  (`PLACEMENT / PLACED / RANK #N`) and VICTORY/DEFEAT from the end screen,
  and the player's row (KILLS / DEATHS / DAMAGE) on the final After-Action
  Report. The end-screen, banner, active-contract box and After-Action Report
  ROIs are starting template values that were not yet calibrated on real
  end-screen footage: check them with `calibrate.py` on your own clip before
  you rely on placement or the scoreboard numbers. The scoreboard row is only
  read when `player_hint` is given. Placement and the
  scoreboard are not visible in every clip: missing values show `Not shown`
  with a caveat. The shared Warzone template no longer has a live placement
  counter (the old ROI was not a real HUD element); placement comes from the
  end screen or the scoreboard.
- **What the sports templates read**: the score bug (`TeamA 102 - 98 TeamB`,
  via the `team_score` block in `games_config.json`). The reader returns both
  team names and scores, the score as the headline stat, the `Winner` stat (or
  `Tie`) and one sentence such as `LAL 102, BOS 98. LAL wins.` It uses the last
  clear reading in the clip, so a clip that ends before the game does can show
  a score that is not final (the caveat says so). The score bug must show team
  names or abbreviations next to the numbers; numbers alone give `Not shown`.
  NBA 2K also keeps its player box score (PTS / REB / AST) when a player name
  is given. Every sports score bug ROI is a stock top-center / top-left
  template that was not yet calibrated on real footage: run `calibrate.py` on
  your own clip before you rely on the winner.
- **What the racing templates read**: Mario Kart reads a live position counter
  (`1st`, `2nd` ... from the HUD) and a final placement screen (`#N`), and
  Mario Kart's VICTORY/DEFEAT banner. Rocket League has no position HUD, so its
  template maps a WIN end banner to 1st and a LOSS end banner to 2nd
  (`placement_from_result`). A live counter gives "You were in 2nd place at the
  end of this clip" with a caveat; an end screen gives "You finished 1st".
- **What the other templates read**: Apex Legends (kills counter, end banner,
  placement card), Valorant / Counter-Strike 2 / Halo (K / A / D scoreboard row
  with a player name, plus the VICTORY/DEFEAT end banner), and Tekken / Street
  Fighter (round score counters `X - Y` and the end banner, reporting rounds
  won, opponent rounds and the winner).
- **Accuracy**: local OCR reads only what is on screen with the template ROIs
  in `games_config.json`. Other HUD layouts, resolutions or overlays can lower
  accuracy — recalibrate ROIs with `calibrate.py` when a game updates. All
  templates except the Warzone kills counter, contract banner and After-Action
  Report are starting values that were not calibrated on real footage.
- **Gemini reader**: **YouTube** links go straight to Gemini as a `fileData`
  URI (canonical `youtube.com/watch?v=<id>`), so no download happens on this
  server. **Twitch clips and VODs** are resolved with `yt-dlp`; clips longer
  than `CLIP_REVIEW_MAX_TWITCH_SECONDS` are rejected with `CLIP_TOO_LONG`. The
  file is sent through the Gemini Files API, polled until `ACTIVE`, reviewed,
  then deleted. **Uploads** use the same Files API. MP4, MOV, WebM, AVI, MPEG,
  WMV, FLV and 3GP are accepted, up to `CLIP_REVIEW_UPLOAD_LIMIT_MB`. Start and
  stop times are ignored by Gemini. Twitch live channel links are rejected
  with `TWITCH_LIVE_NEEDS_LOCAL_READER`; YouTube live streams give
  `LIVE_CHANNEL_NOT_SUPPORTED`.
- **YouTube downloads (local reader)**: `yt-dlp` fetches a video + audio DASH pair (prefers H.264 720p + m4a) and `ffmpeg`
  (`imageio-ffmpeg`) merges it into one MP4, then the local OCR reader takes frames. With a start/stop time, `yt-dlp` downloads only
  that one section (`--download-sections` + `--force-keyframes-at-cuts`); a selected part longer than the local limit downloads only its last `ocr_max_seconds` before the stop time, so long videos are not fetched in full. If Node is installed,
  `--js-runtimes node` lets `yt-dlp` solve YouTube's JS challenge. YouTube blocks many cloud/server IPs with
  "Video unavailable": for those videos the error tells the caller to download the video and upload it.
  On your own server, set `YTDLP_COOKIES_FILE` (Netscape cookies.txt) and/or `YTDLP_PROXY` to allow downloads.
- Twitch clips are single MP4 files, so they download without `ffmpeg`.
  Twitch VODs use separate video and audio HLS streams and need `ffmpeg` to
  merge them: `download_twitch_clip` uses system `ffmpeg` when present, or the
  binary shipped by `imageio-ffmpeg` (already in `requirements.txt`) through
  `--ffmpeg-location`. Without either, VODs end in `CLIP_FORMAT_UNSUPPORTED`
  while clips and YouTube links still work.
- A raw numeric Twitch VOD ID (for example `1302227402`) is accepted like
  `https://www.twitch.tv/videos/1302227402`.
- Error responses are `{"error": "CODE", "message": "..."}`: `INVALID_CLIP_URL`,
  `UNSUPPORTED_CLIP_SOURCE`, `CLIP_URL_REQUIRED`, `LIVE_CHANNEL_NOT_SUPPORTED`
  (YouTube live stream), `TWITCH_TIME_REQUIRED`, `TWITCH_CHANNEL_OFFLINE`,
  `TWITCH_VOD_UNAVAILABLE`, `TWITCH_LIVE_NEEDS_LOCAL_READER`,
  `CLIP_TOO_LONG`, `CLIP_START_OUT_OF_RANGE`, `CLIP_END_OUT_OF_RANGE`,
  `INVALID_TIME_RANGE`, `INVALID_START_TIME`, `INVALID_END_TIME`,
  `CLIP_DOWNLOADER_MISSING`, `CLIP_DOWNLOAD_FAILED`,
  `CLIP_DOWNLOAD_TIMEOUT`, `CLIP_FORMAT_UNSUPPORTED`, `CLIP_UNREADABLE`,
  `UNSUPPORTED_VIDEO_TYPE`, `CLIP_EMPTY`, `CLIP_TOO_LARGE`, `INVALID_ENGINE`,
  `OCR_NOT_INSTALLED`, `OCR_GAME_REQUIRED`, `OCR_GAME_NOT_SUPPORTED`,
  `OCR_BUSY`, `OCR_UNAVAILABLE`, `OCR_FAILED`, `AI_REVIEWER_NOT_CONFIGURED`,
  `AI_AUTH_FAILED`, `AI_RATE_LIMITED`, `AI_MODEL_UNAVAILABLE`,
  `AI_REGION_UNSUPPORTED`, `AI_REQUEST_REJECTED`, `AI_REQUEST_FAILED`,
  `AI_UPSTREAM_ERROR`, `AI_UPLOAD_FAILED`, `AI_TIMEOUT`, `AI_UNREACHABLE`,
  `AI_BAD_RESPONSE`, `AI_BLOCKED`. A JSON `start_seconds` or `end_seconds`
  outside 0–86400 gets FastAPI's standard 422 validation response;
  `INVALID_START_TIME` / `INVALID_END_TIME` are for bad
  `X-Clip-Start-Seconds` / `X-Clip-End-Seconds` upload headers.

The AI Stream Sandbox calls `POST /clip-review/sandbox-scan` on its own origin;
the Vite dev and preview servers proxy `/clip-review`, `/wager`, `/vision` and
`/gatekeeper` to `AI_VISION_WORKER_URL` when it is set (local PC / ngrok testing
with blank RunPod keys), otherwise to `AI_REFEREE_URL` (default
`http://127.0.0.1:8000`).

### Module A gatekeeper (`/gatekeeper`)

Pre-match stream gatekeeper. It uses only the public Twitch HLS feed, the Twitch
Helix API and local Streamlink / FFprobe / FFmpeg / OCR tools (no in-game APIs).
There is no mock mode: missing `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` fails
with `helix_not_configured`.

| Endpoint | Purpose |
| --- | --- |
| `POST /gatekeeper/preflight` | Run the five checks below for one player. Body: `{ channel, in_game_gamertag, game_id?, hud_regions?, player_slot?, h2h_match_id?, tournament_match_id?, tournament_id? }`. Returns `passed`, `user`, `stream`, ordered `checks`, `failed_checks`, `skipped_checks`, `requirements`, `match`. Expired user OAuth tokens are refreshed through `refresh_token` before the checks when configured (`TWITCH_REFRESH_TOKEN`, `TWITCH_USER_REFRESH_TOKENS`, `twitch_oauth_tokens`). |
| `POST /gatekeeper/self-test` | Player "Test My Stream": 5-second dry run of the same Module A checks with zero escrow impact. Returns `dry_run: true`, `sample_seconds: 5.0`, `escrow_impact: "none"` and an ordered green/red `readiness` checklist (`live`, `quality`, `vod`, `clips`, `hud`). |
| `POST /gatekeeper/markers` | Create a Twitch stream marker at match start or end. Body: `{ channel, stage: "start" \| "end", description?, duration_seconds?, user_access_token? }`. Needs a broadcaster user token with `channel:manage:broadcast`: per-channel tokens from `TWITCH_USER_ACCESS_TOKENS` (`{"login":"token"}` JSON) are used first, then the default `TWITCH_USER_ACCESS_TOKEN`, then `user_access_token` in the request. Per-channel tokens let an H2H match or a tournament bracket mark both players' channels. Returns `passed`, `marker`, or a clear error code. |
| `GET /gatekeeper/health` | Tool availability, `helix_configured`, `user_token_configured`, token refresh configuration, Helix write queue snapshot, allowed tiers and thresholds (no secrets). |

`POST /helix/clips` and `POST /helix/streams/markers` calls are throttled through a
process-wide token-bucket queue (`helix_queue.py`, `TWITCH_RATE_LIMIT_CAPACITY`,
`TWITCH_RATE_LIMIT_REFILL_PER_SEC`) so simultaneous bracket starts stay inside
Twitch rate limits. Backup clips created by `evidence_locker.py` share the queue.
Stream markers refresh an expired user token first and retry once on HTTP 401.

Preflight checks (`checks[].id`):

1. `live` — `GET /helix/streams`: requires `type == "live"`; stores `started_at` in `data.started_at`.
2. `vod` — `GET /helix/videos?user_id=...&type=archive&first=1`: an archive VOD must exist and its `created_at` must be within 2 minutes (`GATEKEEPER_VOD_TOLERANCE_SECONDS`) of `started_at`. Missing VODs fail with `vod_disabled`.
3. `clips` — `POST /helix/clips`: passes only on `202 Accepted` and saves `clip_url` / `clip_id`. `403` / `404` fail with `clips_disabled` and ask the player to enable Clips in the Twitch Creator Dashboard.
4. `quality` — Streamlink is locked to `1080p60`, `720p60` or `720p30` (Streamlink key `720p`); `480p` or lower is never selected. FFprobe samples 5 seconds (`-read_intervals %+5`) and enforces 2500 kbps for 720p30, 4500 kbps for 720p60 and 6000 kbps for 1080p60. Other tiers (for example 1080p30 or 936p60) fail.
5. `hud` — local OCR on FFmpeg-captured HLS frames checks that `in_game_gamertag` is visible in the HUD (`hud_regions` from `game_ocr_templates.regions` or the full frame). Fails with `gamertag_not_visible` (webcam/overlay block or Streamer/Anonymous Mode hint) or `streamer_mode`.

A preflight passes only when all five checks pass. Checks that could not run
(for example because the channel is offline) are reported as `skipped` with a
reason. Part 1 returns JSON; persisting rows to Supabase (`match_telemetry`,
`ai_evidence_artifacts`, `anti_cheat_signals`) is wired in Part 2.

## Vision & Safeguards

- **Gamertag anti-spoofing:** each player's registered ID is searched in lobby /
  squad HUD / kill-feed / scoreboard regions using fuzzy matching (>= 0.85,
  canonicalizing common OCR confusions such as `0/O`, `1/I`, `5/S`, `8/B`).
  A non-matching tag in a player-specific slot flags `gamertag_mismatch` and
  blocks AI tie-breaking.
- **Confirmed event banners:** exact normalized text, 3 identical frames,
  15-second cooldown and presence debounce. `CONTRACT FAILED` / `CONTRACT ACTIVE`
  are ignored. Sustained unreadable/blank crops end the current banner presence
  (so a later contract banner can count again after the cooldown), while one
  dropped OCR frame does not re-arm it. When `contract_type` is set, the
  active-contract box is OCR'd before/at the banner and must match the
  configured aliases within `active_contract_max_age_seconds`.
- **End-of-match settling:** after an end banner/placement, scoreboard-enabled
  games wait inside `FINAL_GRACE_SECONDS` for the observed players' final
  scoreboards to latch before locking the verdict, so totals and proof
  screenshots come from the final table when available. `final_signal: true`
  locks the first stable scoreboard as the end signal (Warzone After-Action
  Report, NBA 2K end-of-game box score). Rainbow Six Siege's K/A/D scoreboard
  can be opened mid-match, so its template sets `final_signal: false` and uses
  the VICTORY/DEFEAT end banner + `round_score` (with the grace window
  collecting the final stats screen).
- **Scoreboard reader:** groups OCR tokens into rows, finds the registered
  gamertag row first (fuzzy >= 0.85), then reads stat columns aligned horizontally
  to the right of the name (columns left of the name are rejected).
- **Pre-match HUD check:** required static counters must be parsed at >= 0.90
  confidence within the first 30 seconds; otherwise status becomes `hud_blocked`
  with a `hud_blocked` warning, proof, and blocking integrity issue. It recovers
  automatically if the HUD becomes readable (`hud_recovered` event).
- **Integrity checks:** FFmpeg audio silence (2 consecutive probes), identical
  frame hash > 30 s (`frozen_stream`), offline streams, and abrupt scene cuts
  (`scene_cut` events + count). Blocking issues prevent AI tie-breaking.
- **Sampling:** 3 s early/mid match; switches to 1 s at >= 80% progress, after an
  end signal, or while a banner is being confirmed.
- **State locks:** counters reject low-confidence reads, unstable reads,
  backwards decreases, and impossible jumps (`max_step`); final values, banners,
  scoreboards, rules verdicts, and analyzers lock after completion.
- **Score bug reader (sports clip reviews):** `ScoreBugReader` OCRs the score
  bug region, matches `left team, left score, right score, right team`, fixes
  common digit confusions inside the two score groups (`O -> 0`, `I -> 1` ...),
  and requires the same score on `stable_frames` frames in a row before it
  trusts it. `calibrate.py --validate-only` checks the `team_score` ROI too.

## Games Config & Calibration

`games_config.json` stores normalized ROIs (`x, y, w, h` as 0.0–1.0 fractions)
so templates work across 720p/1080p/4K. The bundled values are **starting
templates for a 16:9 layout** — game HUDs vary by platform, safe-area settings,
and broadcast overlays, so calibrate before production.

```bash
# Validate every template (all ROIs, metric references, required HUD boxes)
python calibrate.py --validate-only

# Draw all ROIs on a local screenshot and OCR every region with EasyOCR
python calibrate.py --game warzone --image samples/warzone_1080p.png

# Draw only (no OCR model load)
python calibrate.py --game fortnite --image samples/fortnite.png --no-ocr

# Test gamertag OCR against configured gamertag regions
python calibrate.py --game nba_2k --image shot.png --gamertag "NeonPhantom#8821"
```

Outputs an annotated JPEG in `calibration_output/` and per-region OCR text,
confidence, parsed values, and token counts. Use `--json` for machine-readable
output and adjust `games_config.json` until the readings are clean.

## Tests

```bash
cd ai-referee
pip install -r requirements-dev.txt
pytest -q
```

The default suite uses deterministic fake OCR engines and synthetic frames to
cover: rules engine (all 5 match types, tie-breakers, overtime, state lock),
vision readers (preprocessing, smoothing, confidence gate, banners, contracts,
scoreboard, gamertags, match end), real FFmpeg audio probing (tone vs silence),
proof/cleanup/dispute locks, and the API decision matrix, concurrency cap, HUD
blocking, offline streams, webhook retries/signature, and spectator sanitization.

Real local EasyOCR inference tests are opt-in (they need the installed EasyOCR
models):

The clip reviewer tests need only the light dependencies (`fastapi`, `uvicorn`,
`pydantic`, `httpx`, `pytest`; `yt-dlp` is optional for the downloader tests).
They stub Gemini and `yt-dlp`, so run them with `--noconftest` if the OCR stack
is not installed:

```bash
pytest --noconftest tests/test_clip_review.py -q
pytest --noconftest tests/test_gatekeeper.py -q
```

The gatekeeper tests fake Twitch Helix, Streamlink, FFprobe, frames and OCR,
so they need only the light dependencies (`fastapi`, `pydantic`, `httpx`,
`pytest`).

```bash
RUN_REAL_OCR=1 pytest tests/test_real_ocr.py -q -s
```

## Module B/C: AI Vision Worker (`/vision`)

`vision_worker.py` mounts `/vision` on the main app (and exposes the same router
for tests). It watches public Twitch streams with Streamlink + OpenCV, uses the
same games as `games_config.json` (no game, format or scoring rule is changed),
and supports both H2H matches and bracket tournament matches through the
session `scope` object (`h2h` or `tournament`).

- **Sampling:** normal gameplay is sampled at 2-5 FPS (default 3). Every session
  also keeps a 15-second rolling 60 FPS ring buffer (JPEG frames in RAM).
  Scoreboard / end-of-match triggers rewind 2 seconds and inspect those frames
  at 60 FPS to catch quick scoreboard taps. Rewound frames skip banner OCR and
  reuse the trigger frame's flags; only the scoreboard or summary table OCR runs.
- **OCR:** each ROI is cropped, upscaled 2x-3x (bicubic), converted to grayscale
  and adaptively thresholded, then read by PaddleOCR (optional YOLOv8 detector
  when `VISION_YOLO_MODEL` is set; otherwise template ROIs are used).
- **Row lock:** clan tags (`[TAG]`) are stripped and the registered gamertag is
  matched with RapidFuzz (`>= 85%`) to lock the player's Y-axis row; stats are
  read at percentage X offsets of the row, so 720p / 1080p / 1440p / 4:3
  stretched streams share one template.
- **Templates:** rows come from `public.game_ocr_templates` when present (filtered
  to the vision profile rows) and fall back to the packaged catalog. Migration
  `20261225000003_ai_vision_templates.sql` seeds 42 rows for the 15 games that
  exist in the website `games_config` table. Counter-Strike 2 exists in the
  bundled catalog; the seed skips it because the `games_config` table has no
  `counter_strike_2` row (the seed never creates or changes games). CS2 sessions
  use the bundled template and still persist `match_integrity_states`, because
  `game_id` is stored there as text, not as a foreign key.
- **Anti-cheat:** 7 of 10 consecutive sampled frames must agree before a value is
  emitted. Cumulative stats cannot decrease or jump with impossible per-second
  deltas (the one-time BR `WARMUP -> PLANE_INFIL` reset is allowed). A
  "Spectating" banner freezes stats. Active gameplay going straight to a main
  menu or lobby without a Victory/Defeat screen raises `early_forfeit` and marks
  the state `EARLY_FORFEIT_REVIEW`. A Twitch `stream.offline` drop longer than
  15 seconds mid-match raises `stream_interrupted` and marks the match
  `INTERRUPTED_REVIEW`.
- **PUBG tie-breaker:** the PUBG summary extracts Final Placement, Kills,
  Assists and Total Damage Dealt anchored to the gamertag row. The final result
  includes `tiebreaker: {rule: "TIEBREAKER_DAMAGE", metric: "damage",
  ai_total_damage_dealt, blind_submission_required: true, verify_against:
  "ai_total_damage_dealt"}` for Part 3 routing.

### `/vision` endpoints

| Method + path | Purpose |
|---|---|
| `GET /vision/health` | Worker health, config summary and persistence status |
| `GET /vision/templates` | Bundled vision game ids and configured template sources |
| `GET /vision/templates/{game_id}` | Resolved profile (regions, banners, patterns) for a game |
| `POST /vision/sessions` | Create a H2H or tournament session (`scope`, `game_id`, `twitch_login`, `gamertag`, optional `twitch_user_id`, `auto_capture`) |
| `GET /vision/sessions` | List active session snapshots |
| `GET /vision/sessions/{session_id}` | Session snapshot: state, stats, summary, bursts, recent updates, counters, signals |
| `POST /vision/sessions/{session_id}/frames` | Ingest a base64 JPEG/PNG frame with an optional timestamp (tests, relays, custom capture) |
| `DELETE /vision/sessions/{session_id}?force_finalize=` | Stop a session (optionally finalize with current votes) |
| `POST /vision/eventsub` | Twitch EventSub webhook (`stream.offline`, `stream.online`, verification + revocation) |

Sessions with `auto_capture: true` start a daemon thread that resolves the
channel with Streamlink (`VISION_CAPTURE_QUALITY`, default `720p60`) and reads
frames with OpenCV. Live capture requires Streamlink and network access to
Twitch; it cannot run in offline tests.

### Module B/C environment

| Variable | Default | Purpose |
|---|---|---|
| `VISION_NORMAL_FPS` | `3` | Normal gameplay sample rate; clamped to 2-5 FPS |
| `VISION_RING_FPS` | `60` | Rolling ring buffer rate |
| `VISION_RING_SECONDS` | `15` | Ring buffer length in seconds |
| `VISION_REWIND_SECONDS` | `2` | Rewind window inspected at 60 FPS on scoreboard / end screen |
| `VISION_BURST_COOLDOWN_SECONDS` | `1` | Minimum gap between 60 FPS bursts |
| `VISION_OFFLINE_THRESHOLD_SECONDS` | `15` | `stream.offline` duration that marks `INTERRUPTED_REVIEW` |
| `VISION_VOTE_WINDOW` / `VISION_VOTE_REQUIRED` | `10` / `7` | Temporal voting agreement |
| `VISION_RING_JPEG_QUALITY` / `VISION_RING_MAX_MB` | `85` / `256` | Ring buffer memory limit |
| `VISION_OCR_LANGUAGES` / `VISION_OCR_GPU` | `en` / `auto` | PaddleOCR language list and device (`auto` uses `torch.cuda.is_available()`, CPU fallback when absent) |
| `VISION_YOLO_MODEL` / `VISION_YOLO_CONFIDENCE` | blank / `0.35` | Optional YOLOv8 weights; blank disables YOLO and uses template ROIs |
| `VISION_YOLO_GPU` | `auto` | YOLOv8 device (`auto` uses CUDA when available, else CPU; retries CPU on CUDA error) |
| `VISION_EVIDENCE_BUCKET` / `VISION_EVIDENCE_PURGE_DAYS` | `vision-evidence` / `7` | Private evidence bucket and auto-purge age for undisputed AI artifacts |
| `VISION_CAPTURE_QUALITY` | `720p60` | Streamlink quality for live capture |
| `VISION_CAPTURE_RETRY_SECONDS` | `2` | Reconnect delay for the Streamlink capture thread |
| `TWITCH_EVENTSUB_SECRET` | unset | EventSub HMAC secret; the webhook returns 503 when unset |
| `TWITCH_EVENTSUB_MAX_AGE_SECONDS` | `600` | Reject EventSub messages whose timestamp is older or further in the future |
| `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` | unset | Server-side persistence for telemetry, signals and `match_integrity_states`; without them the worker runs in memory only |

Twitch EventSub setup: create a webhook subscription for `stream.offline`
(optionally `stream.online`) with the callback URL
`https://<your-referee-host>/vision/eventsub` and the same secret as
`TWITCH_EVENTSUB_SECRET`. Twitch sends a verification challenge, which the
webhook echoes as plain text. A stream that stays offline longer than
`VISION_OFFLINE_THRESHOLD_SECONDS` during an active match writes an
`anti_cheat_signals` row (`signal_type = 'stream_interrupted'`, source
`twitch_helix`) and upserts `match_integrity_states.review_state =
'INTERRUPTED_REVIEW'` keyed by `scope_key` (`h2h:<match>:<slot>` or
`tour:<tournament>:<match>:<slot>`).

### Vision worker tests

```bash
python3 scripts/gen-vision-templates-sql.py   # regenerate templates SQL after catalog edits
node scripts/verify-ai-referee-migration.mjs  # PGlite: schema, RLS, constraints, template seed
cd ai-referee
python -m pytest --noconftest tests/test_vision_engine.py tests/test_vision_guardrails.py tests/test_vision_worker.py -q
```

The tests use a fake OCR engine, fake repository and synthetic frames. Real
Streamlink capture, PaddleOCR, YOLOv8 weights and live Twitch EventSub delivery
must be checked on a server with network access and installed extras
(`pip install paddleocr paddlepaddle` and optionally `pip install ultralytics`).

## Notes & Limitations

- Twitch capture uses Streamlink on public livestreams; channels must be live
  and publicly viewable. `twitch_auth.py` returns deterministic mocks until you
  add official `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET`; no caller changes
  are needed when you plug them in (Helix mode is best-effort for
  `check_vod_enabled` via `/videos` because Twitch has no direct setting flag).
- PaddleOCR is an optional adapter (`OCR_BACKEND=paddleocr`); EasyOCR is the
  default and the tested local backend.
- OCR speed depends on CPU/GPU and how many regions a game template uses. The
  service samples frames at 3 s / 1 s rather than processing every frame, and
  shares one OCR engine across workers (serialized calls).
- Match records, webhook state, and the live snapshot are in memory; proof
  files and `disputed.lock` persist on disk. Worker objects and in-memory
  frames are released when a match finishes, and completed non-disputed
  records are pruned after 24 hours (disputed records are kept). Run one
  process per proofs directory, or place a shared reverse proxy in front if
  you scale horizontally.
- Proof screenshot paths in API/webhook responses are absolute local paths on
  the referee server; copy or serve them from your backend if the website runs
  elsewhere.
- `games_config.json` templates are not universal: calibrate with real
  screenshots from each game/platform before going live.
- `/clip-review*` has no server-side login. Anyone who can reach the referee
  origin can call it and spend the configured Gemini quota. Keep port 8000
  private or put your own auth/reverse proxy in front in production.
- Clip review accuracy depends on what the video shows. The prompt asks the
  model to report only visible evidence and to write "Not shown" when a stat is
  not on screen, and every review includes `evidence`, `confidence` and
  `caveats`; check those before trusting a number.

## Part 3: Live Watch, Blind Submission, Tie-Breakers & Settlement

Part 3 connects the worker to `match_settlements`, `blind_submissions`,
`watch_match_states`, the Evidence Locker (`ai_evidence_artifacts`) and the
public `/watch` page.

### Settlement lifecycle

- `POST /vision/sessions` opens/reuses a `match_settlements` row for an AI
  match (`H2H` or `TOURNAMENT`). Live primary/secondary stats are pushed to
  `watch_match_states` via `vision_sync_watch_live` (status `LIVE`, latency
  from the frame timestamp).
- When the final result is detected the worker calls `vision_finalize_player`
  once per round. With both players finalized the settlement moves to
  `BLIND_SUBMISSION` and masks scores on `/watch` (`masked = true`) until both
  players submit or the 10-minute `blind_deadline` expires.
- Sports ties (no dispute) move to `OVERTIME_REPLAY`; the bracket/escrow stay
  locked and `rearm_for_replay` resets the worker so it tracks the replay and
  opens a fresh 10-minute blind window at the end.
- Battle/Royale ties route to `TIEBREAKER_DAMAGE`: both players submit Total
  Match Damage (`submit_blind_damage`), cross-checked against the AI reading.
- `POST /vision/settlements/expire` applies Rule 3 timeout auto-settlement.
- `POST /vision/settlements/rearm` re-arms `OVERTIME_REPLAY` settlements
  (watcher sessions + best-effort Twitch start markers for the replay).
- `POST /vision/evidence/purge` deletes Storage objects and marks undisputed
  evidence rows purged after `VISION_EVIDENCE_PURGE_DAYS`.
- A background tick in `main.py` calls expire, re-arm and purge every 30 s, so
  Rule 3 timeouts, replay re-arms and the 7-day purge happen automatically.
  The three POST endpoints remain for manual/scheduled runs.
- A disconnect (`stream_interrupted` anti-cheat signal or an
  `INTERRUPTED_REVIEW` integrity state) escalates the active settlement to
  `DISPUTED` immediately by database trigger, locking escrow and pausing the
  bracket without waiting for players to submit.

### Evidence Locker

At the end-of-match screen `evidence_locker.py` saves:

1. a cropped high-res PNG of the gamertag + scoreboard,
2. the final `VISION_EVIDENCE_CLIP_SECONDS` (default 10 s) of the 60 FPS ring
   buffer encoded to MP4 and uploaded to Supabase Storage,
3. a backup Twitch Clip (`POST /helix/clips`) with the VOD timestamp link.

Uncontested clips/PNGs auto-purge after 7 days. Evidence for disputed
settlements is retained for staff review.

### Environment (Part 3)

| Variable | Default | Purpose |
|---|---|---|
| `VISION_EVIDENCE_BUCKET` | `vision-evidence` | Supabase Storage bucket for PNG/MP4 evidence |
| `VISION_EVIDENCE_PURGE_DAYS` | `7` | Retention window for undisputed evidence |
| `VISION_EVIDENCE_CLIP_SECONDS` | `10` | Length of the exported ring-buffer MP4 clip |
| `TWITCH_CLIENT_ID` / `TWITCH_CLIENT_SECRET` | unset | App token for backup `POST /helix/clips` |
| `TWITCH_USER_ACCESS_TOKEN(S)` | unset | Broadcaster token(s) used for clip creation |

### Supabase migrations (Part 3)

- `20261225000004_live_watch_settlement_schema.sql` — settlement, blind
  submission, event, watch projection and evidence purge tables/helpers.
- `20261225000005_blind_settlement_rpcs.sql` — 3-way evaluation rules, RPCs
  (`get_my_blind_settlement`, `submit_blind_score`, `submit_blind_damage`,
  `dispute_blind_settlement`, staff resolve), RLS and Realtime publication.

### Frontend (Part 3)

- `/watch` merges the `watch_match_states` Realtime projection (plus 4 s poll
  fallback) into H2H and bracket tournament cards. `WatchLiveBoard` renders
  gamertags, live/offline state, primary/secondary stats, OCR confidence,
  sync latency, status chips and the 10-minute countdown; masked states show
  `Pending Verification`.
- The H2H match room (`/live-match/:id`) loads `get_my_blind_settlement` for
  participants and opens `BlindSubmissionModal` for blind score entry, Total
  Match Damage tie-breakers, overtime replay notices, disputes and the final
  settlement. Matches without an AI settlement keep the legacy VIP score
  flow unchanged.
- The tournament bracket tab also probes `get_my_blind_settlement` for the
  signed-in player's bracket matches and shows the same blind submission
  banner/modal when an AI settlement exists.
- Internal Part 3 SECURITY DEFINER helpers have no EXECUTE grant for `anon` or
  `authenticated` (service role only); player RPCs are granted to
  `authenticated` only.

## Part 4: Staff Console Upgrades (Sandbox, Disputes & No-Code Game Mapper)

### AI Stream Sandbox (`/vision`)

- `POST /vision/sessions` accepts `sandbox: true` (optional `sandbox_id`,
  `vod_url`, `auto_capture`) instead of a match scope. Sandbox sessions are
  ephemeral: scope key `sandbox:<id>:<slot>`, no wallet, escrow, settlement,
  telemetry or evidence writes (`settlement_id` is `null`).
- `auto_capture` with a Twitch live login or a recorded VOD URL
  (`https://www.twitch.tv/videos/<id>`) uses Streamlink + OpenCV. VOD sessions
  replay once on a synthetic 30 FPS timeline and mark `capture_complete` at EOF.
- `GET /vision/sessions/{id}/frame` returns the latest JPEG frame as a data
  URL with normalized OCR boxes (`x_pct`, `y_pct`, `w_pct`, `h_pct`,
  `confidence`, `gamertag_match`), `frame_size`, live stats, integrity and
  capture state. The sandbox inspector polls detection with this endpoint.
- The owner/no-code Game Mapper uses the same frame for **Grab Frame from Live
  Sandbox** and compiles saved `game_ocr_templates` rows through the existing
  `vision_templates.py` loader, so new games are scored without worker code
  changes.

### Disputes, Evidence Locker & Anti-Cheat

- Staff Console → Disputes renders the live AI console: 3-way blind-submission
  vs AI OCR comparison (plus damage tie-breaker), **1-Click Apply AI Verdict**
  (`staff_apply_ai_verdict`), manual award (`staff_resolve_blind_settlement`),
  false-report strike (`staff_issue_false_report_strike`) and signal review
  (`staff_review_anti_cheat_signal`). Every action writes `staff_audit_logs`.
- `ai_evidence_artifacts` rows are signed server-side (1 h URLs) and shown as
  the cropped scoreboard PNG (gamertag row highlighted) and 10 s 60 FPS
  ring-buffer MP4, even after a Twitch VOD is deleted (404).
- The live anti-cheat queue merges `anti_cheat_signals` (`stream.offline`,
  `vod_disabled`/404, `hud_mismatch`), `POST /helix/clips` artifacts and
  `player_dispute_strikes` with the existing local duplicate-device and
  new-account warnings.

### Migrations & frontend (Part 4)

- `20261225000006_staff_console_part4.sql` — staff verdict, signal review,
  false-report strike and `owner_save_ocr_template` RPCs, grants and guarded
  `vision-evidence` staff read policy.
- Vite proxies `/vision`, `/wager` and `/clip-review` to the worker on port
  8000. New routes: `?tab=ai-game-mapper` (Owner only) and the extended
  `?tab=sandbox` / `?tab=disputes` tabs.
- Verify the full pipeline with `node scripts/verify-ai-referee-migration.mjs`
  (SQL checks) and the worker tests listed in `tests/test_vision_part4.py`.

## Part 5: Final operational polish add-on

- Migration `20261225000007_final_polish.sql` adds staff case locking
  (`claimed_by`, `claimed_at`, `claim_expires_at`), `staff_notifications`,
  `player_match_alerts`, service-role `twitch_oauth_tokens`,
  `match_start_watches`, the isolated bracket hold
  (`holdStatus: WAITING_FOR_DISPUTE`), no-show / host-stall timer RPCs and
  player alert triggers.
- **Test My Stream**: player lobby hero card calls `POST /gatekeeper/self-test`
  through the new Vite `/gatekeeper` proxy and renders the green/red checklist.
- **Smart 10-minute start timer**: `POST /vision/start-watches/presence`
  (`IN_LOBBY`, `LIVE_MATCH`, `ACTIVE`, `LIVE_WRONG_GAME`, `IDLE`, `OFFLINE`)
  and `POST /vision/start-watches/evaluate` drive `vision_report_match_presence`
  / `vision_evaluate_start_watches`. Separate-lobby Kill Races: first
  `LIVE_MATCH` against an idle/offline opponent past 10 minutes awards a No-Show
  Forfeit (H2H settle or bracket advance). Same-lobby formats: one `IN_LOBBY`
  player against an opponent who fails to go live in the correct game and join
  within 10 minutes awards a No-Show Forfeit; both players in the lobby for more
  than 5 minutes without starting flags `HOST_STALL_REVIEW` in the Active Queue.
  Sessions start the watch as `IDLE` (a watcher session alone does not prove
  the player is in the lobby or match), same-lobby `lobby`/`warmup` frames move
  it to `IN_LOBBY`, the first gameplay/`plane_infil` frame moves it to `ACTIVE`,
  and EventSub offline/online events report `OFFLINE`/`IDLE`. The 30-second
  background tick and `StartPresenceTracker` in `vision_guardrails.py` mirror
  the same rules. `HOST_STALL_REVIEW` cases can be ruled with
  `staff_resolve_host_stall_case(case_id, winner_slot, reason)`; reused open
  cases still emit new HOST_STALL_REVIEW / DISPUTED notifications.
- **Isolated bracket hold**: only the disputed feeder slot gets
  `status: 'disputed'` + `holdStatus: 'WAITING_FOR_DISPUTE'` + `heldAt`; other
  bracket matches continue uninterrupted. Completing the slot clears the hold
  marker and resolving a case clears its review lock immediately.
- **Staff Notification Center**: header bell with live unread badge, live
  unclaimed case counter on the Disputes tab, slide-in toasts with optional
  chime and one-click jump/claim to `/admin?tab=disputes&case=<id>`.
- **Case locking**: opening a case claims it for 10 minutes with a 60-second
  heartbeat, shows `In Review by [Staff Username]` with a live countdown to
  other staff and disables their resolution buttons. Locks auto-release after
  10 minutes without a heartbeat; Manager/Owner **Take Over Case** calls
  `staff_takeover_dispute_case` and writes `DISPUTE_CASE_TAKEOVER` to the Audit Log.
- **Player Match Alerts**: opt-in toggle in the player header (in-app slide-in
  cards + optional chime + browser notification permission). Milestones come
  from `player_match_alerts` via Supabase Realtime (RLS own-row only): Opponent
  Found / Match Ready, Match Started (`LIVE`), Match Ended (`BLIND_SUBMISSION`)
  with a live 10:00 countdown and "Opponent Submitted — Waiting on You",
  Tie-Breaker Triggered, and Match Settled / Escalated to Staff Dispute. The
  alert payload never includes submitted numbers. Older countdown cards are
  replaced when a tie-breaker or final outcome arrives, and the "Opponent
  Submitted — Waiting on You" card clears when that player submits.
- Verify with `node scripts/verify-ai-referee-migration.mjs` (448 checks) and
  `pytest --noconftest tests/test_final_polish.py -q`.
