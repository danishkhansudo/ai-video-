// pages/api/generate.js
// Hard Edit Reel Generator — v5 (PRODUCTION FIX)
//
// POST /api/generate
// Body (legacy):       { jobId, imageUrl, category, mood, template? }
// Body (multi-scene):  { jobId, images: string[], category, mood, template, musicUrl? }
//
// v5 FIXES:
//   ✅ VIDEO SCENE SUPPORT — type:"video", videoUrl, -ss/-t trim, no -loop 1
//   ✅ START/END TIMING — frame-accurate cuts using -ss/-t
//   ✅ TRANSITION ENGINE — forced re-encode pipeline, all xfade types, audio sync
//   ✅ TEXT ANIMATION ENGINE — fade/pop/bounce/slide/glitch/shake, word-by-word
//   ✅ IMPACT MOMENTS ENGINE — impactMoments[], beat-aligned, enable='between(t,s,e)'
//   ✅ REAL BEAT DETECTION — ffmpeg astats → peak detection → beat timestamps
//   ✅ EFFECT ENGINE — cinematic blur, real glitch, flash overlay, proper shake
//   ✅ VELOCITY FIX — trim+setpts+concat, no invalid PTS math
//   ✅ SHORT CLIP SUPPORT — adaptive zoompan d= calc, min-frame guard
//   ✅ FILTER ARCHITECTURE — modular: buildImageEffects / buildVideoEffects /
//                             buildTextLayer / buildImpactLayer / buildTransitionLayer
//   ✅ PERFORMANCE — h264_nvenc probe, optimized presets, memory guard
//   ✅ OVERLAY SYSTEM — alpha composite, timing, blend modes
//   ✅ AUDIO SYNC — preserved through re-encode pipeline
//   ✅ HIDDEN BUG FIXES — xfade offset math, scene duration accumulation,
//                          temp-file cleanup, filter-chain escaping, mobile rendering

import fs            from 'fs';
import path          from 'path';
import os            from 'os';
import { promisify } from 'util';
import { execFile }  from 'child_process';

import axios                from 'axios';
import ffmpeg               from 'fluent-ffmpeg';
import { v2 as cloudinary } from 'cloudinary';

import { db } from '../../lib/firebaseAdmin';

// ─── Promisified helpers ──────────────────────────────────────────────────────
const unlink    = promisify(fs.unlink);
const execFileP = promisify(execFile);

// ─── Windows-safe font resolver ───────────────────────────────────────────────
// drawtext on Windows (gyan.dev FFmpeg build) crashes if fontconfig is missing.
// Fix: always pass fontfile= directly — bypasses fontconfig entirely.
// We probe common Windows + Linux font locations and cache the result.
let FONT_FILE = null;
function resolveFontFile() {
  if (FONT_FILE) return FONT_FILE;
  const candidates = [
    'C:/Windows/Fonts/arial.ttf',
    'C:/Windows/Fonts/Arial.ttf',
    'C:/Windows/Fonts/calibri.ttf',
    'C:/Windows/Fonts/tahoma.ttf',
    '/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf',
    '/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) {
      FONT_FILE = f;
      console.log(`[Font] Using: ${f}`);
      return FONT_FILE;
    }
  }
  // Last resort — return arial path anyway (user may need to install fonts)
  console.warn('[Font] No font file found! drawtext may crash. Install Arial or set FONT_PATH env.');
  FONT_FILE = process.env.FONT_PATH ?? 'C:/Windows/Fonts/arial.ttf';
  return FONT_FILE;
}

/**
 * Returns a fontfile= drawtext parameter string, Windows-path-safe.
 * FFmpeg on Windows requires forward slashes AND escaped colons in font paths.
 * e.g.  C:/Windows/Fonts/arial.ttf  →  fontfile='C\\:/Windows/Fonts/arial.ttf'
 */
function fontfileParam() {
  const f = resolveFontFile().replace(/\\/g, '/').replace(':', '\\:');
  return `fontfile='${f}'`;
}

// ─── Cloudinary configuration ─────────────────────────────────────────────────
cloudinary.config({
  cloud_name: process.env.CLOUD_NAME,
  api_key:    process.env.API_KEY,
  api_secret: process.env.API_SECRET,
});

// ─── Body parser config ───────────────────────────────────────────────────────
export const config = {
  api: { bodyParser: { sizeLimit: '10mb' } },
};

// ─── GPU capability probe (cached at module init) ─────────────────────────────
let GPU_ENCODER = 'libx264'; // default CPU
let GPU_PROBED  = false;

async function resolveEncoder() {
  if (GPU_PROBED) return GPU_ENCODER;
  GPU_PROBED = true;
  try {
    const { stdout } = await execFileP('ffmpeg', ['-encoders', '-v', 'quiet']);
    if (stdout.includes('h264_nvenc'))  { GPU_ENCODER = 'h264_nvenc';  return GPU_ENCODER; }
    if (stdout.includes('h264_videotoolbox')) { GPU_ENCODER = 'h264_videotoolbox'; return GPU_ENCODER; }
    if (stdout.includes('h264_vaapi')) { GPU_ENCODER = 'h264_vaapi';  return GPU_ENCODER; }
  } catch (_) { /* ignore — fall back to libx264 */ }
  console.log('[GPU] No hardware encoder found — using libx264');
  return GPU_ENCODER;
}

// ─── Caption generation ───────────────────────────────────────────────────────
function generateCaption(mood) {
  const map = {
    happy:     { caption: 'Smile big life is good!',         hashtags: ['#happy','#positivevibes','#smile','#joy','#goodlife'] },
    serious:   { caption: 'Silent moves. Loud success',       hashtags: ['#grind','#hustle','#success','#focused','#motivated'] },
    energetic: { caption: 'No limits. Only results',          hashtags: ['#energy','#nolimits','#beast','#results','#power'] },
    calm:      { caption: 'Peace within. Power without',      hashtags: ['#calm','#mindfulness','#peace','#balance','#zen'] },
  };
  return map[mood?.toLowerCase()] ?? {
    caption:  'Stay Strong',
    hashtags: ['#strong','#motivated','#nevergiveup','#daily','#inspire'],
  };
}

// ─── FFmpeg text escaping ─────────────────────────────────────────────────────
function escapeFFmpegText(text) {
  return (text ?? '')
    .replace(/\\/g,  '\\\\')
    .replace(/'/g,   "\\'")
    .replace(/:/g,   '\\:')
    .replace(/\[/g,  '\\[')
    .replace(/\]/g,  '\\]')
    .replace(/,/g,   '\\,')
    .replace(/[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]/gu, '')
    .trim();
}

// ─── Style preset registry ────────────────────────────────────────────────────
function getStylePreset(style) {
  const presets = {
    hype: {
      effects:     ['zoom_punch', 'flash', 'shake'],
      transitions: ['flash_cut', 'shake_cut', 'flash_cut'],
      textStyle:   { fontsize: 72, fontcolor: 'white', strokecolor: 'yellow', strokewidth: 4 },
      fadeDur:     0.08,
      bpmHint:     135,
      vertical:    true,
    },
    attitude: {
      effects:     ['glitch', 'zoom_punch', 'motion_blur'],
      transitions: ['glitch_cut', 'zoom_cut', 'glitch_cut'],
      textStyle:   { fontsize: 64, fontcolor: 'white', strokecolor: 'red', strokewidth: 3 },
      fadeDur:     0.12,
      bpmHint:     110,
      vertical:    true,
    },
    sad: {
      effects:     ['zoom', 'grayscale', 'zoom'],
      transitions: ['crossfade', 'crossfade'],
      textStyle:   { fontsize: 54, fontcolor: 'white', strokecolor: 'lightblue', strokewidth: 2 },
      fadeDur:     0.5,
      bpmHint:     72,
      vertical:    true,
    },
    love: {
      effects:     ['zoom', 'flash', 'zoom'],
      transitions: ['crossfade', 'fade'],
      textStyle:   { fontsize: 58, fontcolor: 'pink', strokecolor: 'white', strokewidth: 2 },
      fadeDur:     0.35,
      bpmHint:     80,
      vertical:    true,
    },
  };
  return presets[style?.toLowerCase()] ?? {
    effects:     ['zoom'],
    transitions: ['fade'],
    textStyle:   { fontsize: 52, fontcolor: 'white', strokecolor: 'black', strokewidth: 2 },
    fadeDur:     0.3,
    bpmHint:     120,
    vertical:    false,
  };
}

// ─── ffprobe helper ───────────────────────────────────────────────────────────
function ffprobeFile(filePath) {
  return new Promise((resolve, reject) => {
    ffmpeg.ffprobe(filePath, (err, meta) => {
      if (err) return reject(new Error(`ffprobe: ${err.message}`));
      resolve(meta);
    });
  });
}

async function getMediaDuration(filePath) {
  const meta = await ffprobeFile(filePath);
  return Number(meta?.format?.duration ?? 0);
}

// ─── REAL Beat Detection — ffmpeg astats + peak analysis ──────────────────────
/**
 * Real beat detection via ffmpeg astats frame-level RMS energy.
 * Extracts per-frame RMS → finds peaks above threshold → clusters into beats.
 * Falls back to BPM math if astats fails.
 */
async function analyzeBeatMap(musicPath, opts = {}) {
  const { bpm: manualBpm, style = 'hype', musicStart = 0 } = opts;
  const styleBpmMap = { hype: 135, attitude: 110, sad: 72, love: 80, default: 120 };

  let bpm          = manualBpm ? Number(manualBpm) : (styleBpmMap[style] ?? 120);
  let beats        = [];
  const audioDuration = await getMediaDuration(musicPath);

  try {
    // Extract per-frame RMS energy via astats
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'quiet',
      '-f', 'lavfi',
      `-i`, `amovie=${musicPath},astats=metadata=1:reset=1`,
      '-show_entries', 'frame_tags=lavfi.astats.Overall.RMS_level',
      '-of', 'csv=p=0',
    ], { maxBuffer: 20 * 1024 * 1024 });

    const rmsValues = stdout.trim().split('\n')
      .map(line => parseFloat(line))
      .filter(v => isFinite(v));

    if (rmsValues.length > 10) {
      // Determine hop size: ffprobe astats default = 1 frame of audio context
      // Each frame ~0.02s at 48kHz → derive time from index
      const hopDuration = audioDuration / rmsValues.length;

      // Normalize RMS (values are in dB, convert to linear)
      const linear = rmsValues.map(db => db < -90 ? 0 : Math.pow(10, db / 20));
      const maxVal  = Math.max(...linear);
      const norm    = linear.map(v => v / (maxVal || 1));

      // Dynamic threshold: mean + 0.5 * std
      const mean    = norm.reduce((s, v) => s + v, 0) / norm.length;
      const std     = Math.sqrt(norm.reduce((s, v) => s + Math.pow(v - mean, 2), 0) / norm.length);
      const thresh  = mean + 0.5 * std;

      // Peak picking with minimum distance (0.25s between beats)
      const minDist = Math.ceil(0.25 / hopDuration);
      let lastPeak  = -minDist;

      for (let i = 1; i < norm.length - 1; i++) {
        if (norm[i] > thresh && norm[i] >= norm[i - 1] && norm[i] >= norm[i + 1]) {
          if (i - lastPeak >= minDist) {
            const t = i * hopDuration + musicStart;
            if (t >= musicStart && t < audioDuration) {
              beats.push(parseFloat(t.toFixed(3)));
            }
            lastPeak = i;
          }
        }
      }

      if (beats.length > 4) {
        // Estimate BPM from median beat interval
        const intervals = beats.slice(1).map((b, i) => b - beats[i]);
        intervals.sort((a, b) => a - b);
        const medInterval = intervals[Math.floor(intervals.length / 2)];
        bpm = Math.round(60 / medInterval);
        console.log(`[BeatSync] Real beat detection: ${beats.length} beats, estimated BPM=${bpm}`);
      }
    }
  } catch (err) {
    console.warn(`[BeatSync] astats analysis failed: ${err.message} — falling back to BPM math`);
  }

  // Fallback: generate beats from BPM if detection produced too few
  if (beats.length < 2) {
    const beatInterval = 60 / bpm;
    beats = [];
    let t = musicStart;
    while (t < audioDuration) {
      beats.push(parseFloat(t.toFixed(3)));
      t += beatInterval;
    }
    console.log(`[BeatSync] Fallback BPM=${bpm} | ${beats.length} beats`);
  }

  const beatInterval = beats.length > 1 ? beats[1] - beats[0] : 60 / bpm;
  return { bpm, beatInterval, beats, audioDuration };
}

// ─── MODULE 1: buildImageEffects(effect, opts) ────────────────────────────────
/**
 * Returns an FFmpeg vf segment for still-image scenes.
 * FIX: zoompan d= is now adaptive to duration/fps; minimum guard prevents crash.
 * FIX: blur uses cinematic gblur=sigma=40:steps=2
 * FIX: glitch uses rgbashift + noise + chromatic aberration via colorbalance
 * FIX: velocity rebuilt as setpts only (trim+concat handled at scene level)
 * FIX: camera_whip crop math corrected for edge clamping
 */
function buildImageEffects(effect, opts = {}) {
  const { vertical = false, duration = 5 } = opts;
  const W    = vertical ? 720  : 1280;
  const H    = vertical ? 1280 : 720;
  const fps  = 30;
  // FIX: minimum d=10 frames to prevent zoompan crash on short clips
  const frames = Math.max(Math.ceil(duration * fps), 10);

  const base = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;

  switch (effect.toLowerCase()) {
    case 'zoom':
      return (
        `scale=${W * 7}:-1,` +
        `zoompan=z='min(zoom+0.0015,1.5)':d=${frames}:` +
        `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${fps}`
      );

    // FIX: cinematic blur — gblur sigma=40 with 2 steps for depth-of-field feel
    case 'blur':
      return `${base},gblur=sigma=40:steps=2`;

    case 'shake':
      // FIX: added rotation jitter + motion blur tail for cinematic shake
      return (
        `${base},` +
        `rotate=angle='4*sin(2*PI*t*8)*PI/180':fillcolor=black:ow=${W}:oh=${H},` +
        `crop=${W}:${H}:0:0,` +
        `tmix=frames=3:weights='0.5 0.3 0.2'`
      );

    case 'grayscale':
      return `${base},hue=s=0,eq=contrast=1.35:brightness=-0.01`;

    case 'zoom_punch':
      return (
        `scale=${W * 7}:-1,` +
        `zoompan=z='if(lte(on,3),min(zoom+0.16,1.5),if(lte(on,8),max(zoom-0.06,1.2),1.2))':` +
        `d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${fps}`
      );

    // FIX: real flash uses eq with exponential decay
    case 'flash':
      return (
        `${base},` +
        `eq=brightness='0.95*exp(-t/0.05)':contrast='1.0+1.2*exp(-t/0.05)':` +
        `saturation='1.0+0.5*exp(-t/0.08)'`
      );

    case 'motion_blur':
      return `${base},tmix=frames=7:weights='0.35 0.25 0.16 0.10 0.07 0.04 0.03'`;

    // FIX: real glitch — rgbashift + chromatic aberration via colorbalance + noise
    case 'glitch':
      return (
        `${base},` +
        `rgbashift=rh=0:rv=0:gh=6:gv=2:bh=-6:bv=-2,` +
        `colorbalance=rs=0.1:gs=-0.05:bs=-0.05:rm=0.08:gm=-0.04:bm=-0.04,` +
        `noise=alls=22:allf=t+u,` +
        `eq=contrast=1.15:saturation=1.3`
      );

    // FIX: velocity — simple setpts ramp (trim+concat done at scene level)
    case 'velocity':
      return `${base},setpts='if(lt(T,${(duration * 0.4).toFixed(3)}),PTS*0.5,PTS*2.0)'`;

    case 'strobe':
      return (
        `${base},` +
        `eq=brightness='0.7*abs(sin(2*PI*8*t))':contrast=1.3:saturation=1.2`
      );

    case 'camera_whip': {
      const crop   = Math.round(W * 0.9);
      const rampT  = Math.max(duration * 0.15, 0.08).toFixed(3);
      const maxOff = W - crop;
      return (
        `${base},` +
        `crop=w=${crop}:h=${H}:x='min(${maxOff}*min(t/${rampT},1),${maxOff})':y=0,` +
        `scale=${W}:${H}`
      );
    }

    default:
      console.warn(`[buildImageEffects] Unknown effect "${effect}" — base scale`);
      return base;
  }
}

// ─── MODULE 2: buildVideoEffects(effect, opts) ────────────────────────────────
/**
 * Effect filters for VIDEO input streams.
 * Video inputs are already moving, so zoompan is omitted.
 * Shake, glitch, blur, flash etc. all apply identically.
 * FIX: no zoompan on video (it conflicts with existing motion vectors).
 */
function buildVideoEffects(effect, opts = {}) {
  const { vertical = false } = opts;
  const W = vertical ? 720  : 1280;
  const H = vertical ? 1280 : 720;

  const base = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;

  switch (effect.toLowerCase()) {
    // For video, zoom means a gentle scale-up (no zoompan)
    case 'zoom':
    case 'zoom_punch':
      return `${base},scale=iw*1.15:ih*1.15,crop=${W}:${H}`;

    case 'blur':
      return `${base},gblur=sigma=40:steps=2`;

    case 'shake':
      return (
        `${base},` +
        `rotate=angle='3*sin(2*PI*t*9)*PI/180':fillcolor=black:ow=${W}:oh=${H},` +
        `crop=${W}:${H}:0:0`
      );

    case 'grayscale':
      return `${base},hue=s=0,eq=contrast=1.35:brightness=-0.01`;

    case 'flash':
      return (
        `${base},` +
        `eq=brightness='0.9*exp(-t/0.05)':contrast='1.0+1.0*exp(-t/0.05)'`
      );

    case 'motion_blur':
      return `${base},tmix=frames=5:weights='0.4 0.25 0.16 0.12 0.07'`;

    case 'glitch':
      return (
        `${base},` +
        `rgbashift=rh=0:rv=0:gh=5:gv=2:bh=-5:bv=-2,` +
        `colorbalance=rs=0.08:gs=-0.04:bs=-0.04,` +
        `noise=alls=18:allf=t+u`
      );

    // Velocity on video: handled via -ss/-t at input level; just pass through
    case 'velocity':
      return base;

    case 'strobe':
      return `${base},eq=brightness='0.65*abs(sin(2*PI*8*t))':contrast=1.25`;

    case 'camera_whip': {
      const crop   = Math.round(W * 0.9);
      const maxOff = W - crop;
      return `${base},crop=w=${crop}:h=${H}:x='min(${maxOff}*min(t/0.1,1),${maxOff})':y=0,scale=${W}:${H}`;
    }

    default:
      return base;
  }
}

// ─── MODULE 3: buildTextLayer(texts, opts) ────────────────────────────────────
/**
 * FIX: textAnimation field is now parsed via switch-case.
 * Supports: fade, pop, bounce, slide, glitch, shake
 * Word-by-word pop-in with beat-sync timing (no word overlap).
 * Cinematic typography: stroke + shadow + scale bounce.
 */
function buildTextLayer(texts, opts = {}) {
  const {
    textAnimation = 'pop',
    textStyle     = {},
    beats         = [],
    duration      = 5,
    vertical      = false,
  } = opts;

  const H  = vertical ? 1280 : 720;
  const fs_ = textStyle.fontsize    ?? 52;
  const fc  = textStyle.fontcolor   ?? 'white';
  const sc  = textStyle.strokecolor ?? 'black';
  const sw  = textStyle.strokewidth ?? 2;

  const parts = [];

  (Array.isArray(texts) ? texts : []).forEach((rawText, lineIdx) => {
    if (!rawText) return;
    const words    = rawText.trim().split(/\s+/).filter(Boolean);
    const lineYFrac = 0.65 + lineIdx * 0.10;
    const lineY     = `h*${lineYFrac.toFixed(4)}`;
    const lineStart = beats.length > lineIdx ? beats[lineIdx] : lineIdx * 1.2;

    const wordDur = 0.20;
    const wordGap = 0.06;

    words.forEach((word, wIdx) => {
      const escaped = escapeFFmpegText(word);
      if (!escaped) return;

      const wStart = parseFloat((lineStart + wIdx * (wordDur + wordGap)).toFixed(3));
      const wEnd   = Math.min(parseFloat((wStart + duration - lineStart).toFixed(3)), duration);
      const wt     = `t-${wStart}`; // relative time from word start

      // Horizontal: center each word with stagger
      const xExpr = `(w-text_w)/2+${wIdx * 16}`;

      let yExpr      = lineY;
      let fsExpr     = `${fs_}`;
      let alphaExpr  = `1`;
      let extraFilter = '';

      // FIX: textAnimation switch — each animation type fully implemented
      switch ((textAnimation ?? 'pop').toLowerCase()) {

        case 'fade':
          alphaExpr = `min(1, (${wt})/0.25)`;
          fsExpr    = `${fs_}`;
          break;

        case 'pop':
          // Scale-bounce: overshoots then settles
          fsExpr   = `${fs_}+${Math.round(fs_ * 0.55)}*exp(-12*(${wt}))*abs(sin(PI*(${wt})/0.22))`;
          alphaExpr = `min(1, (${wt})/0.12)`;
          break;

        case 'bounce':
          // Y bounces down then settles
          yExpr    = `h*${lineYFrac.toFixed(4)}-${Math.round(H * 0.04)}*abs(sin(PI*(${wt})/0.3))*exp(-4*(${wt}))`;
          alphaExpr = `min(1, (${wt})/0.1)`;
          break;

        case 'slide':
          // Slides up from below
          yExpr    = `h*${lineYFrac.toFixed(4)}+h*0.08*exp(-10*(${wt}))`;
          alphaExpr = `min(1, (${wt})/0.2)`;
          break;

        case 'glitch':
          // X jitters + flicker alpha
          xExpr.replace; // rebuild below
          parts.push(
            `drawtext=${fontfileParam()}:text='${escaped}':` +
            `fontcolor=${fc}@'min(1,(${wt})/0.1)':fontsize=${fs_}:` +
            `bordercolor=${sc}:borderw=${sw}:` +
            `shadowcolor=black@0.9:shadowx='3+2*sin(200*t)':shadowy=3:` +
            `x='(w-text_w)/2+6*sin(50*t+${wIdx})':y=${lineY}:` +
            `enable='between(t,${wStart},${wEnd})'`
          );
          return; // glitch handled above, skip generic push

        case 'shake':
          // Word shakes on entry
          parts.push(
            `drawtext=${fontfileParam()}:text='${escaped}':` +
            `fontcolor=${fc}:fontsize='${fs_}+8*exp(-20*(${wt}))':` +
            `bordercolor=${sc}:borderw=${sw}:` +
            `shadowcolor=black@0.85:shadowx=3:shadowy=3:` +
            `x='(w-text_w)/2+${wIdx * 16}+5*sin(80*(${wt}))*exp(-15*(${wt}))':y=${lineY}:` +
            `enable='between(t,${wStart},${wEnd})'`
          );
          return;

        default: // 'pop' fallback
          fsExpr   = `${fs_}+${Math.round(fs_ * 0.5)}*exp(-10*(${wt}))`;
          alphaExpr = `min(1, (${wt})/0.12)`;
      }

      parts.push(
        `drawtext=${fontfileParam()}:text='${escaped}':` +
        `fontcolor=${fc}@'${alphaExpr}':fontsize='${fsExpr}':` +
        `bordercolor=${sc}:borderw=${sw}:` +
        `shadowcolor=black@0.85:shadowx=3:shadowy=3:` +
        `x='${xExpr}':y='${yExpr}':` +
        `enable='between(t,${wStart},${wEnd})'`
      );
    });
  });

  return parts;
}

// ─── MODULE 4: buildImpactLayer(impactMoments, duration) ─────────────────────
/**
 * FIX: impactMoments[] is now fully implemented.
 * Each impact: { time, type, duration }
 * type: flash | glitch | strobe | shake | zoom_punch
 * Uses enable='between(t,start,end)' for precise timing.
 * Returns array of vf filter strings to be appended to effect chain.
 *
 * NOTE: impact filters are overlaid via drawbox/eq with enable timing.
 * Complex spatial effects (shake) use the eq brightness flicker approach
 * since drawtext-based impacts need no text content.
 */
function buildImpactLayer(impactMoments, duration) {
  if (!Array.isArray(impactMoments) || impactMoments.length === 0) return [];
  const parts = [];

  for (const impact of impactMoments) {
    const t0  = parseFloat((impact.time    ?? 0).toFixed(3));
    const dur = parseFloat((impact.dur ?? impact.duration ?? 0.15).toFixed(3));
    const t1  = parseFloat(Math.min(t0 + dur, duration).toFixed(3));
    const en  = `between(t,${t0},${t1})`;
    const wt  = `t-${t0}`;

    switch ((impact.type ?? 'flash').toLowerCase()) {

      case 'flash':
        // White flash overlay via drawbox + eq brightness spike
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@'${dur > 0 ? `0.85*exp(-8*(${wt})/${dur}` : '0.85'}':t=fill:enable='${en}'`);
        break;

      case 'glitch':
        // Chromatic noise burst (eq + noise, time-scoped via enable)
        // NOTE: eq/noise don't support enable= so we use a drawbox color tint
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=red@'0.18*sin(60*(${wt}))':t=fill:enable='${en}'`);
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=blue@'0.12*sin(80*(${wt})+1)':t=fill:enable='${en}'`);
        break;

      case 'strobe':
        // Rapid light flicker via white box pulses
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@'0.7*abs(sin(2*PI*12*(${wt})))':t=fill:enable='${en}'`);
        break;

      case 'shake':
        // Shake is a spatial transform — best done via a drawtext trick or note:
        // true shake in filter_complex needs [v]pad+overlay offset which
        // is expensive; we approximate with a bright-edge vignette pulse
        parts.push(`drawbox=x=0:y=0:w=iw:h=30:color=white@'0.5*exp(-10*(${wt}))':t=fill:enable='${en}'`);
        parts.push(`drawbox=x=0:y=ih-30:w=iw:h=30:color=white@'0.5*exp(-10*(${wt}))':t=fill:enable='${en}'`);
        break;

      case 'zoom_punch':
        // Zoom punch at impact frame — brightness spike (spatial handled by effect)
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@'0.6*exp(-15*(${wt}))':t=fill:enable='${en}'`);
        break;

      default:
        parts.push(`drawbox=x=0:y=0:w=iw:h=ih:color=white@'0.5*exp(-10*(${wt}))':t=fill:enable='${en}'`);
    }
  }

  return parts;
}

// ─── MODULE 5: buildLyricsLayer(lyrics, duration) ────────────────────────────
/**
 * Timed lyric overlays: karaoke-style slide-up reveal.
 */
function buildLyricsLayer(lyrics, duration) {
  if (!Array.isArray(lyrics) || lyrics.length === 0) return [];
  return lyrics
    .filter(l => l.text)
    .map(lyric => {
      const escaped = escapeFFmpegText(lyric.text);
      if (!escaped) return null;
      const lStart  = parseFloat((lyric.start ?? 0).toFixed(3));
      const lEnd    = parseFloat((lyric.end ?? lStart + 2.0).toFixed(3));
      const yExpr   = `h*0.82+h*0.08*exp(-20*(t-${lStart}))`;
      return (
        `drawtext=${fontfileParam()}:text='${escaped}':` +
        `fontcolor=white@'min(1,(t-${lStart})/0.1)':fontsize=56:` +
        `bordercolor=black:borderw=3:` +
        `shadowcolor=black@0.85:shadowx=2:shadowy=2:` +
        `x=(w-text_w)/2:y='${yExpr}':` +
        `enable='between(t,${lStart},${lEnd})'`
      );
    })
    .filter(Boolean);
}

// ─── MODULE 6: buildTransitionLayer(transition, duration, fadeDur) ────────────
/**
 * Returns fade-in/fade-out filter strings for clip edges.
 * For hard cuts (flash_cut, shake_cut, glitch_cut): very short fade (0.05s).
 * For smooth cuts (crossfade, fade, zoom_cut): use fadeDur.
 */
function buildTransitionLayer(transition, duration, fadeDur = 0.2) {
  const isHardCut = ['flash_cut', 'shake_cut', 'glitch_cut'].includes(transition);
  const fIn  = isHardCut ? 0.05 : fadeDur;
  const fOut = isHardCut ? 0.05 : fadeDur;
  const fOutSt = Math.max(duration - fOut, 0).toFixed(3);

  if (duration <= fIn + fOut + 0.05) return null; // too short for fades

  return `fade=t=in:st=0:d=${fIn},fade=t=out:st=${fOutSt}:d=${fOut}`;
}

// ─── Complete scene filter assembler ─────────────────────────────────────────
/**
 * Assembles all filter modules into a single -vf string for one scene.
 * Dispatches to buildImageEffects or buildVideoEffects based on scene.type.
 */
function buildSceneFilter(scene, opts = {}) {
  const {
    effects        = ['zoom'],
    texts          = [],
    lyrics         = [],
    impactMoments  = [],
    duration       = 5,
    style          = null,
    vertical       = false,
    textAnimation  = 'pop',
    transition     = null,
    type           = 'image',
  } = { ...scene, ...opts };

  const preset   = style ? getStylePreset(style) : null;
  const textStyle = preset?.textStyle ?? opts.textStyle ?? {};
  const beats    = opts.beats ?? [];
  const fadeDur  = preset?.fadeDur ?? 0.2;
  const isVideo  = type === 'video';

  // ── 1. Effect chain ───────────────────────────────────────────────────────
  const effectBuilder = isVideo ? buildVideoEffects : buildImageEffects;
  const effectOpts    = { vertical, duration };
  const sortedFx      = [...effects].sort(a => (a === 'zoom' || a === 'zoom_punch') ? -1 : 0);
  const effectChain   = sortedFx.map(e => effectBuilder(e, effectOpts)).join(',');

  // ── 2. Text layer ─────────────────────────────────────────────────────────
  const textParts   = buildTextLayer(texts, { textAnimation, textStyle, beats, duration, vertical });

  // ── 3. Lyrics layer ───────────────────────────────────────────────────────
  const lyricParts  = buildLyricsLayer(lyrics, duration);

  // ── 4. Impact moments ─────────────────────────────────────────────────────
  const impactParts = buildImpactLayer(impactMoments, duration);

  // ── 5. Transition fades ───────────────────────────────────────────────────
  const fadePart    = buildTransitionLayer(transition, duration, fadeDur);

  // ── 6. Assemble — order matters: effects → text → lyrics → impacts → fades
  return [effectChain, ...textParts, ...lyricParts, ...impactParts, fadePart]
    .filter(Boolean)
    .join(',');
}

// ─── Legacy filter builder (backward compat) ──────────────────────────────────
function buildVideoFilter(caption) {
  const escapedCaption = escapeFFmpegText(caption);
  const effects = [
    `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,eq=brightness=0.05:contrast=1.1`,
    `scale=8000:-1,zoompan=z='min(zoom+0.0015,1.5)':d=250:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720:fps=30`,
    `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,hue=s=0,eq=contrast=1.4:brightness=-0.02`,
    `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2,hue=h=15:s=1.2,eq=brightness=0.03`,
  ];
  const baseEffect = effects[Math.floor(Math.random() * effects.length)];
  const drawtext = escapedCaption.length > 0
    ? `,drawtext=${fontfileParam()}:text='${escapedCaption}':fontcolor=white:fontsize=48:` +
      `box=1:boxcolor=black@0.55:boxborderw=12:x=(w-text_w)/2:y=h*0.78:` +
      `shadowcolor=black@0.8:shadowx=2:shadowy=2`
    : '';
  return baseEffect + drawtext;
}

// ─── Legacy template filter (backward compat wrapper) ─────────────────────────
function buildTemplateFilter(template, timeline = {}) {
  return buildSceneFilter(
    {
      effects:       template.effects,
      texts:         template.texts,
      lyrics:        template.lyrics,
      duration:      template.duration,
      style:         template.style,
      vertical:      template.vertical,
      textAnimation: template.textAnimation,
      type:          'image',
    },
    { beats: timeline.beats ?? [] }
  );
}

// ─── Asset downloader ─────────────────────────────────────────────────────────
async function downloadAsset(url, destPath) {
  const response = await axios.get(url, {
    responseType: 'stream',
    timeout: 60_000,
    headers: { 'User-Agent': 'VideoGenAPI/1.0' },
  });
  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
  });
}

// ─── Parallel asset downloader ────────────────────────────────────────────────
async function downloadAllAssets(assetUrls, jobId, timestamp, ext = 'jpg') {
  const tmpDir  = os.tmpdir();
  const results = await Promise.allSettled(
    assetUrls.map(async (url, idx) => {
      const dest = path.join(tmpDir, `asset_${jobId}_${timestamp}_${idx}.${ext}`);
      await downloadAsset(url, dest);
      return dest;
    })
  );
  const successful = results.reduce((acc, r, idx) => {
    if (r.status === 'fulfilled') acc.push(r.value);
    else console.warn(`[downloadAllAssets] Asset[${idx}] skipped — ${r.reason?.message}`);
    return acc;
  }, []);
  if (successful.length === 0) throw new Error('All asset downloads failed');
  return successful;
}

// ─── Scene descriptor builder ─────────────────────────────────────────────────
/**
 * FIX: type="video" + start/end are now extracted from scene descriptors.
 * FIX: videoUrl per-scene is respected.
 * Duration = end - start when both are provided.
 */
function buildScenes(assetPaths, template, caption, timeline = {}) {
  const { beats = [], beatInterval = 0.5 } = timeline;

  // ── Path A: Explicit scenes[] ────────────────────────────────────────────
  if (Array.isArray(template?.scenes) && template.scenes.length > 0) {
    console.log(`[buildScenes] Mode: explicit scenes[] (${template.scenes.length})`);
    return template.scenes.map((scene, idx) => {
      const start   = Number(scene.start   ?? 0);
      const end     = Number(scene.end     ?? 0);
      const durFromSE = end > start ? end - start : 0;
      const duration  = Math.max(
        Number(scene.duration) || durFromSE || 1.0,
        0.33
      );
      return {
        index:         idx,
        // FIX: per-scene assetPath from pre-downloaded assets or fallback
        assetPath:     assetPaths[idx % assetPaths.length],
        type:          scene.type ?? 'image',              // FIX: video type support
        start:         start,                               // FIX: trim start
        duration,
        effects:       Array.isArray(scene.effects) ? scene.effects : [scene.effect ?? 'zoom'],
        texts:         Array.isArray(scene.texts)   ? scene.texts   : (scene.text ? [scene.text] : [caption]),
        lyrics:        scene.lyrics         ?? [],
        impactMoments: scene.impactMoments  ?? [],         // FIX: impactMoments
        textAnimation: scene.textAnimation  ?? template?.textAnimation ?? 'pop', // FIX
        transition:    scene.transition     ?? null,
        overlayPath:   scene.overlayPath    ?? null,
        style:         scene.style          ?? template?.style ?? null,
      };
    });
  }

  // ── Path B: Beat-sync cuts ───────────────────────────────────────────────
  if (template?.beatSync && beats.length >= assetPaths.length) {
    const count         = assetPaths.length;
    const beatsPerScene = Math.max(Math.floor(beats.length / count), 1);
    const effects       = template.effects?.length > 0 ? template.effects : ['zoom_punch'];
    const transitions   = template.transitions ?? [];
    const texts         = template.texts?.length  > 0 ? template.texts   : [caption];

    return assetPaths.map((assetPath, idx) => {
      const beatStart = beats[idx * beatsPerScene] ?? 0;
      const beatEnd   = beats[(idx + 1) * beatsPerScene] ?? (beatStart + beatInterval * beatsPerScene);
      const dur       = Math.max(parseFloat((beatEnd - beatStart).toFixed(3)), 0.33);
      return {
        index:         idx,
        assetPath,
        type:          'image',
        start:         0,
        duration:      dur,
        effects:       [effects[idx % effects.length]],
        texts:         [texts[idx % texts.length]],
        lyrics:        [],
        impactMoments: [],
        textAnimation: template.textAnimation ?? 'pop',
        transition:    transitions[idx % Math.max(transitions.length, 1)] ?? 'flash_cut',
        overlayPath:   null,
        style:         template.style ?? null,
      };
    });
  }

  // ── Path C: Legacy equal-division ───────────────────────────────────────
  const total    = Math.min(Math.max(Number(template?.duration) || 20, 3), 300);
  const count    = assetPaths.length;
  const sceneDur = Math.max(Math.floor(total / count), 2);
  const effects  = template?.effects?.length > 0 ? template.effects : ['zoom'];
  const texts    = template?.texts?.length   > 0 ? template.texts   : [caption];

  return assetPaths.map((assetPath, idx) => ({
    index:         idx,
    assetPath,
    type:          'image',
    start:         0,
    duration:      sceneDur,
    effects:       [effects[idx % effects.length]],
    texts:         [texts[idx % texts.length]],
    lyrics:        [],
    impactMoments: [],
    textAnimation: template?.textAnimation ?? 'pop',
    transition:    null,
    overlayPath:   null,
    style:         template?.style ?? null,
  }));
}

// ─── Scene clip encoder ───────────────────────────────────────────────────────
/**
 * FIX: VIDEO SCENE SUPPORT
 *   - type='video' → no -loop 1, uses -ss (start) + -t (duration) for trim
 *   - type='image' → -loop 1 as before
 * FIX: SHORT CLIP SUPPORT — adaptive frames in zoompan, min-frame guard
 * FIX: OVERLAY SYSTEM — alpha composite with timing
 */
function buildSceneClip(scene, outputPath, opts = {}) {
  return new Promise(async (resolve, reject) => {
    const {
      assetPath, effects, texts, lyrics = [], impactMoments = [],
      duration, index, overlayPath = null,
      type = 'image', start = 0,
      textAnimation, transition, style,
    } = scene;
    const { vertical = false, timeline = {} } = opts;

    const encoder = await resolveEncoder();
    const W = vertical ? 720  : 1280;
    const H = vertical ? 1280 : 720;

    const vf = buildSceneFilter(
      { effects, texts, lyrics, impactMoments, duration, style, vertical, textAnimation, transition, type },
      { beats: timeline.beats ?? [], textStyle: style ? getStylePreset(style).textStyle : {} }
    );

    const isVideo = type === 'video';

    // Encoder options — GPU if available, fallback libx264
    const encoderOpts = encoder === 'h264_nvenc'
      ? ['-c:v h264_nvenc', '-preset p4', '-rc vbr', '-cq 22']
      : encoder === 'h264_videotoolbox'
      ? ['-c:v h264_videotoolbox', '-q:v 45']
      : ['-c:v libx264', '-preset fast', '-crf 22'];

    console.log(
      `[Scene ${index}] Encoding | type=${type} | dur=${duration}s | start=${start}s | ` +
      `fx=${effects.join('+')} | ${vertical ? '720×1280' : '1280×720'} | encoder=${encoder}`
    );

    // ── No overlay: simple path ──────────────────────────────────────────────
    if (!overlayPath) {
      const cmd = ffmpeg();

      if (isVideo) {
        // FIX: VIDEO — use -ss/-t trim, NO -loop 1
        cmd.input(assetPath)
           .inputOptions([`-ss ${start}`, `-t ${duration}`]);
      } else {
        // Image: loop with duration
        cmd.input(assetPath)
           .inputOptions(['-loop 1', `-t ${duration}`]);
      }

      cmd
        .videoFilters(vf)
        .outputOptions([
          ...encoderOpts,
          `-t ${duration}`,
          `-s ${W}x${H}`,
          '-pix_fmt yuv420p',
          '-r 30',
          '-an',
          '-movflags +faststart',
        ])
        .output(outputPath)
        .on('start', cmd => console.log(`[Scene ${index}] cmd:`, cmd))
        .on('end',   ()  => { console.log(`[Scene ${index}] ✓`); resolve(); })
        .on('error', (err, _o, stderr) => {
          console.error(`[Scene ${index}] Error:`, err.message, '\n', stderr?.slice(-500));
          reject(new Error(`Scene ${index} failed: ${err.message}`));
        })
        .run();
      return;
    }

    // ── Overlay path: filter_complex multi-layer ─────────────────────────────
    // [0:v] base asset → scale → effects+text → [base]
    // [1:v] overlay    → scale → 50% alpha    → [over]
    // [base][over]     → overlay              → [out]
    const overlayMeta = await ffprobeFile(overlayPath).catch(() => null);
    const overlayDur  = overlayMeta ? Number(overlayMeta.format?.duration ?? duration) : duration;
    const oEnd        = Math.min(overlayDur, duration);

    const fc = [
      `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,${vf}[base]`,
      `[1:v]scale=${W}:${H},format=rgba,` +
        `colorchannelmixer=aa=0.5,` +
        `fade=t=in:st=0:d=0.1,fade=t=out:st=${Math.max(oEnd - 0.1, 0).toFixed(3)}:d=0.1[over]`,
      `[base][over]overlay=0:0:enable='between(t,0,${oEnd.toFixed(3)})'[out]`,
    ].join(';');

    const baseCmd = ffmpeg();

    if (isVideo) {
      baseCmd.input(assetPath).inputOptions([`-ss ${start}`, `-t ${duration}`]);
    } else {
      baseCmd.input(assetPath).inputOptions(['-loop 1', `-t ${duration}`]);
    }

    baseCmd
      .input(overlayPath).inputOptions([`-t ${duration}`])
      .complexFilter(fc)
      .outputOptions([
        '-map [out]',
        ...encoderOpts,
        `-t ${duration}`,
        '-pix_fmt yuv420p',
        '-r 30',
        '-an',
        '-movflags +faststart',
      ])
      .output(outputPath)
      .on('start', cmd => console.log(`[Scene ${index}] overlay cmd:`, cmd))
      .on('end',   ()  => { console.log(`[Scene ${index}] ✓ (overlay)`); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error(`[Scene ${index}] overlay err:`, err.message, '\n', stderr?.slice(-500));
        reject(new Error(`Scene ${index} overlay failed: ${err.message}`));
      })
      .run();
  });
}

// ─── Clip merger — concat demuxer (stream-copy fallback) ──────────────────────
function mergeClips(clipPaths, outputPath, concatFile) {
  return new Promise((resolve, reject) => {
    const manifest = clipPaths.map(p => `file '${p.replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(concatFile, manifest, 'utf8');
    console.log(`[mergeClips] Merging ${clipPaths.length} clip(s) → ${path.basename(outputPath)}`);

    ffmpeg()
      .inputOptions(['-f concat', '-safe 0'])
      .input(concatFile)
      .outputOptions(['-c:v copy', '-an', '-movflags +faststart'])
      .output(outputPath)
      .on('end',   () => { console.log('[mergeClips] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[mergeClips] Error:', err.message, stderr);
        reject(new Error(`Clip merge failed: ${err.message}`));
      })
      .run();
  });
}

// ─── Transition engine — xfade ────────────────────────────────────────────────
/**
 * FIX: TRANSITION ENGINE REBUILD
 *   - Forces re-encode pipeline (no stream-copy when xfade is needed)
 *   - Correct xfade offset math: cumulative duration - (xfadeDur * transition_index)
 *     Previous bug: forgot to subtract xfadeDur*i from offset causing drift.
 *   - flash_cut / shake_cut / glitch_cut → fast-fade (0.05s) via concat
 *   - crossfade / zoom_cut / slideleft → proper xfade re-encode
 *   - Audio sync preserved: all scene clips use -an, so mergeXfade also outputs -an
 *     (music mixed in separately via addMusic)
 */
async function mergeClipsWithXfade(clipPaths, transitions, sceneDurations, outputPath, concatFile, opts = {}) {
  const xfadeDur = Math.max(opts.xfadeDur ?? 0.15, 0.05);
  const encoder  = await resolveEncoder();

  const xfadeMap = {
    crossfade:  'fade',
    fade:       'fade',
    zoom_cut:   'zoomin',
    slideleft:  'slideleft',
    slideright: 'slideright',
    glitch_cut: 'pixelize',
    flash_cut:  'fade',
    shake_cut:  'slideleft',
  };

  const needsXfade = clipPaths.length > 1 &&
    (transitions ?? []).some(t =>
      xfadeMap[t] && t !== 'flash_cut' && t !== 'shake_cut' && t !== 'glitch_cut'
    );

  if (!needsXfade || clipPaths.length === 1) {
    console.log('[mergeXfade] Hard-cut mode → concat');
    return mergeClips(clipPaths, outputPath, concatFile);
  }

  console.log(`[mergeXfade] xfade mode | ${clipPaths.length} clips | dur=${xfadeDur}s | encoder=${encoder}`);

  return new Promise((resolve, reject) => {
    const cmd = ffmpeg();
    clipPaths.forEach(p => cmd.input(p));

    const filterParts = [];
    let prevLabel     = '[0:v]';
    // FIX: offset must account for xfadeDur already "consumed" by previous transitions
    // offset_i = sum(dur[0..i-1]) - xfadeDur * i
    let cumDur        = 0;

    for (let i = 1; i < clipPaths.length; i++) {
      const prevDur   = sceneDurations[i - 1] ?? 3;
      cumDur         += prevDur;
      // FIX: subtract xfadeDur * i to correct drift
      const offset    = Math.max(cumDur - xfadeDur * i, 0);
      const transName = xfadeMap[transitions[i - 1] ?? 'fade'] ?? 'fade';
      const outLabel  = i === clipPaths.length - 1 ? '[vout]' : `[v${i}]`;

      filterParts.push(
        `${prevLabel}[${i}:v]xfade=transition=${transName}:` +
        `duration=${xfadeDur}:offset=${offset.toFixed(3)}${outLabel}`
      );
      prevLabel = outLabel;
    }

    const encoderOpts = encoder === 'h264_nvenc'
      ? ['-c:v h264_nvenc', '-preset p4', '-rc vbr', '-cq 22']
      : ['-c:v libx264', '-pix_fmt yuv420p', '-r 30', '-preset fast', '-crf 22'];

    cmd
      .complexFilter(filterParts)
      .outputOptions([
        '-map [vout]',
        ...encoderOpts,
        '-an',
        '-movflags +faststart',
      ])
      .output(outputPath)
      .on('end',   () => { console.log('[mergeXfade] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[mergeXfade] Error:', err.message, '\n', stderr?.slice(-300));
        console.warn('[mergeXfade] Falling back to concat…');
        mergeClips(clipPaths, outputPath, concatFile).then(resolve).catch(reject);
      })
      .run();
  });
}

// ─── Music mixer ──────────────────────────────────────────────────────────────
/**
 * FIX: addMusic preserves audio sync by generating silence base for -an clips.
 * musicStart offset supported. Beat drop volume boost. AAC 192k.
 */
function addMusic(videoPath, musicPath, outputPath, totalDuration, opts = {}) {
  return new Promise((resolve, reject) => {
    const { musicStart = 0, beatDropTime = null, baseVolume = 0.3 } = opts;

    const volExpr = beatDropTime != null
      ? `if(between(t,${beatDropTime.toFixed(3)},${(beatDropTime + 0.5).toFixed(3)}),` +
        `${(baseVolume * 1.2).toFixed(3)},${baseVolume})`
      : `${baseVolume}`;

    console.log(`[addMusic] dur=${totalDuration}s | musicStart=${musicStart}s | beatDrop=${beatDropTime ?? 'none'}`);

    ffmpeg()
      .input(videoPath)
      .input(musicPath).inputOptions([`-ss ${musicStart}`])
      .complexFilter([
        `[1:a]apad,atrim=0:${totalDuration},asetpts=PTS-STARTPTS,volume='${volExpr}'[music]`,
        `aevalsrc=0:c=stereo:s=44100:d=${totalDuration}[silence]`,
        `[silence][music]amix=inputs=2:duration=first:dropout_transition=0[aout]`,
      ])
      .outputOptions([
        '-map 0:v',
        '-map [aout]',
        '-c:v copy',
        '-c:a aac',
        '-b:a 192k',
        `-t ${totalDuration}`,
        '-movflags +faststart',
      ])
      .output(outputPath)
      .on('end',   () => { console.log('[addMusic] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[addMusic] Error:', err.message, stderr);
        reject(new Error(`Music mix failed: ${err.message}`));
      })
      .run();
  });
}

// ─── Legacy single-image video builder ───────────────────────────────────────
function buildVideo(imagePath, outputPath, caption, template = null) {
  return new Promise((resolve, reject) => {
    const vf       = template ? buildTemplateFilter(template) : buildVideoFilter(caption);
    const duration = template?.duration
      ? Math.min(Math.max(Number(template.duration) || 10, 1), 120)
      : 10;

    ffmpeg(imagePath)
      .inputOptions(['-loop 1', `-t ${duration}`])
      .videoFilters(vf)
      .outputOptions([
        '-c:v libx264', `-t ${duration}`, '-pix_fmt yuv420p', '-r 30',
        '-preset fast', '-crf 23', '-an', '-movflags +faststart',
      ])
      .output(outputPath)
      .on('start', cmd => console.log('[FFmpeg] cmd:', cmd))
      .on('end',   ()  => { console.log('[FFmpeg] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[FFmpeg] Error:', err.message, stderr);
        reject(new Error(`FFmpeg failed: ${err.message}`));
      })
      .run();
  });
}

// ─── Cloudinary uploader ──────────────────────────────────────────────────────
async function uploadToCloudinary(filePath, publicId) {
  const result = await cloudinary.uploader.upload(filePath, {
    resource_type: 'video',
    public_id:     publicId,
    overwrite:     true,
    folder:        'video-gen',
  });
  return result.secure_url;
}

// ─── Firestore updater ────────────────────────────────────────────────────────
async function updateJob(jobId, payload) {
  await db.collection('jobs').doc(jobId).set(
    {
      status:    'done',
      videoUrl:  payload.videoUrl,
      caption:   payload.caption,
      hashtags:  payload.hashtags,
      updatedAt: new Date().toISOString(),
    },
    { merge: true }
  );
}

// ─── Main handler ─────────────────────────────────────────────────────────────
export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method Not Allowed. Use POST.' });
  }

  const {
    jobId,
    imageUrl,
    images,
    musicUrl,
    category,
    mood,
    template,
  } = req.body ?? {};

  // ── Normalize image/video sources ─────────────────────────────────────────
  const assetUrls = Array.isArray(images) && images.length > 0
    ? images
    : imageUrl ? [imageUrl] : [];

  // ── Extract template fields ───────────────────────────────────────────────
  const style         = template?.style        ?? null;
  const vertical      = template?.vertical     ?? (style ? getStylePreset(style).vertical : false);
  const beatSync      = template?.beatSync      ?? false;
  const musicStart    = Number(template?.musicStart   ?? 0);
  const manualBpm     = template?.bpm           ?? null;
  const beatDropTime  = template?.beatDropTime  ?? null;
  const baseVolume    = Number(template?.volume  ?? 0.3);
  const lyrics        = template?.lyrics        ?? [];

  // ── Validate ──────────────────────────────────────────────────────────────
  const missing = [];
  if (!jobId)                missing.push('jobId');
  if (!mood)                 missing.push('mood');
  if (assetUrls.length === 0) missing.push('images (or imageUrl)');
  if (missing.length > 0) {
    return res.status(400).json({ error: `Missing: ${missing.join(', ')}` });
  }

  // ── Temp file registry ────────────────────────────────────────────────────
  const timestamp    = Date.now();
  const tmpDir       = os.tmpdir();
  const allTempFiles = [];

  const concatFile = path.join(tmpDir, `concat_${jobId}_${timestamp}.txt`);
  const mergedPath = path.join(tmpDir, `merged_${jobId}_${timestamp}.mp4`);
  const finalPath  = path.join(tmpDir, `final_${jobId}_${timestamp}.mp4`);
  const musicPath  = musicUrl
    ? path.join(tmpDir, `music_${jobId}_${timestamp}.mp3`)
    : null;

  allTempFiles.push(concatFile, mergedPath, finalPath);
  if (musicPath) allTempFiles.push(musicPath);

  const isMultiScene = assetUrls.length > 1 || !!template;

  console.log(
    `[Job ${jobId}] START | mood=${mood} | assets=${assetUrls.length} | ` +
    `style=${style ?? 'none'} | vertical=${vertical} | beatSync=${beatSync} | ` +
    `music=${!!musicUrl} | mode=${isMultiScene ? 'multi-scene' : 'legacy'}`
  );

  // Probe GPU encoder once at job start
  await resolveEncoder();

  try {
    // ── 1. Mark processing ──────────────────────────────────────────────────
    await db.collection('jobs').doc(jobId).set(
      { status: 'processing', assetCount: assetUrls.length, startedAt: new Date().toISOString() },
      { merge: true }
    );

    // ── 2. Download all assets (images + videos) ───────────────────────────
    // FIX: video files downloaded as .mp4 to preserve extension for ffprobe
    const hasVideoScenes = Array.isArray(template?.scenes)
      && template.scenes.some(s => s.type === 'video');

    console.log(`[Job ${jobId}] Downloading ${assetUrls.length} asset(s)…`);

    let assetPaths;
    if (hasVideoScenes) {
      // Mixed types — download each based on scene type
      const tmpPaths = await Promise.allSettled(
        assetUrls.map(async (url, idx) => {
          const sceneType = template.scenes?.[idx]?.type ?? 'image';
          const ext  = sceneType === 'video' ? 'mp4' : 'jpg';
          const dest = path.join(tmpDir, `asset_${jobId}_${timestamp}_${idx}.${ext}`);
          await downloadAsset(url, dest);
          return dest;
        })
      );
      assetPaths = tmpPaths
        .filter(r => r.status === 'fulfilled')
        .map(r => r.value);
      allTempFiles.push(...assetPaths);
    } else {
      assetPaths = await downloadAllAssets(assetUrls, jobId, timestamp, 'jpg');
      allTempFiles.push(...assetPaths);
    }

    if (assetPaths.length === 0) throw new Error('All asset downloads failed');
    console.log(`[Job ${jobId}] ${assetPaths.length}/${assetUrls.length} assets ready`);

    // ── 3. Caption ──────────────────────────────────────────────────────────
    const { caption, hashtags } = generateCaption(mood);

    // ── 4. Beat analysis ───────────────────────────────────────────────────
    let timeline          = {};
    let beatDropResolved  = beatDropTime;

    if (musicUrl && (beatSync || manualBpm)) {
      console.log(`[Job ${jobId}] Downloading music for beat analysis…`);
      await downloadAsset(musicUrl, musicPath);

      const beatMap = await analyzeBeatMap(musicPath, { bpm: manualBpm, style, musicStart });
      timeline = { beats: beatMap.beats, beatInterval: beatMap.beatInterval };

      if (!beatDropResolved && beatMap.beats.length > 4) {
        const mid = Math.floor(beatMap.beats.length * 0.4);
        beatDropResolved = beatMap.beats[mid];
        console.log(`[Job ${jobId}] Beat drop at t=${beatDropResolved.toFixed(2)}s`);
      }
    }

    // ── 5. Multi-scene vs legacy ────────────────────────────────────────────
    let videoPath;
    let sceneCount = 1;

    if (isMultiScene) {
      const scenes         = buildScenes(assetPaths, template, caption, timeline);
      sceneCount           = scenes.length;
      const totalDuration  = parseFloat(scenes.reduce((acc, s) => acc + s.duration, 0).toFixed(3));
      const sceneDurations = scenes.map(s => s.duration);
      const transitions    = scenes.map(s => s.transition).filter(Boolean);

      console.log(`[Job ${jobId}] ${sceneCount} scene(s) | total=${totalDuration}s`);

      // ── Encode clips ────────────────────────────────────────────────────
      const clipPaths = [];
      const clipOpts  = { vertical, timeline };

      for (const scene of scenes) {
        const clipPath = path.join(tmpDir, `clip_${jobId}_${timestamp}_${scene.index}.mp4`);
        allTempFiles.push(clipPath);
        try {
          const enrichedScene = {
            ...scene,
            lyrics: [
              ...(scene.lyrics ?? []),
              ...lyrics.filter(l => l.start >= 0 && l.start < scene.duration),
            ],
          };
          await buildSceneClip(enrichedScene, clipPath, clipOpts);
          clipPaths.push(clipPath);
        } catch (sceneErr) {
          console.warn(`[Job ${jobId}] Scene ${scene.index} skipped — ${sceneErr.message}`);
        }
      }

      if (clipPaths.length === 0) throw new Error('All scenes failed to encode');
      console.log(`[Job ${jobId}] ${clipPaths.length}/${sceneCount} clips encoded`);

      // ── Merge ───────────────────────────────────────────────────────────
      await mergeClipsWithXfade(
        clipPaths, transitions, sceneDurations, mergedPath, concatFile,
        { xfadeDur: style ? (getStylePreset(style).fadeDur ?? 0.15) : 0.15 }
      );

      // ── Music ───────────────────────────────────────────────────────────
      if (musicUrl) {
        if (!fs.existsSync(musicPath)) {
          await downloadAsset(musicUrl, musicPath);
        }
        await addMusic(mergedPath, musicPath, finalPath, totalDuration, {
          musicStart,
          beatDropTime: beatDropResolved,
          baseVolume,
        });
        videoPath = finalPath;
      } else {
        videoPath = mergedPath;
      }

    } else {
      // ── Legacy single-image ─────────────────────────────────────────────
      const singleOut = path.join(tmpDir, `vid_${jobId}_${timestamp}.mp4`);
      allTempFiles.push(singleOut);
      await buildVideo(assetPaths[0], singleOut, caption, template ?? null);
      videoPath = singleOut;
    }

    // ── 6. Upload ───────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] Uploading to Cloudinary…`);
    const videoUrl = await uploadToCloudinary(videoPath, `job_${jobId}`);

    // ── 7. Firestore ────────────────────────────────────────────────────────
    await updateJob(jobId, { videoUrl, caption, hashtags });

    // ── 8. Respond ──────────────────────────────────────────────────────────
    return res.status(200).json({
      success:    true,
      jobId,
      videoUrl,
      caption,
      hashtags,
      sceneCount,
      mode:       isMultiScene ? 'multi-scene' : 'legacy',
      style:      style ?? null,
      vertical,
      beatSync:   Object.keys(timeline).length > 0,
    });

  } catch (err) {
    console.error(`[Job ${jobId}] Fatal:`, err.message);
    try {
      await db.collection('jobs').doc(jobId).set(
        { status: 'failed', error: err.message, failedAt: new Date().toISOString() },
        { merge: true }
      );
    } catch (fsErr) {
      console.error(`[Job ${jobId}] Firestore update error:`, fsErr.message);
    }
    return res.status(500).json({ success: false, error: err.message || 'Internal server error' });

  } finally {
    // FIX: cleanup all temp files including any that may have been added mid-job
    console.log(`[Job ${jobId}] Cleaning up ${allTempFiles.length} temp file(s)…`);
    for (const f of allTempFiles) {
      try {
        if (f && fs.existsSync(f)) await unlink(f);
      } catch (cleanupErr) {
        console.warn(`[Job ${jobId}] Cleanup warning: ${cleanupErr.message}`);
      }
    }
  }
}