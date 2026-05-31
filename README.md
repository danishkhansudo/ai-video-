# 🎬 Video Gen API

A **CapCut-style video generation engine** built on Next.js (Pages Router).  
Turn one or many images into a fully-produced MP4 — with animated text overlays, scene effects, background music, and automatic Cloudinary delivery — in a single API call.

---

## Table of Contents

- [What's New](#whats-new)
- [Architecture](#architecture)
- [Pipeline Modes](#pipeline-modes)
- [Prerequisites](#prerequisites)
- [FFmpeg Installation](#ffmpeg-installation)
- [Project Setup](#project-setup)
- [Environment Variables](#environment-variables)
- [Running the Project](#running-the-project)
- [API Reference](#api-reference)
- [Template System](#template-system)
- [Video Effects](#video-effects)
- [Testing with curl](#testing-with-curl)
- [Firestore Document Structure](#firestore-document-structure)
- [Function Reference](#function-reference)
- [Deployment Notes](#deployment-notes)
- [Troubleshooting](#troubleshooting)

---

## What's New

| Version | Feature |
|---------|---------|
| v1 | Single image → 10s video, mood captions, random effects, Cloudinary + Firestore |
| v2 | Template system — deterministic effects, animated bounce text, dynamic duration |
| v3 | **Multi-image scenes, concat merge, background music, fade transitions, per-scene fallback** |

---

## Architecture

### Multi-Scene Pipeline (v3)

```
POST /api/generate  { images[], mood, template, musicUrl? }
        │
        ▼
 Validate Request
        │
        ▼
 Mark job → "processing" (Firestore)
        │
        ▼
 downloadAllImages()          ← parallel, resilient (skips failed URLs)
        │
        ▼
 generateCaption(mood)        ← unchanged
        │
        ▼
 buildScenes()                ← splits duration, round-robins effects + texts
        │
        ├─ buildSceneClip()   ← FFmpeg: effect + animated text + fade in/out
        ├─ buildSceneClip()      (runs sequentially to avoid CPU thrash)
        └─ buildSceneClip()      (failed scenes skipped, not fatal)
        │
        ▼
 mergeClips()                 ← FFmpeg concat demuxer, stream-copy (no re-encode)
        │
        ▼
 addMusic()?                  ← optional: atrim + volume=0.25 + amix
        │
        ▼
 uploadToCloudinary()         ← resource_type: video
        │
        ▼
 updateJob() → Firestore      ← status: done
        │
        ▼
 Return JSON { videoUrl, caption, hashtags, sceneCount, mode }
        │
  (finally — always runs)
        ▼
 Delete ALL temp files from /tmp  ← unified allTempFiles[] registry
```

### Legacy Pipeline (v1 / backward-compatible)

```
POST /api/generate  { imageUrl, mood, template? }
        │
        ▼
 downloadImage() → buildVideo() → uploadToCloudinary() → Firestore
```

> The API auto-detects which pipeline to use. Any request with `images[]` (length > 1) or a `template` object triggers the multi-scene path. A request with only `imageUrl` uses the legacy path unchanged.

---

## Pipeline Modes

| Mode | Trigger | Behaviour |
|------|---------|-----------|
| **Legacy** | `imageUrl` only, no `template` | Single image, random effect, 10 s, mood caption |
| **Template (single)** | `imageUrl` + `template` | Single image, deterministic effect, dynamic duration, animated text |
| **Multi-scene** | `images[]` array OR `images[]` + `template` | N scenes, per-scene effect + text, merged, optional music |

---

## Prerequisites

| Tool | Minimum Version |
|------|----------------|
| Node.js | 18.x |
| npm | 9.x |
| FFmpeg | 4.x |

---

## FFmpeg Installation

FFmpeg **must** be installed on the machine running this API.

### macOS (Homebrew)

```bash
brew install ffmpeg
```

### Ubuntu / Debian

```bash
sudo apt update
sudo apt install -y ffmpeg
```

### Windows

1. Download a build from <https://ffmpeg.org/download.html>
2. Extract and add the `bin/` folder to your system `PATH`

### Verify

```bash
ffmpeg -version
```

---

## Project Setup

```bash
# 1. Clone / unzip the project
cd video-gen-api

# 2. Install dependencies
npm install

# 3. Copy the example env file
cp .env.local.example .env.local

# 4. Fill in your credentials (see next section)
nano .env.local
```

---

## Environment Variables

Create `.env.local` in the project root — **never commit this file**.

```env
# ── Cloudinary ────────────────────────────────────────────────────────────────
# https://console.cloudinary.com → Settings → API Keys
CLOUD_NAME=your_cloudinary_cloud_name
API_KEY=your_cloudinary_api_key
API_SECRET=your_cloudinary_api_secret

# ── Firebase ──────────────────────────────────────────────────────────────────
# Firebase Console → Project Settings → Service Accounts → Generate New Private Key
FIREBASE_PROJECT_ID=your_firebase_project_id
FIREBASE_CLIENT_EMAIL=firebase-adminsdk-xxxxx@your-project.iam.gserviceaccount.com
FIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\nMIIEvQ...\n-----END PRIVATE KEY-----\n"
```

> **Tip:** `FIREBASE_PRIVATE_KEY` must be wrapped in double quotes and use literal `\n` (two characters) — not real newlines.

---

## Running the Project

```bash
# Development (hot reload)
npm run dev
# → http://localhost:3000

# Production build
npm run build
npm start
```

---

## API Reference

### `POST /api/generate`

```http
POST /api/generate
Content-Type: application/json
```

#### Request Fields

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `jobId` | `string` | ✅ | Unique identifier for this job |
| `mood` | `string` | ✅ | `happy` \| `serious` \| `energetic` \| `calm` \| anything else |
| `imageUrl` | `string` | ✅ *(legacy)* | Single image URL — used when `images` is absent |
| `images` | `string[]` | ✅ *(multi-scene)* | Array of image URLs; one scene per image |
| `category` | `string` | — | Optional tag stored in Firestore |
| `template` | `object` | — | See [Template System](#template-system) |
| `musicUrl` | `string` | — | Publicly accessible audio file URL (mp3 / aac) |

> Provide either `imageUrl` **or** `images[]` — not both. If both are present, `images[]` takes priority.

#### Success Response `200`

```json
{
  "success":    true,
  "jobId":      "job_001",
  "videoUrl":   "https://res.cloudinary.com/your-cloud/video/upload/v.../video-gen/job_job_001.mp4",
  "caption":    "No limits. Only results",
  "hashtags":   ["#energy", "#nolimits", "#beast", "#results", "#power"],
  "sceneCount": 3,
  "mode":       "multi-scene"
}
```

#### Error Response `400`

```json
{
  "error": "Missing required fields: images (or imageUrl)"
}
```

#### Error Response `500`

```json
{
  "success": false,
  "error":   "Every scene failed to encode — cannot produce output video"
}
```

---

## Template System

Pass a `template` object to override random effect selection and control duration and text overlays.

```json
{
  "template": {
    "effects":  ["zoom", "shake", "grayscale"],
    "texts":    ["Scene One", "Scene Two", "Scene Three"],
    "duration": 30
  }
}
```

| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `effects` | `string[]` | `["zoom"]` | Effect(s) to apply — round-robined across scenes |
| `texts` | `string[]` | mood caption | Text overlays — round-robined across scenes |
| `duration` | `number` | `10` (legacy) / `20` (multi-scene) | Total video duration in seconds (clamped 1–300) |

### Effect Distribution Across Scenes

Effects and texts are **round-robined** — they don't need to match the number of scenes:

```
images:  [ img0    img1     img2    img3  ]
effects: [ zoom    shake    zoom    shake ]  ← wraps around
texts:   [ text0   text1    text0   text1 ]  ← wraps around
```

### Animated Text

Text overlays use a **sine-wave bounce** animation (CapCut-style):

```
y = height × baseLine + 12 × sin(2π × 1.2Hz × t + phaseOffset)
```

Multiple text lines stack vertically and bounce **out of phase** so they never move in lockstep.

---

## Video Effects

### Template Effects (deterministic)

| Effect | FFmpeg Implementation | Description |
|--------|-----------------------|-------------|
| `zoom` | `zoompan` | Slow Ken Burns push-in, 1× → 1.5× over clip duration |
| `shake` | `crop` with `sin/cos` on x/y | Camera shake ±8px horizontal, ±5px vertical |
| `grayscale` | `hue=s=0` + contrast boost | Desaturates + punches contrast to 1.3× |

### Legacy Effects (random, single-image path)

| # | Effect |
|---|--------|
| 1 | Scale to 1280×720 + brightness boost |
| 2 | Slow Ken Burns zoom-pan |
| 3 | Grayscale + contrast punch |
| 4 | Warm hue tint (hue shift +15°) |

### Transitions (multi-scene path)

Every scene clip has a **0.4 s fade-in** and **0.4 s fade-out** baked in before the merge step:

```
fade=t=in:st=0:d=0.4, fade=t=out:st={clipEnd - 0.4}:d=0.4
```

Clips are then stream-copied during merge — zero re-encode overhead.

---

## Testing with curl

### Legacy — single image, random effect

```bash
curl -X POST http://localhost:3000/api/generate \
  -H "Content-Type: application/json" \
  -d '{
    "jobId":    "job_legacy",
    "imageUrl": "https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=1280",
    "category": "fitness",
    "mood":     "happy"
  }'
```

### Template — single image, deterministic, 20 s

```bash
curl -X POST http://localhost:3000/api/generate \
  -H "Content-Type: application/json" \
  -d '{
    "jobId":    "job_template",
    "imageUrl": "https://images.unsplash.com/photo-1506794778202-cad84cf45f1d?w=1280",
    "mood":     "serious",
    "template": {
      "effects":  ["grayscale"],
      "texts":    ["Silent moves. Loud success"],
      "duration": 20
    }
  }'
```

### Multi-scene — 3 images, mixed effects, background music

```bash
curl -X POST http://localhost:3000/api/generate \
  -H "Content-Type: application/json" \
  -d '{
    "jobId": "job_multiscene",
    "images": [
      "https://images.unsplash.com/photo-1571019613454-1cb2f99b2d8b?w=1280",
      "https://images.unsplash.com/photo-1534438327276-14e5300c3a48?w=1280",
      "https://images.unsplash.com/photo-1517836357463-d25dfeac3438?w=1280"
    ],
    "mood":     "energetic",
    "musicUrl": "https://example.com/background-track.mp3",
    "template": {
      "effects":  ["zoom", "shake", "grayscale"],
      "texts":    ["No limits", "Only results", "Stay focused"],
      "duration": 30
    }
  }'
```

**What happens:** 3 images × 10 s each → zoom / shake / grayscale per scene → fade transitions → stream-copy merge → music mixed at −12 dB → upload to Cloudinary → Firestore updated.

---

## Firestore Document Structure

Collection: `jobs` · Document ID: `{jobId}`

```json
{
  "status":     "done",
  "videoUrl":   "https://res.cloudinary.com/...",
  "caption":    "No limits. Only results",
  "hashtags":   ["#energy", "#nolimits", "#beast"],
  "imageCount": 3,
  "startedAt":  "2024-06-01T10:00:00.000Z",
  "updatedAt":  "2024-06-01T10:00:55.000Z"
}
```

**Status lifecycle:** `processing` → `done` | `failed`

On failure the document also records:

```json
{
  "status":   "failed",
  "error":    "Scene 1 encoding failed: ...",
  "failedAt": "2024-06-01T10:00:30.000Z"
}
```

---

## Function Reference

| Function | Since | Description |
|----------|-------|-------------|
| `generateCaption(mood)` | v1 | Maps mood string → `{ caption, hashtags }` |
| `escapeFFmpegText(text)` | v1 | Sanitises text for FFmpeg `drawtext`; strips emoji |
| `buildVideoFilter(caption)` | v1 | Random effect + static caption overlay (legacy path) |
| `buildEffectSegment(effect)` | v2 | Maps `zoom` / `shake` / `grayscale` → FFmpeg filter fragment |
| `buildTemplateFilter(template)` | v2 | Assembles full `-vf` string; adds animated bounce text |
| `downloadImage(url, dest)` | v1 | Streams any URL to a local file path |
| `buildVideo(img, out, caption, template?)` | v1/v2 | Encodes single-image MP4; routes to template or random filter |
| `downloadAllImages(urls, jobId, ts)` | v3 | Parallel download via `Promise.allSettled`; skips failed URLs |
| `buildScenes(images, template, caption)` | v3 | Returns `Scene[]` with round-robined effects, texts, durations |
| `buildSceneClip(scene, out)` | v3 | Encodes one scene clip with fade in/out; uses `-preset fast -crf 23` |
| `mergeClips(clips, out, concatFile)` | v3 | Concat demuxer merge — stream-copy, no re-encode |
| `addMusic(video, music, out, duration)` | v3 | `apad` + `atrim` + `volume=0.25` + `amix` background music |
| `uploadToCloudinary(file, publicId)` | v1 | Uploads MP4 to Cloudinary `video-gen/` folder |
| `updateJob(jobId, payload)` | v1 | Writes result fields to Firestore `jobs/{jobId}` |

---

## Deployment Notes

### Vercel

Serverless functions **do not include FFmpeg** by default.

- Use [vercel-ffmpeg](https://github.com/nicholasgasior/vercel-ffmpeg) for light single-image usage
- Multi-scene encoding and music mixing require a persistent server

### Railway / Render / EC2

```dockerfile
# Dockerfile snippet
RUN apt-get update && apt-get install -y ffmpeg
```

**Recommended minimums for multi-scene jobs:**

| Resource | Recommendation |
|----------|----------------|
| CPU | 2+ vCPUs |
| RAM | 1 GB+ |
| Disk (`/tmp`) | 500 MB+ free |
| Request timeout | 120 s+ |

### Custom FFmpeg binary path (optional)

If FFmpeg is installed outside `$PATH`, set it explicitly:

```js
import ffmpeg from 'fluent-ffmpeg';
ffmpeg.setFfmpegPath('/usr/local/bin/ffmpeg');
```

---

## Troubleshooting

| Problem | Fix |
|---------|-----|
| `FFmpeg not found` | Install FFmpeg and ensure it's in `PATH`; or call `ffmpeg.setFfmpegPath(...)` |
| `Firebase: invalid private key` | Wrap `FIREBASE_PRIVATE_KEY` in double quotes; use `\n` not real newlines |
| `Cloudinary 401` | Verify `CLOUD_NAME`, `API_KEY`, `API_SECRET` |
| `ENOMEM` / out of memory | Reduce clip count / resolution or increase server RAM |
| Caption not visible | Emoji are stripped automatically (FFmpeg's built-in font doesn't support them) |
| Merge fails | All clips must share resolution, frame-rate, and codec — guaranteed when using `buildSceneClip` |
| Music not mixing | Ensure `musicUrl` returns a valid mp3/aac stream and is publicly accessible |
| Fewer scenes than images | One or more downloads failed — check image URLs return HTTP 200 with image content |
| `Every scene failed` error | All image downloads failed — verify URLs are publicly accessible |
| Slow encoding | `-preset fast` is already set in `buildSceneClip`; further gains require more CPU cores |

---

## License

MIT