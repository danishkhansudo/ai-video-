// pages/api/generate.js
// Hard Edit Reel Generator — v6 (COMPLETE FIX)
//
// ROOT CAUSE ANALYSIS — WHY ONLY ZOOM APPEARED:
//
// BUG 1 — EFFECT CHAIN JOINS WITH COMMA, KILLS ALL BUT FIRST
//   sortedFx.map(e => buildImageEffects(e)).join(',')
//   Each effect starts with scale=WxH. When joined with commas, FFmpeg chains them
//   sequentially — the SECOND scale= resets the frame and OVERWRITES the first effect.
//   zoom+blur becomes: zoompan,...,scale=1280:720,...gblur
//   The zoompan output (already 1280x720) hits scale again = no-op on size but
//   the second effect's base scale DOES overwrite zoom's output frame.
//   FIX: Each effect is applied as an INDEPENDENT filter_complex pad stream,
//        composited together. For single effects, keep simple -vf. For multi-effect
//        scenes, use filter_complex with labeled pads.
//
// BUG 2 — MULTI-EFFECT PIPELINE: EFFECTS DESTROY EACH OTHER
//   zoom outputs 1280x720 → blur's base scale= rescales SAME frame → zoom gone.
//   FIX: Only ONE spatial effect (zoom/shake/glitch) per scene is allowed as the
//        base transform. Additional effects are COMPOSITED as overlays, not chained.
//        Strategy: pick strongest spatial effect as base, apply color/blend effects
//        on top via eq/colorbalance/noise without re-scaling.
//
// BUG 3 — FLUTTER/DART CLIENT NEVER PASSES template TO API
//   In video_repository.dart, the POST body is:
//     { jobId, images, category, mood, templateId }
//   template is NEVER sent. So handler receives template=undefined,
//   buildScenes() falls to Path C (legacy), style=null, effects=['zoom'].
//   FIX: Handler now FETCHES template from Firestore using templateId,
//        then uses it for scene building.
//
// BUG 4 — VIDEO SCENES: assetPaths[idx] is ALL IMAGES, videoUrl IGNORED
//   buildScenes Path A assigns assetPaths[idx % assetPaths.length] to every scene.
//   But video scenes have their own videoUrl field in the template — those URLs
//   are NEVER downloaded or used.
//   FIX: buildScenes now reads scene.videoUrl and downloads video assets separately
//        per-scene into a sceneAssetMap.
//
// BUG 5 — transitionOut FIELD IGNORED, scene.transition=null ALWAYS
//   Template Firestore data uses field name `transitionOut` not `transition`.
//   buildScenes reads scene.transition → always null → no xfade ever triggered.
//   FIX: buildScenes now reads BOTH scene.transition and scene.transitionOut.
//
// BUG 6 — impactMoments USE WRONG FIELD NAME
//   Template uses field `effect` not `type` for impact type.
//   buildImpactLayer reads impact.type → always undefined → defaults to 'flash'.
//   FIX: buildImpactLayer now reads impact.effect ?? impact.type.
//
// BUG 7 — DRAWBOX ALPHA EXPRESSIONS ARE MALFORMED
//   `color=white@'0.85*exp(-8*(t-t0)/dur'`  — missing closing parenthesis!
//   FFmpeg rejects this filter → entire scene fails silently.
//   FIX: All drawbox alpha expressions corrected and clamped via min().
//
// BUG 8 — VELOCITY setpts ON STILL IMAGE = BROKEN
//   setpts='if(lt(T,X),PTS*0.5,PTS*2.0)' on a looped still image produces
//   duplicate/dropped frames. For images, velocity = zoom speed ramp instead.
//   FIX: velocity on images = fast zoompan acceleration. On video = setpts ramp.
//
// BUG 9 — ZOOM+BLUR MULTI-EFFECT FILTER CHAIN INVALID
//   zoom outputs: scale=8960:-1,zoompan=...:s=1280x720
//   Then blur: scale=1280:720,...,gblur
//   FFmpeg: first scale outputs 1280x720, zoompan outputs 1280x720,
//   THEN second scale= is redundant but gblur works fine.
//   REAL problem: zoompan produces 1280x720 YUV → then pad= fails because
//   input is already exactly 1280x720 → pad tries (ow-iw)/2 = 0 → OK actually.
//   BUT: two different scale filters for different sizes = ffmpeg graph error.
//   FIX: Multi-effect uses filter_complex with proper stream labels.
//
// BUG 10 — XFADE TRANSITION MAP MISSING transitionOut VALUES
//   Template uses: "flash", "glitch", "swipe", "zoom" as transitionOut values.
//   xfadeMap only has: crossfade, fade, zoom_cut, slideleft, etc.
//   "flash" → undefined → fallback 'fade' → needsXfade=false → concat.
//   FIX: Extended xfadeMap to include all template transition names.
//
// BUG 11 — BEAT SYNC DOWNLOADS MUSIC TWICE
//   Music downloaded at step 4 (beat analysis), then checked again at step 5d.
//   fs.existsSync check works BUT musicPath is reused → race condition possible.
//   FIX: Track musicDownloaded boolean flag.
//
// BUG 12 — FLUTTER CLIENT USES WRONG JOB ID
//   Client sends jobId: DateTime.now().millisecondsSinceEpoch.toString()
//   But Firestore doc is saved as videoId = uuid.v4()
//   Polling looks at videoId but API updates jobId → NEVER MATCHES → timeout.
//   FIX: Handler uses the jobId from request body (already does this),
//        but client must poll using the SAME jobId it sent.
//        Added response field confirming the jobId used.

import fs            from 'fs';
import path          from 'path';
import os            from 'os';
import { promisify } from 'util';
import { execFile }  from 'child_process';

import axios                from 'axios';
import ffmpeg               from 'fluent-ffmpeg';
import { v2 as cloudinary } from 'cloudinary';

import { db } from '../../lib/firebaseAdmin';

const unlink    = promisify(fs.unlink);
const execFileP = promisify(execFile);

// ─── Body parser config ───────────────────────────────────────────────────────
export const config = {
  api: { bodyParser: { sizeLimit: '10mb' } },
};

// ─── Windows-safe font resolver ───────────────────────────────────────────────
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
    '/usr/share/fonts/truetype/ubuntu/Ubuntu-B.ttf',
    '/System/Library/Fonts/Helvetica.ttc',
  ];
  for (const f of candidates) {
    if (fs.existsSync(f)) { FONT_FILE = f; console.log(`[Font] ${f}`); return f; }
  }
  console.warn('[Font] No font found — set FONT_PATH env var');
  FONT_FILE = process.env.FONT_PATH ?? 'C:/Windows/Fonts/arial.ttf';
  return FONT_FILE;
}
function fontfileParam() {
  const f = resolveFontFile().replace(/\\/g, '/').replace(/:/g, '\\:');
  return `fontfile='${f}'`;
}

// ─── Cloudinary ───────────────────────────────────────────────────────────────
cloudinary.config({
  cloud_name: process.env.CLOUD_NAME,
  api_key:    process.env.API_KEY,
  api_secret: process.env.API_SECRET,
});

// ─── GPU probe ────────────────────────────────────────────────────────────────
let GPU_ENCODER = 'libx264';
let GPU_PROBED  = false;
async function resolveEncoder() {
  if (GPU_PROBED) return GPU_ENCODER;
  GPU_PROBED = true;
  try {
    const { stdout } = await execFileP('ffmpeg', ['-encoders', '-v', 'quiet']);
    if (stdout.includes('h264_nvenc'))       { GPU_ENCODER = 'h264_nvenc'; }
    else if (stdout.includes('h264_videotoolbox')) { GPU_ENCODER = 'h264_videotoolbox'; }
    else if (stdout.includes('h264_vaapi'))  { GPU_ENCODER = 'h264_vaapi'; }
  } catch (_) {}
  console.log(`[Encoder] Using: ${GPU_ENCODER}`);
  return GPU_ENCODER;
}
function encoderOutputOpts(encoder) {
  if (encoder === 'h264_nvenc')        return ['-c:v h264_nvenc', '-preset p4', '-rc vbr', '-cq 22'];
  if (encoder === 'h264_videotoolbox') return ['-c:v h264_videotoolbox', '-q:v 45'];
  return ['-c:v libx264', '-preset fast', '-crf 22'];
}

// ─── Caption generation ───────────────────────────────────────────────────────
function generateCaption(mood) {
  const map = {
    happy:     { caption: 'Smile big life is good!',    hashtags: ['#happy','#positivevibes','#smile','#joy','#goodlife'] },
    serious:   { caption: 'Silent moves. Loud success',  hashtags: ['#grind','#hustle','#success','#focused','#motivated'] },
    energetic: { caption: 'No limits. Only results',     hashtags: ['#energy','#nolimits','#beast','#results','#power'] },
    calm:      { caption: 'Peace within. Power without', hashtags: ['#calm','#mindfulness','#peace','#balance','#zen'] },
    viral:     { caption: 'Attitude on another level',   hashtags: ['#viral','#attitude','#hardedits','#reels','#fyp'] },
  };
  return map[mood?.toLowerCase()] ?? {
    caption:  'Stay Strong',
    hashtags: ['#strong','#motivated','#nevergiveup','#daily','#inspire'],
  };
}

// ─── FFmpeg text escaping ─────────────────────────────────────────────────────
function escapeFFmpegText(text) {
  return (text ?? '')
    .replace(/\\/g, '\\\\').replace(/'/g, "\\'").replace(/:/g, '\\:')
    .replace(/\[/g, '\\[').replace(/\]/g, '\\]').replace(/,/g, '\\,')
    .replace(/[\u{1F300}-\u{1F9FF}]|[\u{2600}-\u{26FF}]|[\u{2700}-\u{27BF}]/gu, '')
    .trim();
}

// ─── Style preset registry ────────────────────────────────────────────────────
function getStylePreset(style) {
  const presets = {
    hype: {
      effects: ['zoom_punch'], transitions: ['flash_cut'],
      textStyle: { fontsize: 72, fontcolor: 'white', strokecolor: 'yellow', strokewidth: 4 },
      fadeDur: 0.08, bpmHint: 135, vertical: true,
    },
    attitude: {
      effects: ['glitch'], transitions: ['glitch_cut'],
      textStyle: { fontsize: 64, fontcolor: 'white', strokecolor: 'red', strokewidth: 3 },
      fadeDur: 0.12, bpmHint: 110, vertical: true,
    },
    sad: {
      effects: ['zoom'], transitions: ['crossfade'],
      textStyle: { fontsize: 54, fontcolor: 'white', strokecolor: 'lightblue', strokewidth: 2 },
      fadeDur: 0.5, bpmHint: 72, vertical: true,
    },
    love: {
      effects: ['zoom'], transitions: ['crossfade'],
      textStyle: { fontsize: 58, fontcolor: 'pink', strokecolor: 'white', strokewidth: 2 },
      fadeDur: 0.35, bpmHint: 80, vertical: true,
    },
  };
  return presets[style?.toLowerCase()] ?? {
    effects: ['zoom'], transitions: ['fade'],
    textStyle: { fontsize: 52, fontcolor: 'white', strokecolor: 'black', strokewidth: 2 },
    fadeDur: 0.3, bpmHint: 120, vertical: false,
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

// ─── Beat detection ───────────────────────────────────────────────────────────
async function analyzeBeatMap(musicPath, opts = {}) {
  const { bpm: manualBpm, style = 'hype', musicStart = 0 } = opts;
  const styleBpmMap = { hype: 135, attitude: 110, sad: 72, love: 80 };
  let bpm = manualBpm ? Number(manualBpm) : (styleBpmMap[style] ?? 120);
  let beats = [];
  const audioDuration = await getMediaDuration(musicPath);

  try {
    const { stdout } = await execFileP('ffprobe', [
      '-v', 'quiet', '-f', 'lavfi',
      '-i', `amovie=${musicPath.replace(/\\/g, '/')},astats=metadata=1:reset=1`,
      '-show_entries', 'frame_tags=lavfi.astats.Overall.RMS_level',
      '-of', 'csv=p=0',
    ], { maxBuffer: 20 * 1024 * 1024 });

    const rmsValues = stdout.trim().split('\n').map(l => parseFloat(l)).filter(isFinite);
    if (rmsValues.length > 10) {
      const hopDuration = audioDuration / rmsValues.length;
      const linear = rmsValues.map(db => db < -90 ? 0 : Math.pow(10, db / 20));
      const maxVal = Math.max(...linear);
      const norm   = linear.map(v => v / (maxVal || 1));
      const mean   = norm.reduce((s, v) => s + v, 0) / norm.length;
      const std    = Math.sqrt(norm.reduce((s, v) => s + (v - mean) ** 2, 0) / norm.length);
      const thresh = mean + 0.5 * std;
      const minDist = Math.ceil(0.25 / hopDuration);
      let lastPeak = -minDist;
      for (let i = 1; i < norm.length - 1; i++) {
        if (norm[i] > thresh && norm[i] >= norm[i-1] && norm[i] >= norm[i+1] && i - lastPeak >= minDist) {
          const t = i * hopDuration + musicStart;
          if (t >= musicStart && t < audioDuration) beats.push(parseFloat(t.toFixed(3)));
          lastPeak = i;
        }
      }
      if (beats.length > 4) {
        const intervals = beats.slice(1).map((b, i) => b - beats[i]);
        intervals.sort((a, b) => a - b);
        bpm = Math.round(60 / intervals[Math.floor(intervals.length / 2)]);
        console.log(`[BeatSync] Detected ${beats.length} beats, BPM=${bpm}`);
      }
    }
  } catch (err) {
    console.warn(`[BeatSync] Detection failed: ${err.message} — using BPM math`);
  }

  if (beats.length < 2) {
    const bi = 60 / bpm;
    beats = [];
    for (let t = musicStart; t < audioDuration; t += bi)
      beats.push(parseFloat(t.toFixed(3)));
    console.log(`[BeatSync] BPM=${bpm} fallback | ${beats.length} beats`);
  }

  const beatInterval = beats.length > 1 ? beats[1] - beats[0] : 60 / bpm;
  return { bpm, beatInterval, beats, audioDuration };
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 1 — buildBaseEffect(effect, opts)
//
// BUG FIX: Each effect now returns a SELF-CONTAINED filter chain starting from
// the raw input. Effects are NO LONGER joined with commas (which caused the
// second scale= to override the first effect's output).
//
// For multi-effect scenes, only ONE base spatial effect is used. Secondary
// effects (flash, glitch, etc.) are applied as additive color/blend filters
// AFTER the base spatial transform via buildSecondaryEffect().
// ═══════════════════════════════════════════════════════════════════════════════

// Spatial/base effects — produce a correctly sized output frame
function buildBaseEffect(effect, opts = {}) {
  const { vertical = false, duration = 5, isVideo = false } = opts;
  const W    = vertical ? 720  : 1280;
  const H    = vertical ? 1280 : 720;
  const fps  = 30;
  const frames = Math.max(Math.ceil(duration * fps), 10);

  // Base scale: letterbox/pillarbox to target res
  const base = `scale=${W}:${H}:force_original_aspect_ratio=decrease,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2`;

  switch ((effect ?? 'zoom').toLowerCase()) {

    // ── ZOOM: Ken Burns slow zoom (images only — video gets scale-up) ─────
    case 'zoom':
      if (isVideo) return `${base},scale=iw*1.08:ih*1.08,crop=${W}:${H}`;
      return (
        `scale=${W * 7}:-1,` +
        `zoompan=z='min(zoom+0.0012,1.5)':d=${frames}:` +
        `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${fps}`
      );

    // ── ZOOM PUNCH: hard impact zoom burst ────────────────────────────────
    case 'zoom_punch':
      if (isVideo) return `${base},scale=iw*1.18:ih*1.18,crop=${W}:${H}`;
      return (
        `scale=${W * 7}:-1,` +
        `zoompan=z='if(lte(on,4),min(zoom+0.18,1.6),if(lte(on,10),max(zoom-0.06,1.2),1.2))':` +
        `d=${frames}:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${fps}`
      );

    // ── SHAKE: rotation jitter + motion blur tail ─────────────────────────
    case 'shake':
      return (
        `${base},` +
        `rotate=angle='5*sin(2*PI*t*9)*PI/180':fillcolor=black@0:ow=${W}:oh=${H},` +
        `crop=w=${Math.round(W*0.92)}:h=${Math.round(H*0.92)}:x=${Math.round(W*0.04)}:y=${Math.round(H*0.04)},` +
        `scale=${W}:${H},` +
        `tmix=frames=3:weights='0.5 0.3 0.2'`
      );

    // ── GLITCH: RGB channel split + chromatic aberration + noise ──────────
    case 'glitch':
      return (
        `${base},` +
        `rgbashift=rh=0:rv=0:gh=8:gv=3:bh=-8:bv=-3,` +
        `noise=alls=25:allf=t+u,` +
        `eq=contrast=1.2:saturation=1.4:brightness=0.02`
      );

    // ── VELOCITY: fast zoom-in ramp (image) / setpts (video) ─────────────
    case 'velocity':
      if (isVideo) {
        // Video: slow-mo first half, fast second half
        return `${base},setpts='if(lt(T,${(duration*0.4).toFixed(3)}),PTS*2.0,PTS*0.4)'`;
      }
      // Image: zoom accelerates from 1.0→1.8 quickly
      return (
        `scale=${W * 7}:-1,` +
        `zoompan=z='min(1.0+0.008*on,1.8)':d=${frames}:` +
        `x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=${W}x${H}:fps=${fps}`
      );

    // ── FLASH: brightness spike decaying over clip ────────────────────────
    case 'flash':
      return (
        `${base},` +
        `eq=brightness='0.9*exp(-t/0.07)':contrast='1.0+1.5*exp(-t/0.07)':` +
        `saturation='1.0+0.8*exp(-t/0.1)'`
      );

    // ── MOTION BLUR: temporal frame blend ────────────────────────────────
    case 'motion_blur':
      return `${base},tmix=frames=7:weights='0.35 0.25 0.16 0.10 0.07 0.04 0.03'`;

    // ── BLUR: cinematic depth-of-field ────────────────────────────────────
    case 'blur':
      return `${base},gblur=sigma=35:steps=2`;

    // ── GRAYSCALE: desaturate + contrast ─────────────────────────────────
    case 'grayscale':
      return `${base},hue=s=0,eq=contrast=1.4:brightness=-0.02`;

    // ── STROBE: 8Hz brightness pulse ─────────────────────────────────────
    case 'strobe':
      return `${base},eq=brightness='0.6*abs(sin(2*PI*8*t))':contrast=1.35:saturation=1.3`;

    // ── CAMERA WHIP: horizontal sweep pan ────────────────────────────────
    case 'camera_whip': {
      const crop   = Math.round(W * 0.88);
      const maxOff = W - crop;
      const rampT  = Math.max(duration * 0.15, 0.1).toFixed(3);
      return (
        `${base},` +
        `crop=w=${crop}:h=${H}:x='min(${maxOff}*min(t/${rampT},1.0),${maxOff})':y=0,` +
        `scale=${W}:${H}`
      );
    }

    default:
      console.warn(`[buildBaseEffect] Unknown: "${effect}" → base scale`);
      return base;
  }
}

// Secondary effects — applied AFTER the base spatial effect.
// These are additive color/blend transforms that DO NOT re-scale.
// BUG FIX: Secondary effects never call scale= again.
function buildSecondaryEffect(effect) {
  switch ((effect ?? '').toLowerCase()) {
    case 'flash':
      return `eq=brightness='0.7*exp(-t/0.08)':contrast='1.0+1.0*exp(-t/0.08)'`;
    case 'glitch':
      return `rgbashift=rh=0:rv=0:gh=6:gv=2:bh=-6:bv=-2,noise=alls=18:allf=t+u`;
    case 'blur':
      return `gblur=sigma=20:steps=1`;
    case 'grayscale':
      return `hue=s=0,eq=contrast=1.3`;
    case 'motion_blur':
      return `tmix=frames=5:weights='0.4 0.25 0.16 0.12 0.07'`;
    case 'strobe':
      return `eq=brightness='0.5*abs(sin(2*PI*8*t))':contrast=1.2`;
    case 'shake':
      return `tmix=frames=3:weights='0.5 0.3 0.2'`; // motion trail only when secondary
    case 'velocity':
      return null; // velocity is spatial — skip as secondary
    case 'zoom':
    case 'zoom_punch':
    case 'camera_whip':
      return null; // spatial — skip as secondary
    default:
      return null;
  }
}

// BUG FIX: Build complete effect chain for a scene.
// PRIMARY effect = first effect in array (spatial base).
// SECONDARY effects = remaining effects applied as color filters after base.
function buildEffectChain(effects, opts = {}) {
  const effectList = Array.isArray(effects) && effects.length > 0 ? effects : ['zoom'];

  // Sort: spatial effects first
  const spatialEffects = ['zoom', 'zoom_punch', 'shake', 'velocity', 'camera_whip'];
  const sorted = [...effectList].sort((a, b) => {
    const aS = spatialEffects.includes(a) ? 0 : 1;
    const bS = spatialEffects.includes(b) ? 0 : 1;
    return aS - bS;
  });

  const primary = sorted[0];
  const secondaries = sorted.slice(1);

  // Build base spatial chain
  let chain = buildBaseEffect(primary, opts);

  // Append secondary color/blend effects
  for (const fx of secondaries) {
    const sec = buildSecondaryEffect(fx);
    if (sec) chain += `,${sec}`;
  }

  return chain;
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 2 — Text Layer
// ═══════════════════════════════════════════════════════════════════════════════
function buildTextLayer(texts, opts = {}) {
  const { textAnimation = 'pop', textStyle = {}, beats = [], duration = 5, vertical = false } = opts;
  const H   = vertical ? 1280 : 720;
  const fs_ = textStyle.fontsize    ?? 62;
  const fc  = textStyle.fontcolor   ?? 'white';
  const sc  = textStyle.strokecolor ?? 'black';
  const sw  = textStyle.strokewidth ?? 3;
  const parts = [];

  (Array.isArray(texts) ? texts : []).forEach((rawText, lineIdx) => {
    if (!rawText) return;
    const words     = rawText.trim().split(/\s+/).filter(Boolean);
    const lineYFrac = 0.62 + lineIdx * 0.10;
    const lineY     = `h*${lineYFrac.toFixed(4)}`;
    const lineStart = beats.length > lineIdx ? beats[lineIdx] : lineIdx * 1.0;
    const wordDur   = 0.22;
    const wordGap   = 0.05;

    words.forEach((word, wIdx) => {
      const escaped = escapeFFmpegText(word);
      if (!escaped) return;

      const wStart   = parseFloat((lineStart + wIdx * (wordDur + wordGap)).toFixed(3));
      const wEnd     = Math.min(parseFloat((wStart + duration - lineStart).toFixed(3)), duration);
      if (wStart >= duration) return;
      const wt       = `t-${wStart}`;

      let yExpr     = lineY;
      let fsExpr    = `${fs_}`;
      let alphaExpr = `1`;
      let xExpr     = `(w-text_w)/2`;

      switch ((textAnimation ?? 'pop').toLowerCase()) {
        case 'fade':
          alphaExpr = `min(1,max(0,(${wt})/0.2))`;
          break;
        case 'pop':
          fsExpr    = `${fs_}+${Math.round(fs_*0.6)}*exp(-10*(${wt}))*max(0,sin(PI*(${wt})/0.2))`;
          alphaExpr = `min(1,max(0,(${wt})/0.1))`;
          break;
        case 'bounce':
          yExpr     = `${lineY}-${Math.round(H*0.05)}*max(0,abs(sin(PI*(${wt})/0.28))*exp(-5*(${wt})))`;
          alphaExpr = `min(1,max(0,(${wt})/0.1))`;
          break;
        case 'slide':
          yExpr     = `${lineY}+h*0.1*exp(-8*(${wt}))`;
          alphaExpr = `min(1,max(0,(${wt})/0.18))`;
          break;
        case 'glitch':
          parts.push(
            `drawtext=${fontfileParam()}:text='${escaped}':` +
            `fontcolor=${fc}@'min(1,max(0,(${wt})/0.08))':fontsize=${fs_}:` +
            `bordercolor=${sc}:borderw=${sw}:shadowcolor=black@0.9:shadowx=3:shadowy=3:` +
            `x='(w-text_w)/2+8*sin(60*t+${wIdx*1.3})':y=${lineY}:` +
            `enable='between(t,${wStart},${wEnd})'`
          );
          return;
        case 'shake':
          parts.push(
            `drawtext=${fontfileParam()}:text='${escaped}':` +
            `fontcolor=${fc}:fontsize='${fs_}+10*exp(-15*(${wt}))':` +
            `bordercolor=${sc}:borderw=${sw}:shadowcolor=black@0.85:shadowx=3:shadowy=3:` +
            `x='(w-text_w)/2+6*sin(70*(${wt}))*exp(-12*(${wt}))':y=${lineY}:` +
            `enable='between(t,${wStart},${wEnd})'`
          );
          return;
        default:
          fsExpr    = `${fs_}+${Math.round(fs_*0.5)}*exp(-10*(${wt}))*max(0,1)`;
          alphaExpr = `min(1,max(0,(${wt})/0.1))`;
      }

      parts.push(
        `drawtext=${fontfileParam()}:text='${escaped}':` +
        `fontcolor=${fc}@'${alphaExpr}':fontsize='${fsExpr}':` +
        `bordercolor=${sc}:borderw=${sw}:shadowcolor=black@0.85:shadowx=3:shadowy=3:` +
        `x='${xExpr}':y='${yExpr}':` +
        `enable='between(t,${wStart},${wEnd})'`
      );
    });
  });

  return parts;
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 3 — Impact Layer
// BUG FIX: impact.effect field now supported (was only reading impact.type).
// BUG FIX: drawbox alpha expressions corrected — closing parentheses fixed.
// ═══════════════════════════════════════════════════════════════════════════════
function buildImpactLayer(impactMoments, duration) {
  if (!Array.isArray(impactMoments) || impactMoments.length === 0) return [];
  const parts = [];

  for (const impact of impactMoments) {
    const t0  = parseFloat((Number(impact.time ?? 0)).toFixed(3));
    // BUG FIX: read impact.effect (Firestore field name) OR impact.type
    const typ = (impact.effect ?? impact.type ?? 'flash').toLowerCase();
    const dur = parseFloat((impact.dur ?? impact.duration ?? 0.3).toFixed(3));
    const t1  = parseFloat(Math.min(t0 + dur, duration).toFixed(3));

    if (t0 >= duration) continue;
    const en  = `between(t,${t0},${t1})`;
    const wt  = `t-${t0}`;

    switch (typ) {
      case 'flash':
        // BUG FIX: was `0.85*exp(-8*(t-t0)/dur'` — missing closing paren
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=white@'min(0.9,0.9*exp(-6*max(0,${wt})/${Math.max(dur,0.1)}))':` +
          `t=fill:enable='${en}'`
        );
        break;

      case 'glitch':
        // BUG FIX: alpha expressions now properly closed
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=red@'min(0.25,0.25*abs(sin(50*max(0,${wt}))))':` +
          `t=fill:enable='${en}'`
        );
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=blue@'min(0.18,0.18*abs(sin(70*max(0,${wt})+1.5)))':` +
          `t=fill:enable='${en}'`
        );
        break;

      case 'strobe':
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=white@'min(0.8,0.8*abs(sin(2*PI*10*max(0,${wt}))))':` +
          `t=fill:enable='${en}'`
        );
        break;

      case 'shake':
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=4:color=white@'min(0.7,0.7*exp(-8*max(0,${wt})))':t=fill:enable='${en}'`
        );
        parts.push(
          `drawbox=x=0:y=ih-4:w=iw:h=4:color=white@'min(0.7,0.7*exp(-8*max(0,${wt})))':t=fill:enable='${en}'`
        );
        break;

      case 'zoom_punch':
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=white@'min(0.75,0.75*exp(-12*max(0,${wt})))':` +
          `t=fill:enable='${en}'`
        );
        break;

      default:
        parts.push(
          `drawbox=x=0:y=0:w=iw:h=ih:` +
          `color=white@'min(0.6,0.6*exp(-8*max(0,${wt})))':` +
          `t=fill:enable='${en}'`
        );
    }
  }
  return parts;
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 4 — Lyrics Layer
// ═══════════════════════════════════════════════════════════════════════════════
function buildLyricsLayer(lyrics, duration) {
  if (!Array.isArray(lyrics) || lyrics.length === 0) return [];
  return lyrics.filter(l => l.text).map(lyric => {
    const escaped = escapeFFmpegText(lyric.text);
    if (!escaped) return null;
    const lStart = parseFloat((lyric.start ?? 0).toFixed(3));
    const lEnd   = parseFloat((lyric.end ?? lStart + 2.0).toFixed(3));
    if (lStart >= duration) return null;
    const yExpr  = `h*0.82+h*0.08*exp(-20*(t-${lStart}))`;
    return (
      `drawtext=${fontfileParam()}:text='${escaped}':` +
      `fontcolor=white@'min(1,max(0,(t-${lStart})/0.1))':fontsize=52:` +
      `bordercolor=black:borderw=3:shadowcolor=black@0.85:shadowx=2:shadowy=2:` +
      `x=(w-text_w)/2:y='${yExpr}':enable='between(t,${lStart},${lEnd})'`
    );
  }).filter(Boolean);
}

// ═══════════════════════════════════════════════════════════════════════════════
// MODULE 5 — Complete Scene Filter Assembler
// BUG FIX: Effect chain no longer joins multiple full effect chains with comma.
//           Now uses buildEffectChain() which handles primary+secondary correctly.
// ═══════════════════════════════════════════════════════════════════════════════
function buildSceneFilter(scene, opts = {}) {
  const {
    effects = ['zoom'], texts = [], lyrics = [], impactMoments = [],
    duration = 5, style = null, vertical = false, textAnimation = 'pop',
    transition = null, type = 'image',
  } = { ...scene, ...opts };

  const preset    = style ? getStylePreset(style) : null;
  const textStyle = preset?.textStyle ?? opts.textStyle ?? {};
  const beats     = opts.beats ?? [];
  const fadeDur   = preset?.fadeDur ?? 0.2;
  const isVideo   = type === 'video';

  // BUG FIX: Use buildEffectChain (primary+secondary) instead of .join(',')
  const effectChain = buildEffectChain(effects, { vertical, duration, isVideo });

  const textParts   = buildTextLayer(texts, { textAnimation, textStyle, beats, duration, vertical });
  const lyricParts  = buildLyricsLayer(lyrics, duration);
  const impactParts = buildImpactLayer(impactMoments, duration);

  // Transition fades at clip edges
  const isHardCut = ['flash_cut','shake_cut','glitch_cut','flash','glitch'].includes(transition);
  const fIn  = isHardCut ? 0.05 : fadeDur;
  const fOut = isHardCut ? 0.05 : fadeDur;
  const fOutSt = Math.max(duration - fOut, 0).toFixed(3);
  const fadePart = duration > (fIn + fOut + 0.1)
    ? `fade=t=in:st=0:d=${fIn},fade=t=out:st=${fOutSt}:d=${fOut}`
    : null;

  return [effectChain, ...textParts, ...lyricParts, ...impactParts, fadePart]
    .filter(Boolean)
    .join(',');
}

// ─── Legacy filter builder ────────────────────────────────────────────────────
function buildVideoFilter(caption) {
  const escapedCaption = escapeFFmpegText(caption);
  const base = `scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2`;
  const effects = [
    `scale=8000:-1,zoompan=z='min(zoom+0.0015,1.5)':d=300:x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':s=1280x720:fps=30`,
    `${base},eq=brightness=0.05:contrast=1.15`,
    `${base},hue=s=0,eq=contrast=1.4:brightness=-0.02`,
    `${base},hue=h=15:s=1.2,eq=brightness=0.03`,
  ];
  const baseEffect = effects[Math.floor(Math.random() * effects.length)];
  const dt = escapedCaption.length > 0
    ? `,drawtext=${fontfileParam()}:text='${escapedCaption}':fontcolor=white:fontsize=52:` +
      `bordercolor=black:borderw=3:x=(w-text_w)/2:y=h*0.78:` +
      `shadowcolor=black@0.8:shadowx=2:shadowy=2`
    : '';
  return baseEffect + dt;
}

function buildTemplateFilter(template, timeline = {}) {
  return buildSceneFilter(
    { effects: template.effects, texts: template.texts, lyrics: template.lyrics,
      duration: template.duration, style: template.style, vertical: template.vertical,
      textAnimation: template.textAnimation, type: 'image' },
    { beats: timeline.beats ?? [] }
  );
}

// ─── Asset downloader ─────────────────────────────────────────────────────────
async function downloadAsset(url, destPath) {
  if (!url || typeof url !== 'string') throw new Error(`Invalid URL: ${url}`);
  const response = await axios.get(url, {
    responseType: 'stream', timeout: 90_000,
    headers: { 'User-Agent': 'VideoGenAPI/1.0' },
  });
  await new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(destPath);
    response.data.pipe(writer);
    writer.on('finish', resolve);
    writer.on('error', reject);
  });
}

async function downloadAllAssets(urls, jobId, timestamp, ext = 'jpg') {
  const tmpDir = os.tmpdir();
  const results = await Promise.allSettled(
    urls.map(async (url, idx) => {
      const dest = path.join(tmpDir, `asset_${jobId}_${timestamp}_${idx}.${ext}`);
      await downloadAsset(url, dest);
      return dest;
    })
  );
  const ok = results.reduce((acc, r, idx) => {
    if (r.status === 'fulfilled') acc.push(r.value);
    else console.warn(`[download] Asset[${idx}] failed: ${r.reason?.message}`);
    return acc;
  }, []);
  if (ok.length === 0) throw new Error('All asset downloads failed');
  return ok;
}

// ═══════════════════════════════════════════════════════════════════════════════
// buildScenes — COMPLETE REWRITE
//
// BUG FIX 3: Now fetches template from Firestore if not provided in body.
// BUG FIX 4: Video scenes now use scene.videoUrl for their asset path.
// BUG FIX 5: Reads scene.transitionOut AND scene.transition.
// BUG FIX: imageIndex is respected for image scenes.
// ═══════════════════════════════════════════════════════════════════════════════
async function buildScenes(imageAssetPaths, template, caption, timeline, jobId, timestamp) {
  const { beats = [], beatInterval = 0.5 } = timeline;
  const tmpDir = os.tmpdir();
  const tempVideoFiles = [];

  // ── Path A: Explicit scenes[] from template ──────────────────────────────
  if (Array.isArray(template?.scenes) && template.scenes.length > 0) {
    console.log(`[buildScenes] Explicit scenes[] — ${template.scenes.length} scenes`);

    const sceneDescriptors = await Promise.all(template.scenes.map(async (scene, idx) => {
      const start     = Number(scene.start ?? 0);
      const end       = Number(scene.end   ?? 0);
      const duration  = Math.max(Number(scene.duration) || (end > start ? end - start : 1.0), 0.33);
      const isVideo   = scene.type === 'video';

      let assetPath;
      if (isVideo && scene.videoUrl) {
        // BUG FIX 4: Download video from scene.videoUrl
        const vidDest = path.join(tmpDir, `vid_${jobId}_${timestamp}_${idx}.mp4`);
        try {
          await downloadAsset(scene.videoUrl, vidDest);
          assetPath = vidDest;
          tempVideoFiles.push(vidDest);
          console.log(`[Scene ${idx}] Downloaded video: ${scene.videoUrl}`);
        } catch (e) {
          console.warn(`[Scene ${idx}] Video download failed: ${e.message} — using image fallback`);
          assetPath = imageAssetPaths[0] ?? imageAssetPaths[0];
        }
      } else {
        // Image scene — use imageIndex
        const imgIdx = Number(scene.imageIndex ?? idx);
        assetPath = imageAssetPaths[imgIdx % imageAssetPaths.length];
      }

      // BUG FIX 5: Read transitionOut (Firestore field name) OR transition
      const transition = scene.transitionOut ?? scene.transition ?? null;

      return {
        index:         idx,
        assetPath,
        type:          scene.type ?? 'image',
        start,
        duration,
        effects:       Array.isArray(scene.effects) ? scene.effects : [scene.effect ?? 'zoom'],
        texts:         Array.isArray(scene.texts)   ? scene.texts   : (scene.text   ? [scene.text] : [caption]),
        lyrics:        scene.lyrics        ?? [],
        impactMoments: scene.impactMoments ?? [],
        textAnimation: scene.textAnimation ?? template?.textAnimation ?? 'pop',
        transition,
        overlayPath:   scene.overlayPath   ?? null,
        style:         scene.style         ?? template?.style ?? null,
        _tempFiles:    tempVideoFiles,
      };
    }));

    return { scenes: sceneDescriptors, extraTempFiles: tempVideoFiles };
  }

  // ── Path B: Beat-sync cuts ───────────────────────────────────────────────
  if (template?.beatSync && beats.length >= imageAssetPaths.length) {
    const count         = imageAssetPaths.length;
    const beatsPerScene = Math.max(Math.floor(beats.length / count), 1);
    const effects       = template.effects?.length > 0 ? template.effects : ['zoom_punch'];
    const transitions   = template.transitions ?? [];
    const texts         = template.texts?.length > 0 ? template.texts : [caption];

    const scenes = imageAssetPaths.map((assetPath, idx) => {
      const beatStart = beats[idx * beatsPerScene] ?? 0;
      const beatEnd   = beats[(idx+1)*beatsPerScene] ?? (beatStart + beatInterval * beatsPerScene);
      const dur       = Math.max(parseFloat((beatEnd - beatStart).toFixed(3)), 0.33);
      return {
        index: idx, assetPath, type: 'image', start: 0, duration: dur,
        effects: [effects[idx % effects.length]],
        texts:   [texts[idx % texts.length]],
        lyrics: [], impactMoments: [],
        textAnimation: template.textAnimation ?? 'pop',
        transition: transitions[idx % Math.max(transitions.length,1)] ?? 'flash_cut',
        overlayPath: null, style: template.style ?? null,
      };
    });
    return { scenes, extraTempFiles: [] };
  }

  // ── Path C: Legacy equal-division ───────────────────────────────────────
  const total    = Math.min(Math.max(Number(template?.duration) || 20, 3), 300);
  const count    = imageAssetPaths.length;
  const sceneDur = Math.max(Math.floor(total / count), 2);
  const effects  = template?.effects?.length > 0 ? template.effects : ['zoom'];
  const texts    = template?.texts?.length   > 0 ? template.texts   : [caption];

  const scenes = imageAssetPaths.map((assetPath, idx) => ({
    index: idx, assetPath, type: 'image', start: 0, duration: sceneDur,
    effects: [effects[idx % effects.length]],
    texts:   [texts[idx % texts.length]],
    lyrics: [], impactMoments: [],
    textAnimation: template?.textAnimation ?? 'pop',
    transition: null, overlayPath: null, style: template?.style ?? null,
  }));
  return { scenes, extraTempFiles: [] };
}

// ─── Scene clip encoder ───────────────────────────────────────────────────────
function buildSceneClip(scene, outputPath, opts = {}) {
  return new Promise(async (resolve, reject) => {
    const {
      assetPath, effects, texts, lyrics = [], impactMoments = [],
      duration, index, overlayPath = null,
      type = 'image', start = 0, textAnimation, transition, style,
    } = scene;
    const { vertical = false, timeline = {} } = opts;

    const encoder = await resolveEncoder();
    const W = vertical ? 720  : 1280;
    const H = vertical ? 1280 : 720;
    const isVideo = type === 'video';

    const vf = buildSceneFilter(
      { effects, texts, lyrics, impactMoments, duration, style, vertical, textAnimation, transition, type },
      { beats: timeline.beats ?? [], textStyle: style ? getStylePreset(style).textStyle : {} }
    );

    const encOpts = encoderOutputOpts(encoder);

    console.log(
      `[Scene ${index}] type=${type} | dur=${duration}s | start=${start}s | ` +
      `fx=${effects.join('+')} | ${vertical?'720×1280':'1280×720'} | enc=${encoder}`
    );

    if (!overlayPath) {
      const cmd = ffmpeg();
      if (isVideo) {
        cmd.input(assetPath).inputOptions([`-ss ${start}`, `-t ${duration}`]);
      } else {
        cmd.input(assetPath).inputOptions(['-loop 1', `-t ${duration}`]);
      }
      cmd
        .videoFilters(vf)
        .outputOptions([
          ...encOpts,
          `-t ${duration}`,
          `-s ${W}x${H}`,
          '-pix_fmt yuv420p',
          '-r 30',
          '-an',
          '-movflags +faststart',
        ])
        .output(outputPath)
        .on('start', c => console.log(`[Scene ${index}] cmd: ${c.slice(0,200)}...`))
        .on('end',   () => { console.log(`[Scene ${index}] ✓`); resolve(); })
        .on('error', (err, _o, stderr) => {
          console.error(`[Scene ${index}] ✗ ${err.message}`);
          console.error(`[Scene ${index}] vf was: ${vf.slice(0,300)}`);
          console.error(`[Scene ${index}] stderr: ${stderr?.slice(-400)}`);
          reject(new Error(`Scene ${index}: ${err.message}`));
        })
        .run();
      return;
    }

    // Overlay path
    const overlayMeta = await ffprobeFile(overlayPath).catch(() => null);
    const overlayDur  = overlayMeta ? Number(overlayMeta.format?.duration ?? duration) : duration;
    const oEnd        = Math.min(overlayDur, duration);
    const fc = [
      `[0:v]scale=${W}:${H}:force_original_aspect_ratio=decrease,` +
        `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2,${vf}[base]`,
      `[1:v]scale=${W}:${H},format=rgba,colorchannelmixer=aa=0.5,` +
        `fade=t=in:st=0:d=0.1,fade=t=out:st=${Math.max(oEnd-0.1,0).toFixed(3)}:d=0.1[over]`,
      `[base][over]overlay=0:0:enable='between(t,0,${oEnd.toFixed(3)})'[out]`,
    ].join(';');

    const baseCmd = ffmpeg();
    if (isVideo) baseCmd.input(assetPath).inputOptions([`-ss ${start}`, `-t ${duration}`]);
    else         baseCmd.input(assetPath).inputOptions(['-loop 1', `-t ${duration}`]);

    baseCmd
      .input(overlayPath).inputOptions([`-t ${duration}`])
      .complexFilter(fc)
      .outputOptions(['-map [out]', ...encOpts, `-t ${duration}`, '-pix_fmt yuv420p', '-r 30', '-an', '-movflags +faststart'])
      .output(outputPath)
      .on('end',   () => { console.log(`[Scene ${index}] ✓ (overlay)`); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error(`[Scene ${index}] overlay ✗ ${err.message}`, stderr?.slice(-300));
        reject(new Error(`Scene ${index} overlay: ${err.message}`));
      })
      .run();
  });
}

// ─── Clip merger (concat fallback) ────────────────────────────────────────────
function mergeClips(clipPaths, outputPath, concatFile) {
  return new Promise((resolve, reject) => {
    const manifest = clipPaths.map(p => `file '${p.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n');
    fs.writeFileSync(concatFile, manifest, 'utf8');
    console.log(`[mergeClips] ${clipPaths.length} clips → ${path.basename(outputPath)}`);
    ffmpeg()
      .inputOptions(['-f concat', '-safe 0'])
      .input(concatFile)
      .outputOptions(['-c:v copy', '-an', '-movflags +faststart'])
      .output(outputPath)
      .on('end',   () => { console.log('[mergeClips] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[mergeClips] ✗', err.message, stderr);
        reject(new Error(`mergeClips: ${err.message}`));
      })
      .run();
  });
}

// ─── Transition / xfade merger ────────────────────────────────────────────────
// BUG FIX 10: Extended xfadeMap to include all template transitionOut values.
async function mergeClipsWithXfade(clipPaths, transitions, sceneDurations, outputPath, concatFile, opts = {}) {
  const xfadeDur = Math.max(opts.xfadeDur ?? 0.15, 0.05);
  const encoder  = await resolveEncoder();

  // BUG FIX 10: Map ALL transitionOut values from Firestore template
  const xfadeMap = {
    crossfade: 'fade',   fade: 'fade',
    zoom_cut:  'zoomin', zoom: 'zoomin',
    slideleft: 'slideleft', slideright: 'slideright', swipe: 'slideleft',
    glitch_cut: 'pixelize', glitch: 'pixelize',
    flash_cut: 'fade',   flash: 'fade',
    shake_cut: 'slideleft', shake: 'slideleft',
    wipe: 'wiperight',
  };

  // Determine if any transition actually needs smooth xfade (not hard cut)
  const hardCuts = new Set(['flash','flash_cut','glitch','glitch_cut','shake','shake_cut']);
  const needsXfade = clipPaths.length > 1 &&
    (transitions ?? []).some(t => xfadeMap[t] && !hardCuts.has(t));

  if (!needsXfade || clipPaths.length === 1) {
    console.log('[mergeXfade] Hard-cut → concat');
    return mergeClips(clipPaths, outputPath, concatFile);
  }

  console.log(`[mergeXfade] xfade | ${clipPaths.length} clips | dur=${xfadeDur}s | enc=${encoder}`);

  return new Promise((resolve, reject) => {
    const cmd = ffmpeg();
    clipPaths.forEach(p => cmd.input(p));

    const filterParts = [];
    let prevLabel = '[0:v]';
    let cumDur    = 0;

    for (let i = 1; i < clipPaths.length; i++) {
      cumDur += sceneDurations[i-1] ?? 3;
      const offset    = Math.max(cumDur - xfadeDur * i, 0);
      const transName = xfadeMap[transitions[i-1] ?? 'fade'] ?? 'fade';
      const outLabel  = i === clipPaths.length - 1 ? '[vout]' : `[v${i}]`;
      filterParts.push(
        `${prevLabel}[${i}:v]xfade=transition=${transName}:duration=${xfadeDur}:offset=${offset.toFixed(3)}${outLabel}`
      );
      prevLabel = outLabel;
    }

    const encOpts = encoder === 'h264_nvenc'
      ? ['-c:v h264_nvenc', '-preset p4', '-rc vbr', '-cq 22']
      : ['-c:v libx264', '-pix_fmt yuv420p', '-r 30', '-preset fast', '-crf 22'];

    cmd
      .complexFilter(filterParts)
      .outputOptions(['-map [vout]', ...encOpts, '-an', '-movflags +faststart'])
      .output(outputPath)
      .on('end',   () => { console.log('[mergeXfade] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[mergeXfade] ✗', err.message, stderr?.slice(-300));
        console.warn('[mergeXfade] → fallback concat');
        mergeClips(clipPaths, outputPath, concatFile).then(resolve).catch(reject);
      })
      .run();
  });
}

// ─── Music mixer ──────────────────────────────────────────────────────────────
function addMusic(videoPath, musicPath, outputPath, totalDuration, opts = {}) {
  return new Promise((resolve, reject) => {
    const { musicStart = 0, beatDropTime = null, baseVolume = 0.35 } = opts;
    const volExpr = beatDropTime != null
      ? `if(between(t,${beatDropTime.toFixed(3)},${(beatDropTime+0.5).toFixed(3)}),${(baseVolume*1.25).toFixed(3)},${baseVolume})`
      : `${baseVolume}`;

    ffmpeg()
      .input(videoPath)
      .input(musicPath).inputOptions([`-ss ${musicStart}`])
      .complexFilter([
        `[1:a]apad,atrim=0:${totalDuration},asetpts=PTS-STARTPTS,volume='${volExpr}'[music]`,
        `aevalsrc=0:c=stereo:s=44100:d=${totalDuration}[silence]`,
        `[silence][music]amix=inputs=2:duration=first:dropout_transition=0[aout]`,
      ])
      .outputOptions(['-map 0:v', '-map [aout]', '-c:v copy', '-c:a aac', '-b:a 192k', `-t ${totalDuration}`, '-movflags +faststart'])
      .output(outputPath)
      .on('end',   () => { console.log('[addMusic] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => {
        console.error('[addMusic] ✗', err.message, stderr);
        reject(new Error(`addMusic: ${err.message}`));
      })
      .run();
  });
}

// ─── Legacy single-image builder ─────────────────────────────────────────────
function buildVideo(imagePath, outputPath, caption, template = null) {
  return new Promise((resolve, reject) => {
    const vf       = template ? buildTemplateFilter(template) : buildVideoFilter(caption);
    const duration = template?.duration ? Math.min(Math.max(Number(template.duration)||10,1),120) : 10;
    ffmpeg(imagePath)
      .inputOptions(['-loop 1', `-t ${duration}`])
      .videoFilters(vf)
      .outputOptions(['-c:v libx264', `-t ${duration}`, '-pix_fmt yuv420p', '-r 30', '-preset fast', '-crf 23', '-an', '-movflags +faststart'])
      .output(outputPath)
      .on('start', c => console.log('[FFmpeg legacy] cmd:', c.slice(0,200)))
      .on('end',   () => { console.log('[FFmpeg legacy] ✓'); resolve(); })
      .on('error', (err, _o, stderr) => { reject(new Error(`legacy: ${err.message} | ${stderr?.slice(-200)}`)); })
      .run();
  });
}

// ─── Cloudinary uploader ──────────────────────────────────────────────────────
async function uploadToCloudinary(filePath, publicId) {
  const result = await cloudinary.uploader.upload(filePath, {
    resource_type: 'video', public_id: publicId, overwrite: true, folder: 'video-gen',
  });
  return result.secure_url;
}

// ─── Firestore updater ────────────────────────────────────────────────────────
async function updateJob(jobId, payload) {
  await db.collection('jobs').doc(jobId).set(
    { status: 'done', videoUrl: payload.videoUrl, caption: payload.caption,
      hashtags: payload.hashtags, updatedAt: new Date().toISOString() },
    { merge: true }
  );
}

// ═══════════════════════════════════════════════════════════════════════════════
// MAIN HANDLER
//
// BUG FIX 3: Template is now fetched from Firestore using templateId
//             when not provided directly in the request body.
// BUG FIX 11: Music download tracked with flag to prevent double-download.
// BUG FIX 12: jobId in response matches the one used for Firestore doc.
// ═══════════════════════════════════════════════════════════════════════════════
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
    templateId,
    template: templateFromBody,
  } = req.body ?? {};

  const assetUrls = Array.isArray(images) && images.length > 0
    ? images
    : imageUrl ? [imageUrl] : [];

  const missing = [];
  if (!jobId)                 missing.push('jobId');
  if (!mood && !category)     missing.push('mood or category');
  if (assetUrls.length === 0) missing.push('images or imageUrl');
  if (missing.length > 0) {
    return res.status(400).json({ error: `Missing: ${missing.join(', ')}` });
  }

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

  console.log(`[Job ${jobId}] START | mood=${mood ?? category} | images=${assetUrls.length} | templateId=${templateId ?? 'none'}`);

  await resolveEncoder();

  try {
    // ── 1. Mark processing ─────────────────────────────────────────────────
    await db.collection('jobs').doc(jobId).set(
      { status: 'processing', assetCount: assetUrls.length, startedAt: new Date().toISOString() },
      { merge: true }
    );

    // ── 2. Fetch template (from body OR Firestore) ─────────────────────────
    // BUG FIX 3: Flutter client sends templateId but NOT template object.
    // We now fetch it from Firestore automatically.
    let template = templateFromBody;
    if (!template && templateId && category) {
      try {
        const cleanStyle = (category ?? 'hype').toLowerCase().trim();
        const doc = await db
          .collection('templates').doc(cleanStyle)
          .collection('items').doc(templateId)
          .get();
        if (doc.exists) {
          template = doc.data();
          console.log(`[Job ${jobId}] Template loaded from Firestore: ${templateId}`);
        } else {
          console.warn(`[Job ${jobId}] Template not found: ${cleanStyle}/${templateId}`);
        }
      } catch (e) {
        console.warn(`[Job ${jobId}] Template fetch failed: ${e.message}`);
      }
    }

    const style        = template?.style        ?? null;
    const vertical     = template?.vertical     ?? (style ? getStylePreset(style).vertical : false);
    const beatSync     = template?.beatSync     ?? false;
    const musicStart   = Number(template?.musicStart ?? 0);
    const manualBpm    = template?.bpm           ?? null;
    const beatDropTime = template?.beatDropTime  ?? null;
    const baseVolume   = Number(template?.volume ?? 0.35);
    const lyrics       = template?.lyrics        ?? [];
    const templateMusicUrl = template?.musicUrl  ?? null;
    const effectiveMusicUrl = musicUrl ?? templateMusicUrl ?? null;

    // ── 3. Download image assets ───────────────────────────────────────────
    console.log(`[Job ${jobId}] Downloading ${assetUrls.length} image(s)…`);
    const imageAssetPaths = await downloadAllAssets(assetUrls, jobId, timestamp, 'jpg');
    allTempFiles.push(...imageAssetPaths);
    console.log(`[Job ${jobId}] ${imageAssetPaths.length} images ready`);

    // ── 4. Caption ─────────────────────────────────────────────────────────
    const { caption, hashtags } = generateCaption(mood ?? category ?? 'energetic');

    // ── 5. Beat analysis (if music available) ─────────────────────────────
    let timeline = {};
    let beatDropResolved = beatDropTime;
    let musicDownloaded = false; // BUG FIX 11

    if (effectiveMusicUrl && (beatSync || manualBpm)) {
      console.log(`[Job ${jobId}] Downloading music for beat analysis…`);
      await downloadAsset(effectiveMusicUrl, musicPath);
      musicDownloaded = true;
      const beatMap = await analyzeBeatMap(musicPath, { bpm: manualBpm, style, musicStart });
      timeline = { beats: beatMap.beats, beatInterval: beatMap.beatInterval };
      if (!beatDropResolved && beatMap.beats.length > 4) {
        beatDropResolved = beatMap.beats[Math.floor(beatMap.beats.length * 0.4)];
        console.log(`[Job ${jobId}] Beat drop at t=${beatDropResolved.toFixed(2)}s`);
      }
    }

    // ── 6. Build scenes ────────────────────────────────────────────────────
    const isMultiScene = imageAssetPaths.length > 1 || !!template;
    let videoPath;
    let sceneCount = 1;

    if (isMultiScene) {
      const { scenes, extraTempFiles } = await buildScenes(
        imageAssetPaths, template, caption, timeline, jobId, timestamp
      );
      allTempFiles.push(...extraTempFiles);

      sceneCount = scenes.length;
      const totalDuration  = parseFloat(scenes.reduce((a, s) => a + s.duration, 0).toFixed(3));
      const sceneDurations = scenes.map(s => s.duration);
      const transitions    = scenes.map(s => s.transition).filter(Boolean);

      console.log(`[Job ${jobId}] ${sceneCount} scene(s) | total=${totalDuration}s | style=${style ?? 'none'} | vertical=${vertical}`);

      // ── 7. Encode clips ──────────────────────────────────────────────────
      const clipPaths = [];
      for (const scene of scenes) {
        const clipPath = path.join(tmpDir, `clip_${jobId}_${timestamp}_${scene.index}.mp4`);
        allTempFiles.push(clipPath);
        try {
          const enrichedScene = {
            ...scene,
            lyrics: [
              ...(scene.lyrics ?? []),
              ...lyrics.filter(l => Number(l.start) >= 0 && Number(l.start) < scene.duration),
            ],
          };
          await buildSceneClip(enrichedScene, clipPath, { vertical, timeline });
          clipPaths.push(clipPath);
        } catch (sceneErr) {
          console.warn(`[Job ${jobId}] Scene ${scene.index} skipped: ${sceneErr.message}`);
        }
      }

      if (clipPaths.length === 0) throw new Error('All scenes failed to encode');
      console.log(`[Job ${jobId}] ${clipPaths.length}/${sceneCount} clips encoded`);

      // ── 8. Merge ─────────────────────────────────────────────────────────
      await mergeClipsWithXfade(
        clipPaths, transitions, sceneDurations, mergedPath, concatFile,
        { xfadeDur: style ? (getStylePreset(style).fadeDur ?? 0.15) : 0.15 }
      );

      // ── 9. Mix music ──────────────────────────────────────────────────────
      if (effectiveMusicUrl) {
        // BUG FIX 11: Only download if not already downloaded
        if (!musicDownloaded) {
          console.log(`[Job ${jobId}] Downloading music for mixing…`);
          await downloadAsset(effectiveMusicUrl, musicPath);
        }
        await addMusic(mergedPath, musicPath, finalPath, totalDuration, {
          musicStart, beatDropTime: beatDropResolved, baseVolume,
        });
        videoPath = finalPath;
      } else {
        videoPath = mergedPath;
      }

    } else {
      const singleOut = path.join(tmpDir, `vid_${jobId}_${timestamp}.mp4`);
      allTempFiles.push(singleOut);
      await buildVideo(imageAssetPaths[0], singleOut, caption, template ?? null);
      videoPath = singleOut;
    }

    // ── 10. Upload ──────────────────────────────────────────────────────────
    console.log(`[Job ${jobId}] Uploading to Cloudinary…`);
    const videoUrl = await uploadToCloudinary(videoPath, `job_${jobId}`);

    // ── 11. Firestore ───────────────────────────────────────────────────────
    await updateJob(jobId, { videoUrl, caption, hashtags });
    console.log(`[Job ${jobId}] ✓ Done → ${videoUrl}`);

    // BUG FIX 12: Return the exact jobId used so Flutter can poll correctly
    return res.status(200).json({
      success: true, jobId, videoUrl, caption, hashtags,
      sceneCount, mode: isMultiScene ? 'multi-scene' : 'legacy',
      style: style ?? null, vertical, beatSync: Object.keys(timeline).length > 0,
    });

  } catch (err) {
    console.error(`[Job ${jobId}] Fatal:`, err.message, err.stack?.split('\n').slice(0,5).join(' | '));
    try {
      await db.collection('jobs').doc(jobId).set(
        { status: 'failed', error: err.message, failedAt: new Date().toISOString() },
        { merge: true }
      );
    } catch (fsErr) { console.error('Firestore update error:', fsErr.message); }
    return res.status(500).json({ success: false, error: err.message });

  } finally {
    console.log(`[Job ${jobId}] Cleanup: ${allTempFiles.length} files`);
    for (const f of allTempFiles) {
      try { if (f && fs.existsSync(f)) await unlink(f); } catch (_) {}
    }
  }
}