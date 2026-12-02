// Story-format video export ("Video for your Stories") — a condensed, ~28s
// canvas-drawn recap of the wrapped, recorded with MediaRecorder so it can be
// downloaded or shared straight into Instagram Stories. Lazy chunk: only
// reached via /:channel/wrapped/export, never imported by WrappedPage.
import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { useTranslation, tLocale, type Locale } from '../../i18n';
import { navigate } from '../../utils/helpers';
import { getCharacterPortrait, getCharacterPortraitLarge } from '../../data/characters';
import { CURRENT_WRAPPED_EDITION, type WrappedPayload } from '@filadbd/shared';
import { fetchPublicWrapped, WrappedError } from '../../services/wrapped';
import { AppEmblem } from './marks';
import { PRODUCTION_HOST } from '../../services/oauthRelay';
import '../../styles/wrapped.css';
import '../../styles/wrapped-export.css';

const base = import.meta.env.BASE_URL;

const CANVAS_W = 1080;
const CANVAS_H = 1920;

type PageState =
  | { phase: 'loading' }
  | { phase: 'not-generated' }
  | { phase: 'error' }
  | { phase: 'ready'; payload: WrappedPayload };

type RecordState = 'idle' | 'recording' | 'done' | 'unsupported';

interface Assets {
  killerPortrait?: HTMLImageElement;
  survivorPortrait?: HTMLImageElement;
  avatar?: HTMLImageElement;
  emblem?: HTMLImageElement;
}

interface Segment {
  key: string;
  duration: number;
}

// Segments mirror the full wrapped page's best moments — stats WITH their AI
// captions, plus the first dynamic highlight, the username hall of fame and
// the edition award — condensed to a story-friendly ~28s.
function buildSegments(payload: WrappedPayload): Segment[] {
  const { stats, narrative } = payload;
  const segs: Segment[] = [
    { key: 'intro', duration: 2300 },
    { key: 'totals', duration: 2800 },
  ];
  if (stats.topKillers[0]) segs.push({ key: 'topKiller', duration: 2800 });
  if (stats.topSurvivors[0]) segs.push({ key: 'topSurvivor', duration: 2800 });
  segs.push({ key: 'ratio', duration: 2400 });
  if (stats.topRequesters[0]) segs.push({ key: 'requester', duration: 2400 });
  if (narrative.highlights?.[0]) segs.push({ key: 'highlight', duration: 2600 });
  if (narrative.funniestNames?.[0]) segs.push({ key: 'hallOfFame', duration: 2600 });
  segs.push({ key: 'persona', duration: 2400 });
  if (narrative.superlative?.title) segs.push({ key: 'superlative', duration: 2600 });
  segs.push({ key: 'finale', duration: 2100 });
  return segs;
}

// Palette and type match wrapped.css (--w-* tokens, the CARVED / LABEL / LORE voices).
const PALETTE = {
  void: '#060606',
  bone: '#dcd5c6',
  dim: '#8d867a',
  blood: '#c4161c',
  bloodDeep: '#5e0b10',
  steel: '#8ea6b8',
};
const CARVED = '"Oswald", "Arial Narrow", sans-serif';
const LORE = '"DM Sans", "DM Sans Fallback", -apple-system, sans-serif';

// --- Per-frame draw caches -------------------------------------------------
// drawScene runs at up to 60fps for ~28s. Text metrics (measureText) and
// gradients are pure functions of (font, text/coords) which never change
// within a segment, but the original code recomputed them every single
// frame — the dominant per-frame cost on mobile, where canvas text shaping
// is much slower than on desktop. These module-level caches memoize that
// work; they're cleared on every mount of the draw loop (see the effect
// below) so they never grow unbounded across page visits.
let textWidthCache = new Map<string, number>();
let wrapLinesCache = new Map<string, string[]>();
let linearGradientCache = new Map<string, CanvasGradient>();
let fogGradientCache = new Map<number, { bottom: CanvasGradient; top: CanvasGradient }>();
let vignetteCanvas: HTMLCanvasElement | null = null;

function resetDrawCaches() {
  textWidthCache = new Map();
  wrapLinesCache = new Map();
  linearGradientCache = new Map();
  fogGradientCache = new Map();
  vignetteCanvas = null;
  emblemTints = new Map();
}

function measureCached(ctx: CanvasRenderingContext2D, text: string): number {
  const key = `${ctx.font}|${text}`;
  let w = textWidthCache.get(key);
  if (w === undefined) {
    w = ctx.measureText(text).width;
    textWidthCache.set(key, w);
  }
  return w;
}

const EASE_OUT_EXPO = (p: number) => (p >= 1 ? 1 : 1 - Math.pow(2, -10 * p));

function easeOutBack(p: number) {
  const c1 = 1.4;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
}

function loadImage(src: string, crossOrigin?: 'anonymous'): Promise<HTMLImageElement | undefined> {
  return new Promise((resolve) => {
    const img = new Image();
    if (crossOrigin) img.crossOrigin = crossOrigin;
    img.onload = () => resolve(img);
    img.onerror = () => resolve(undefined);
    img.src = src;
  });
}

// The emblem's opaque area inside Dead-by-Daylight-Emblem.webp (320×180).
const EMBLEM_BOX = { x: 46, y: 3, w: 230, h: 174 };
let emblemTints = new Map<string, HTMLCanvasElement>();
function drawEmblem(ctx: CanvasRenderingContext2D, emblem: HTMLImageElement | undefined, cx: number, cy: number, size: number, color: string) {
  if (!emblem) return;
  let tinted = emblemTints.get(color);
  if (!tinted) {
    tinted = document.createElement('canvas');
    tinted.width = EMBLEM_BOX.w * 2;
    tinted.height = EMBLEM_BOX.h * 2;
    const t = tinted.getContext('2d')!;
    t.drawImage(emblem, EMBLEM_BOX.x, EMBLEM_BOX.y, EMBLEM_BOX.w, EMBLEM_BOX.h, 0, 0, tinted.width, tinted.height);
    t.globalCompositeOperation = 'source-in';
    t.fillStyle = color;
    t.fillRect(0, 0, tinted.width, tinted.height);
    emblemTints.set(color, tinted);
  }
  const h = size * (EMBLEM_BOX.h / EMBLEM_BOX.w);
  ctx.drawImage(tinted, cx - size / 2, cy - h / 2, size, h);
}

// The canvas draws portraits much larger than the 200x200 queue set, so it
// prefers the 512x512 lg/ portrait and falls back to the small one if the
// large file is missing for a given character.
async function loadPortrait(large: string | undefined, small: string | undefined): Promise<HTMLImageElement | undefined> {
  if (large) {
    const img = await loadImage(large);
    if (img) return img;
  }
  return small ? loadImage(small) : undefined;
}

// Estimates the frame rate the device actually achieved while drawing the
// (already-running) preview, from a rolling window of recent rAF timestamps.
// Used to pick a recording fps the encoder can keep up with, instead of
// assuming every device is desktop-class. Falls back to "assume it's fine"
// (60) when there isn't enough data yet (e.g. user taps export instantly).
function measureFps(frameTimes: number[]): number {
  if (frameTimes.length < 10) return 60;
  const first = frameTimes[0];
  const last = frameTimes[frameTimes.length - 1];
  const elapsed = last - first;
  if (elapsed <= 0) return 60;
  return ((frameTimes.length - 1) * 1000) / elapsed;
}

function pickMimeType(): string | undefined {
  if (typeof MediaRecorder === 'undefined') return undefined;
  const candidates = ['video/mp4', 'video/webm;codecs=vp9', 'video/webm'];
  for (const c of candidates) {
    try {
      if (MediaRecorder.isTypeSupported(c)) return c;
    } catch { /* ignore */ }
  }
  return undefined;
}

// Segment-local progress (0..1), clamped, with an optional entry delay so
// content doesn't pop in the instant a segment starts.
function localProgress(elapsedInSegment: number, delay = 0, dur = 700): number {
  return Math.min(1, Math.max(0, (elapsedInSegment - delay) / dur));
}

function countUp(target: number, elapsedInSegment: number, delay = 150, dur = 950): number {
  return Math.round(target * EASE_OUT_EXPO(localProgress(elapsedInSegment, delay, dur)));
}

function fadeAlpha(elapsedInSegment: number, segDuration: number, fadeMs = 260): number {
  const fadeIn = Math.min(1, elapsedInSegment / fadeMs);
  const fadeOut = Math.min(1, (segDuration - elapsedInSegment) / fadeMs);
  return Math.max(0, Math.min(fadeIn, fadeOut));
}

// The vignette never depends on time — bake it into an offscreen canvas once
// instead of re-creating + filling a full-canvas gradient every frame.
function getVignetteCanvas(): HTMLCanvasElement {
  if (vignetteCanvas) return vignetteCanvas;
  const c = document.createElement('canvas');
  c.width = CANVAS_W;
  c.height = CANVAS_H;
  const vctx = c.getContext('2d');
  if (vctx) {
    const vignette = vctx.createRadialGradient(CANVAS_W / 2, CANVAS_H * 0.45, CANVAS_H * 0.2, CANVAS_W / 2, CANVAS_H * 0.45, CANVAS_H * 0.75);
    vignette.addColorStop(0, 'rgba(0, 0, 0, 0)');
    vignette.addColorStop(1, 'rgba(0, 0, 0, 0.8)');
    vctx.fillStyle = vignette;
    vctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  }
  vignetteCanvas = c;
  return c;
}

// The drifting radial gradients only move a few px per frame — quantizing
// the drift and caching the gradient objects avoids allocating two fresh
// CanvasGradients every frame while staying visually identical.
function getFogGradients(ctx: CanvasRenderingContext2D, driftX: number) {
  const q = Math.round(driftX / 4) * 4;
  const cached = fogGradientCache.get(q);
  if (cached) return cached;
  const bottom = ctx.createRadialGradient(
    CANVAS_W * 0.5 + q, CANVAS_H * 1.05, 0,
    CANVAS_W * 0.5 + q, CANVAS_H * 1.05, CANVAS_H * 0.85
  );
  bottom.addColorStop(0, 'rgba(196, 22, 28, 0.5)');
  bottom.addColorStop(0.5, 'rgba(94, 11, 16, 0.25)');
  bottom.addColorStop(1, 'rgba(94, 11, 16, 0)');

  const top = ctx.createRadialGradient(
    CANVAS_W * 0.5 - q, -CANVAS_H * 0.1, 0,
    CANVAS_W * 0.5 - q, -CANVAS_H * 0.1, CANVAS_H * 0.6
  );
  top.addColorStop(0, 'rgba(220, 213, 198, 0.07)');
  top.addColorStop(1, 'rgba(220, 213, 198, 0)');

  const result = { bottom, top };
  fogGradientCache.set(q, result);
  return result;
}

function drawFog(ctx: CanvasRenderingContext2D, elapsedGlobal: number) {
  ctx.save();
  ctx.fillStyle = PALETTE.void;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  const driftX = Math.sin(elapsedGlobal / 4200) * 90;
  const { bottom, top } = getFogGradients(ctx, driftX);
  ctx.fillStyle = bottom;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  ctx.fillStyle = top;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);
  ctx.drawImage(getVignetteCanvas(), 0, 0);
  ctx.restore();
}

function drawEyebrow(ctx: CanvasRenderingContext2D, text: string, x: number, y: number, align: CanvasTextAlign = 'left') {
  ctx.save();
  ctx.font = `500 36px ${CARVED}`;
  ctx.fillStyle = PALETTE.dim;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  // Letter-spacing isn't native to canvas — emulate by drawing char by char.
  const spacing = 11;
  let cx = x;
  const chars = text.toUpperCase().split('');
  if (align === 'center') {
    const total = chars.reduce((w, c) => w + measureCached(ctx, c) + spacing, -spacing);
    cx = x - total / 2;
    ctx.textAlign = 'left';
  } else if (align === 'right') {
    const total = chars.reduce((w, c) => w + measureCached(ctx, c) + spacing, -spacing);
    cx = x - total;
    ctx.textAlign = 'left';
  }
  for (const c of chars) {
    ctx.fillText(c, cx, y);
    cx += measureCached(ctx, c) + spacing;
  }
  ctx.restore();
}

// CARVED voice: condensed, uppercase, one flat colour with a hard offset shadow.
function drawCarved(
  ctx: CanvasRenderingContext2D,
  raw: string,
  x: number,
  y: number,
  size: number,
  color: string,
  align: CanvasTextAlign = 'left',
  maxWidth?: number
) {
  const text = raw.toUpperCase();
  ctx.save();
  ctx.font = `700 ${size}px ${CARVED}`;
  ctx.textAlign = align;
  ctx.textBaseline = 'alphabetic';
  const width = measureCached(ctx, text);
  ctx.translate(x, y);
  if (maxWidth && width > maxWidth) ctx.scale(maxWidth / width, 1);
  const offset = Math.max(3, size * 0.035);
  ctx.fillStyle = color === PALETTE.blood ? PALETTE.bloodDeep : 'rgba(0, 0, 0, 0.7)';
  ctx.fillText(text, offset, offset * 1.3);
  ctx.fillStyle = color;
  ctx.fillText(text, 0, 0);
  ctx.restore();
}

function carvedLines(ctx: CanvasRenderingContext2D, raw: string, size: number, maxWidth: number): string[] {
  ctx.font = `700 ${size}px ${CARVED}`;
  return wrapText(ctx, raw.toUpperCase(), maxWidth);
}

// Line-breaking only depends on (font, text, maxWidth), all fixed for the
// lifetime of a segment — cache it instead of re-running the measureText
// loop on every one of the ~150+ frames a segment is on screen.
function wrapText(ctx: CanvasRenderingContext2D, text: string, maxWidth: number): string[] {
  const key = `${ctx.font}|${maxWidth}|${text}`;
  const cached = wrapLinesCache.get(key);
  if (cached) return cached;
  const words = text.split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (measureCached(ctx, test) > maxWidth && line) {
      lines.push(line);
      line = w;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  wrapLinesCache.set(key, lines);
  return lines;
}

// Wrapped, centered caption block (the AI-written narrative lines). Returns
// the y just past the last line so callers can stack content below it.
function drawCaption(ctx: CanvasRenderingContext2D, text: string, cx: number, y: number, maxWidth = 920, maxLines = 4): number {
  ctx.save();
  ctx.font = `italic 400 46px ${LORE}`;
  ctx.fillStyle = 'rgba(220, 213, 198, 0.85)';
  ctx.textAlign = 'center';
  ctx.textBaseline = 'alphabetic';
  const all = wrapText(ctx, text, maxWidth);
  const lines = all.slice(0, maxLines);
  if (all.length > maxLines) {
    let last = lines[lines.length - 1];
    while (last.length > 1 && measureCached(ctx, `${last}…`) > maxWidth) last = last.slice(0, -1).trimEnd();
    lines[lines.length - 1] = `${last}…`;
  }
  let ly = y;
  for (const line of lines) {
    ctx.fillText(line, cx, ly);
    ly += 64;
  }
  ctx.restore();
  return ly;
}

// A portrait behind a hard-cut window (two corners clipped), like .wr-frame.
function drawPortraitFrame(ctx: CanvasRenderingContext2D, img: HTMLImageElement | undefined, emblem: HTMLImageElement | undefined, cx: number, cy: number, w: number, h: number, tint: string) {
  const x = cx - w / 2, y = cy - h / 2, cut = 34;
  ctx.save();
  ctx.beginPath();
  ctx.moveTo(x + cut, y);
  ctx.lineTo(x + w, y);
  ctx.lineTo(x + w, y + h - cut);
  ctx.lineTo(x + w - cut, y + h);
  ctx.lineTo(x, y + h);
  ctx.lineTo(x, y + cut);
  ctx.closePath();
  ctx.save();
  ctx.clip();
  const bg = ctx.createLinearGradient(x, y, x + w, y + h);
  bg.addColorStop(0, tint);
  bg.addColorStop(0.7, '#0c0606');
  ctx.fillStyle = bg;
  ctx.fillRect(x, y, w, h);
  drawEmblem(ctx, emblem, cx + w * 0.12, cy - h * 0.12, w * 0.7, 'rgba(196, 22, 28, 0.35)');
  if (img) {
    const scale = Math.max(w / img.width, h / img.height);
    const iw = img.width * scale, ih = img.height * scale;
    ctx.drawImage(img, cx - iw / 2, y + (h - ih) * 0.12, iw, ih);
  }
  ctx.restore();
  ctx.strokeStyle = 'rgba(220, 213, 198, 0.3)';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.restore();
}

function drawScene(
  ctx: CanvasRenderingContext2D,
  payload: WrappedPayload,
  lang: Locale,
  wt: (key: any, params?: Record<string, string | number>) => string,
  elapsed: number,
  assets: Assets,
  segments: Segment[]
) {
  const fmt = (n: number) => n.toLocaleString(lang);
  drawFog(ctx, elapsed);

  let acc = 0;
  let seg: Segment = segments[0];
  let segElapsed = 0;
  for (const s of segments) {
    if (elapsed < acc + s.duration || s === segments[segments.length - 1]) {
      seg = s;
      segElapsed = elapsed - acc;
      break;
    }
    acc += s.duration;
  }
  segElapsed = Math.min(segElapsed, seg.duration);
  const alpha = fadeAlpha(segElapsed, seg.duration);
  ctx.save();
  ctx.globalAlpha = alpha;

  const cx = CANVAS_W / 2;
  // "Retrospectiva 2026" → the name and the edition number, stacked like the page's intro.
  const labelWords = payload.editionLabel.split(' ');
  const editionNo = labelWords.length > 1 && /\d/.test(labelWords[labelWords.length - 1]) ? labelWords[labelWords.length - 1] : '';
  const editionName = editionNo ? labelWords.slice(0, -1).join(' ') : payload.editionLabel;
  const stats = payload.stats;
  const narrative = payload.narrative;

  if (seg.key === 'intro') {
    if (assets.avatar) {
      ctx.save();
      ctx.globalAlpha *= 0.9;
      ctx.beginPath();
      ctx.arc(cx, 640, 96, 0, Math.PI * 2);
      ctx.clip();
      const scale = Math.max(192 / assets.avatar.width, 192 / assets.avatar.height);
      const w = assets.avatar.width * scale, h = assets.avatar.height * scale;
      ctx.drawImage(assets.avatar, cx - w / 2, 640 - h / 2, w, h);
      ctx.restore();
    }
    drawEyebrow(ctx, payload.channel.displayName, cx, 800, 'center');
    const rise = 30 * (1 - easeOutBack(localProgress(segElapsed, 0, 650)));
    ctx.save();
    ctx.translate(0, rise);
    drawEmblem(ctx, assets.emblem, cx + 250, 960, 520, 'rgba(196, 22, 28, 0.22)');
    drawCarved(ctx, editionName, cx, 940, 120, PALETTE.bone, 'center', 940);
    if (editionNo) drawCarved(ctx, editionNo, cx, 1200, 280, PALETTE.blood, 'center', 940);
    ctx.restore();
  } else if (seg.key === 'totals') {
    drawEyebrow(ctx, wt('wrapped.totalsTitle'), cx, 640, 'center');
    const n = countUp(stats.totalRequests, segElapsed);
    drawCarved(ctx, fmt(n), cx, 900, 270, PALETTE.blood, 'center', 980);
    drawEyebrow(ctx, wt('wrapped.requestsLabel'), cx, 985, 'center');
    if (narrative.captions?.totals) drawCaption(ctx, narrative.captions.totals, cx, 1100);
  } else if (seg.key === 'topKiller' || seg.key === 'topSurvivor') {
    const isKiller = seg.key === 'topKiller';
    const list = isKiller ? stats.topKillers : stats.topSurvivors;
    const top = list[0];
    if (top) {
      const img = isKiller ? assets.killerPortrait : assets.survivorPortrait;
      drawEyebrow(ctx, wt(isKiller ? 'wrapped.topKillerTitle' : 'wrapped.topSurvivorTitle'), cx, 540, 'center');
      const pop = Math.min(1, Math.max(0.6, easeOutBack(localProgress(segElapsed, 100, 550))));
      drawPortraitFrame(ctx, img, assets.emblem, cx, 860, 420 * pop, 520 * pop, isKiller ? '#4a0c10' : '#23323e');
      drawCarved(ctx, top.character, cx, 1250, 110, PALETTE.bone, 'center', 960);
      const n = countUp(top.count, segElapsed, 250);
      ctx.font = `500 46px ${CARVED}`;
      ctx.fillStyle = isKiller ? PALETTE.blood : PALETTE.steel;
      ctx.textAlign = 'center';
      ctx.fillText(wt('wrapped.requestersCount', { count: n }).toUpperCase(), cx, 1325);
      const caption = isKiller ? narrative.captions?.topKiller : narrative.captions?.topSurvivor;
      if (caption) drawCaption(ctx, caption, cx, 1450);
    }
  } else if (seg.key === 'ratio') {
    const typed = stats.killerCount + stats.survivorCount;
    const killerPct = typed > 0 ? Math.round((stats.killerCount / typed) * 100) : 50;
    drawEyebrow(ctx, wt('wrapped.ratioTitle'), cx, 540, 'center');
    const p = localProgress(segElapsed, 150, 900);
    const drawnPct = Math.round(killerPct * EASE_OUT_EXPO(p));
    // The dial: the red arc is the killers' share, growing from twelve o'clock.
    const R = 250, dy = 880, turn = (drawnPct / 100) * Math.PI * 2;
    ctx.lineWidth = 34;
    ctx.strokeStyle = 'rgba(220, 213, 198, 0.08)';
    ctx.beginPath(); ctx.arc(cx, dy, R, 0, Math.PI * 2); ctx.stroke();
    ctx.lineWidth = 14;
    ctx.strokeStyle = PALETTE.steel;
    ctx.beginPath(); ctx.arc(cx, dy, R, -Math.PI / 2 + turn, Math.PI * 1.5); ctx.stroke();
    ctx.lineWidth = 34;
    ctx.strokeStyle = PALETTE.blood;
    ctx.beginPath(); ctx.arc(cx, dy, R, -Math.PI / 2, -Math.PI / 2 + turn); ctx.stroke();
    drawCarved(ctx, `${drawnPct}%`, cx, dy + 40, 150, PALETTE.blood, 'center', 380);
    drawEyebrow(ctx, wt('wrapped.ratioKillers'), cx, dy + 100, 'center');
    drawCarved(ctx, `${100 - drawnPct}%`, cx, dy + R + 150, 90, PALETTE.steel, 'center', 380);
    drawEyebrow(ctx, wt('wrapped.ratioSurvivors'), cx, dy + R + 205, 'center');
    if (narrative.captions?.ratio) drawCaption(ctx, narrative.captions.ratio, cx, dy + R + 330);
  } else if (seg.key === 'requester') {
    const top = stats.topRequesters[0];
    if (top) {
      drawEyebrow(ctx, wt('wrapped.requestersTitle'), cx, 800, 'center');
      const n = countUp(top.count, segElapsed, 200);
      ctx.font = `600 96px ${CARVED}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = '#fff';
      ctx.fillText(top.donor, cx, 940, 960);
      ctx.font = `500 46px ${CARVED}`;
      ctx.fillStyle = PALETTE.blood;
      ctx.fillText(wt('wrapped.requestersCount', { count: n }).toUpperCase(), cx, 1020);
      if (narrative.captions?.requesters) drawCaption(ctx, narrative.captions.requesters, cx, 1130);
    }
  } else if (seg.key === 'highlight') {
    const h = narrative.highlights[0];
    if (h) {
      drawEmblem(ctx, assets.emblem, cx, 640, 150, PALETTE.blood);
      let ly = 860;
      for (const line of carvedLines(ctx, h.title, 96, 900)) {
        drawCarved(ctx, line, cx, ly, 96, PALETTE.bone, 'center', 940);
        ly += 108;
      }
      drawCaption(ctx, h.text, cx, ly + 20);
    }
  } else if (seg.key === 'hallOfFame') {
    drawEyebrow(ctx, wt('wrapped.funniestNamesTitle'), cx, 720, 'center');
    const entries = narrative.funniestNames.slice(0, 2);
    let ly = 860;
    for (const [i, f] of entries.entries()) {
      const pop = localProgress(segElapsed, 150 + i * 250, 500);
      ctx.save();
      ctx.globalAlpha *= Math.min(1, pop * 1.2);
      ctx.font = `600 72px ${CARVED}`;
      ctx.textAlign = 'center';
      ctx.fillStyle = PALETTE.blood;
      ctx.fillText(f.name, cx, ly, 940);
      ly = drawCaption(ctx, f.comment, cx, ly + 68, 900, 3) + 50;
      ctx.restore();
    }
  } else if (seg.key === 'persona') {
    drawEyebrow(ctx, wt('wrapped.personaTitle'), cx, 780, 'center');
    let ly = 920;
    for (const line of carvedLines(ctx, narrative.personaTitle, 110, 900)) {
      drawCarved(ctx, line, cx, ly, 110, PALETTE.bone, 'center', 940);
      ly += 122;
    }
    ctx.fillStyle = PALETTE.blood;
    ctx.fillRect(cx - 260, ly - 62, 520, 8);
    if (narrative.personaText) drawCaption(ctx, narrative.personaText, cx, ly + 30);
  } else if (seg.key === 'superlative') {
    drawEyebrow(ctx, wt('wrapped.superlativeTitle'), cx, 740, 'center');
    let ly = 880;
    for (const line of carvedLines(ctx, narrative.superlative.title, 100, 900)) {
      drawCarved(ctx, line, cx, ly, 100, PALETTE.bone, 'center', 940);
      ly += 112;
    }
    drawCaption(ctx, narrative.superlative.text, cx, ly + 20);
  } else if (seg.key === 'finale') {
    drawEmblem(ctx, assets.emblem, cx, 840, 240, PALETTE.blood);
    drawCarved(ctx, PRODUCTION_HOST, cx, 1110, 84, PALETTE.bone, 'center', 900);
    drawEyebrow(ctx, payload.channel.displayName, cx, 1185, 'center');
  }

  ctx.restore();
}

export function WrappedExportPage({ channel }: { channel: string }) {
  const { t, locale } = useTranslation();
  const edition = CURRENT_WRAPPED_EDITION.id;
  const [state, setState] = useState<PageState>({ phase: 'loading' });
  const [assets, setAssets] = useState<Assets | null>(null);
  const [recordState, setRecordState] = useState<RecordState>('idle');
  const [progress, setProgress] = useState(0);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoBlob, setVideoBlob] = useState<Blob | null>(null);
  const [mimeType, setMimeType] = useState<string | undefined>(undefined);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const recordingRef = useRef(false);
  const startRef = useRef(0);
  const elapsedRef = useRef(0);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  // Rolling window of recent rAF frame timestamps, used to measure the
  // device's actually-achieved frame rate during the (already-running)
  // preview loop, so we can pick a recording fps/bitrate the device can
  // sustain instead of assuming desktop-class performance everywhere.
  const frameTimesRef = useRef<number[]>([]);

  const pageLang: Locale = state.phase === 'ready' ? (state.payload.language ?? 'pt-BR') : locale;
  const segments = useMemo(
    () => (state.phase === 'ready' ? buildSegments(state.payload) : []),
    [state]
  );
  const animationMs = useMemo(() => segments.reduce((total, s) => total + s.duration, 0), [segments]);
  const animationMsRef = useRef(animationMs);
  animationMsRef.current = animationMs;
  const wt = useCallback(
    (key: any, params?: Record<string, string | number>) => tLocale(pageLang, key, params),
    [pageLang]
  );

  useEffect(() => {
    let cancelled = false;
    setState({ phase: 'loading' });
    fetchPublicWrapped(channel, edition)
      .then((payload) => { if (!cancelled) setState({ phase: 'ready', payload }); })
      .catch((e) => {
        if (cancelled) return;
        if (e instanceof WrappedError && e.code === 'not_generated') setState({ phase: 'not-generated' });
        else setState({ phase: 'error' });
      });
    return () => { cancelled = true; };
  }, [channel, edition]);

  // Preload portraits/avatar and the Oswald weights the canvas draws
  // with, so the first painted frame never shows tofu/fallback glyphs.
  useEffect(() => {
    if (state.phase !== 'ready') return;
    let cancelled = false;
    const { payload } = state;
    (async () => {
      const topKiller = payload.stats.topKillers[0];
      const topSurvivor = payload.stats.topSurvivors[0];
      const killerSrc = topKiller ? getCharacterPortrait(topKiller.character, 'killer') : undefined;
      const survivorSrc = topSurvivor ? getCharacterPortrait(topSurvivor.character, 'survivor') : undefined;
      const killerSrcLarge = topKiller ? getCharacterPortraitLarge(topKiller.character, 'killer') : undefined;
      const survivorSrcLarge = topSurvivor ? getCharacterPortraitLarge(topSurvivor.character, 'survivor') : undefined;
      const [killerPortrait, survivorPortrait, avatar, emblem] = await Promise.all([
        loadPortrait(killerSrcLarge, killerSrc),
        loadPortrait(survivorSrcLarge, survivorSrc),
        payload.channel.avatarUrl ? loadImage(payload.channel.avatarUrl, 'anonymous') : Promise.resolve(undefined),
        loadImage(`${base}images/Dead-by-Daylight-Emblem.webp`),
      ]);
      try {
        await Promise.all([
          document.fonts.load('700 100px "Oswald"'),
          document.fonts.load('600 40px "Oswald"'),
          document.fonts.load('500 40px "Oswald"'),
          document.fonts.load('italic 400 40px "DM Sans"'),
        ]);
        await document.fonts.ready;
      } catch { /* best effort — canvas falls back to the system font */ }
      if (cancelled) return;
      setAssets({ killerPortrait, survivorPortrait, avatar, emblem });
    })();
    return () => { cancelled = true; };
  }, [state]);

  // Draw loop: loops the preview indefinitely; while recording, runs exactly
  // one pass and stops the recorder at the end.
  useEffect(() => {
    if (!assets || state.phase !== 'ready') return;
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;
    resetDrawCaches();
    let raf: number;
    startRef.current = 0;
    const loop = (now: number) => {
      if (!startRef.current) startRef.current = now;
      const frameTimes = frameTimesRef.current;
      frameTimes.push(now);
      if (frameTimes.length > 90) frameTimes.shift();
      const rawElapsed = now - startRef.current;
      if (recordingRef.current) {
        if (rawElapsed >= animationMs) {
          drawScene(ctx, state.payload, pageLang, wt, animationMs, assets, segments);
          elapsedRef.current = animationMs;
          recordingRef.current = false;
          recorderRef.current?.stop();
          return;
        }
        elapsedRef.current = rawElapsed;
        drawScene(ctx, state.payload, pageLang, wt, rawElapsed, assets, segments);
      } else {
        const looped = rawElapsed % animationMs;
        drawScene(ctx, state.payload, pageLang, wt, looped, assets, segments);
      }
      raf = requestAnimationFrame(loop);
    };
    raf = requestAnimationFrame(loop);
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [assets, state.phase]);

  useEffect(() => {
    if (recordState !== 'recording') return;
    const id = setInterval(() => {
      setProgress(Math.min(100, Math.round((elapsedRef.current / animationMsRef.current) * 100)));
    }, 120);
    return () => clearInterval(id);
  }, [recordState]);

  const handleGenerate = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas || state.phase !== 'ready') return;
    const mime = pickMimeType();
    if (typeof MediaRecorder === 'undefined' || !canvas.captureStream) {
      setRecordState('unsupported');
      return;
    }
    if (videoUrl) URL.revokeObjectURL(videoUrl);
    setVideoUrl(null);
    setVideoBlob(null);
    setMimeType(mime);
    setProgress(0);
    chunksRef.current = [];

    // Explicit high bitrate: MediaRecorder's default bitrate is far too low
    // for 1080x1920 and produces visibly mushy video. Capture fps is capped
    // to what the device actually sustained while drawing the preview —
    // requesting 60fps capture from an encoder that can only keep up with
    // ~30fps produces dropped/duplicated-frame choppiness on phones, even
    // though desktop has no trouble with 60fps@12Mbps.
    const measuredFps = measureFps(frameTimesRef.current);
    const targetFps = measuredFps >= 50 ? 60 : 30;
    const bitrate = targetFps === 60 ? 12_000_000 : 7_000_000;
    const stream = canvas.captureStream(targetFps);
    const recorder = new MediaRecorder(stream, {
      videoBitsPerSecond: bitrate,
      ...(mime ? { mimeType: mime } : {}),
    });
    recorder.ondataavailable = (e) => { if (e.data.size > 0) chunksRef.current.push(e.data); };
    recorder.onstop = () => {
      const blob = new Blob(chunksRef.current, { type: mime || 'video/webm' });
      setVideoBlob(blob);
      setVideoUrl(URL.createObjectURL(blob));
      setRecordState('done');
    };
    recorderRef.current = recorder;

    // Restart the draw loop from frame 0 for a clean recording.
    startRef.current = 0;
    elapsedRef.current = 0;
    recordingRef.current = true;
    setRecordState('recording');
    recorder.start();
  }, [state, videoUrl]);

  const fileExt = mimeType?.startsWith('video/mp4') ? 'mp4' : 'webm';
  const fileName = `retrospectiva-${channel.toLowerCase()}.${fileExt}`;
  const canShareFile = typeof navigator !== 'undefined' && !!navigator.canShare && !!videoBlob &&
    (() => {
      try {
        const file = new File([videoBlob], fileName, { type: videoBlob.type });
        return navigator.canShare({ files: [file] });
      } catch { return false; }
    })();

  const handleShareVideo = useCallback(async () => {
    if (!videoBlob) return;
    const file = new File([videoBlob], fileName, { type: videoBlob.type });
    try {
      await navigator.share({ files: [file], title: 'Fila DBD' });
    } catch { /* user cancelled */ }
  }, [videoBlob, fileName]);

  const goBack = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    navigate(`${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped`);
  }, [channel]);

  return (
    <div className="wrapped-root wx-root">
      <div className="wrapped-fog" aria-hidden="true" />
      <button className="wrapped-close" onClick={goBack} aria-label={t('wrapped.export.backToWrapped')}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
      </button>
      <div className="wrapped-stage wx-stage">
        {state.phase === 'loading' && (
          <div className="wrapped-slide-content wrapped-status">
            <div className="wrapped-spinner" />
            <p className="wrapped-pulse">{t('wrapped.loading')}</p>
          </div>
        )}

        {state.phase === 'not-generated' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <h2>{t('wrapped.notGenerated')}</h2>
            <p className="wrapped-caption">{t('wrapped.notGeneratedHint', { channel })}</p>
            <a className="wrapped-back-link" href={`${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped`} onClick={goBack}>
              {t('wrapped.export.backToWrapped')}
            </a>
          </div>
        )}

        {state.phase === 'error' && (
          <div className="wrapped-slide-content wrapped-status">
            <AppEmblem className="wr-emblem" />
            <p className="wrapped-caption">{t('wrapped.export.loadError')}</p>
            <a className="wrapped-back-link" href={`${base.replace(/\/$/, '')}/${channel.toLowerCase()}/wrapped`} onClick={goBack}>
              {t('wrapped.export.backToWrapped')}
            </a>
          </div>
        )}

        {state.phase === 'ready' && (
          <div className="wx-panel">
            <span className="wr-eyebrow wx-eyebrow">{wt('wrapped.share.video')}</span>
            <div className="wx-canvas-wrap">
              <canvas ref={canvasRef} width={CANVAS_W} height={CANVAS_H} className="wx-canvas" />
              {!assets && <div className="wx-canvas-loading"><div className="wrapped-spinner" /></div>}
            </div>

            {recordState === 'unsupported' && <p className="wrapped-caption wx-hint">{wt('wrapped.export.unsupported')}</p>}

            {recordState !== 'done' && (
              <button
                className="wrapped-share-btn wx-generate-btn"
                disabled={!assets || recordState === 'recording'}
                onClick={(e) => { e.stopPropagation(); handleGenerate(); }}
              >
                {recordState === 'recording' ? wt('wrapped.export.recording') : wt('wrapped.export.generateButton')}
              </button>
            )}

            {recordState === 'recording' && (
              <div className="wx-progress" role="progressbar" aria-valuenow={progress} aria-valuemin={0} aria-valuemax={100}>
                <div className="wx-progress-fill" style={{ width: `${progress}%` }} />
              </div>
            )}

            {recordState === 'done' && videoUrl && (
              <div className="wx-result">
                <p className="wx-result-title">{wt('wrapped.export.ready')}</p>
                <div className="wx-result-actions">
                  {canShareFile ? (
                    <>
                      <button className="wrapped-share-btn" onClick={(e) => { e.stopPropagation(); handleShareVideo(); }}>
                        {wt('wrapped.export.shareVideo')}
                      </button>
                      <a className="wrapped-share-btn wx-secondary-btn" href={videoUrl} download={fileName}>{wt('wrapped.export.download')}</a>
                    </>
                  ) : (
                    <a className="wrapped-share-btn" href={videoUrl} download={fileName}>{wt('wrapped.export.download')}</a>
                  )}
                  <button className="wrapped-back-link" onClick={(e) => { e.stopPropagation(); handleGenerate(); }}>
                    {wt('wrapped.export.generateAgain')}
                  </button>
                </div>
                {canShareFile ? (
                  <p className="wrapped-caption wx-hint">{wt('wrapped.export.shareHint')}</p>
                ) : (
                  <>
                    <p className="wrapped-caption wx-hint">{wt('wrapped.export.iosHint')}</p>
                    <p className="wrapped-caption wx-hint">{wt('wrapped.export.generalHint')}</p>
                  </>
                )}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
