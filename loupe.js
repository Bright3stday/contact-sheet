// Loupe: one frame large, fit or 100%, pan, pinch/wheel zoom, swipe, pick, EXIF, step through sequence.
import { frameBlob, isBarePreview } from './scan.js';
import { getBitmap, orient, formatDate, shownRating } from './sheet.js';
import { marks } from './marks.js';
import { shareFile } from './export.js';

// Touch devices with Web Share (the tablet). Not tied to folder/files mode: Android Chrome
// now has folder access too.
const canShare = navigator.maxTouchPoints > 0 && 'canShare' in navigator;

const $ = id => document.getElementById(id);
const root = $('loupe');
const canvas = $('loupe-canvas');
const ctx = canvas.getContext('2d');

let cells = [];          // visible sequence: { frame, number }
let index = 0;
let onClose = () => {};
let onTogglePick = null;
let image = null;        // full-res bitmap of the current frame (owned here)
let shown = null;        // what is drawn: full-res, or the sheet thumbnail while loading
let token = 0;

// View: scale = canvas pixels per image pixel; (cx, cy) = image point at the canvas centre.
// fit = true keeps the frame fitted; stepping keeps the zoom and position for comparing bursts.
const view = { fit: true, scale: 1, cx: 0, cy: 0 };

export function isLoupeOpen() {
  return !root.hidden;
}

export function openLoupe(sequence, i, closed, onPick) {
  cells = sequence;
  onClose = closed;
  onTogglePick = onPick || null;
  view.fit = true;
  root.hidden = false;
  resize();
  go(i);
}

function close() {
  token++;
  image?.close();
  image = shown = null;
  root.hidden = true;
  onClose(cells[index].frame);
}

function formatShutter(t) {
  return t >= 0.5 ? `${+t.toFixed(1)}s` : `1/${Math.round(1 / t)}`;
}

function formatExif(e) {
  if (!e) return '';
  const parts = [];
  if (e.focal > 0) parts.push(`${+e.focal.toFixed(1)}mm`);
  if (e.aperture > 0) parts.push(`f/${+e.aperture.toFixed(1)}`);
  if (e.shutter > 0) parts.push(formatShutter(e.shutter));
  if (e.iso > 0) parts.push(`ISO ${e.iso}`);
  if (e.model) parts.push(e.model.trim());
  return parts.join(' · ');
}

function updatePickUI() {
  const frame = cells[index]?.frame;
  if (!frame) return;
  const picked = marks.picks.has(frame.key);
  $('loupe-pick').setAttribute('aria-pressed', picked);
  $('loupe-pick').textContent = picked ? 'Picked' : 'Pick';
  // tablet: picked frames can go straight to Snapseed or social apps
  const sharable = canShare && picked;
  $('loupe-share').hidden = !(sharable && frame.jpg);
  $('loupe-share-raw').hidden = !(sharable && frame.raw);
}

function toggleCurrentPick() {
  const cell = cells[index];
  if (!cell) return;
  onTogglePick?.(cell.frame, index);
  updatePickUI();
}

async function go(i) {
  if (i < 0 || i >= cells.length) return;
  index = i;
  const { frame, number } = cells[i];
  const rating = shownRating(frame);
  const stars = rating > 0 ? '  ' + '★'.repeat(Math.min(rating, 5)) : '';
  $('loupe-label').textContent = `${number}  ${frame.name}${stars}  ${formatDate(frame.time)} ${frame.time.slice(11, 19)}`;
  const exifText = formatExif(frame.exif);
  $('loupe-exif').textContent = exifText;
  $('loupe-exif').hidden = !exifText;
  $('loupe-prev').disabled = i === 0;
  $('loupe-next').disabled = i === cells.length - 1;
  updatePickUI();

  const old = image;
  image = null;
  // While fitted, the sheet thumbnail stands in until the full image is decoded.
  // While zoomed, show nothing rather than a blurry stand-in for a focus check.
  shown = view.fit ? getBitmap(frame) : null;
  draw();
  old?.close();

  const t = ++token;
  let bm;
  try {
    bm = orient(await createImageBitmap(frameBlob(frame, 'full')), frame.orientation, isBarePreview(frame, 'full'));
  } catch (e) { console.warn('loupe decode failed', frame.name, e); return; }
  if (t !== token) { bm.close(); return; }
  image = shown = bm;
  if (!view.fit && (view.cx > bm.width || view.cy > bm.height)) view.fit = true;
  draw();
}

function fitScale(bm) {
  return Math.min(canvas.width / bm.width, canvas.height / bm.height);
}

function draw() {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.fillStyle = '#000';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  $('loupe-zoom').textContent = view.fit ? '100%' : 'Fit';
  if (!shown) return;
  if (view.fit) {
    view.scale = fitScale(shown);
    view.cx = shown.width / 2;
    view.cy = shown.height / 2;
  }
  ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(view.scale, 0, 0, view.scale,
    canvas.width / 2 - view.cx * view.scale, canvas.height / 2 - view.cy * view.scale);
  ctx.drawImage(shown, 0, 0);
}

// 100% = one image pixel per device pixel, centred on the clicked point.
function zoomTo100(px, py) {
  if (!image) return;
  const s = view.fit ? fitScale(image) : view.scale;
  const ix = view.cx + (px - canvas.width / 2) / s;
  const iy = view.cy + (py - canvas.height / 2) / s;
  view.fit = false;
  view.scale = 1;
  view.cx = ix;
  view.cy = iy;
  draw();
}

function toggleZoom(px = canvas.width / 2, py = canvas.height / 2) {
  if (view.fit) zoomTo100(px, py);
  else { view.fit = true; draw(); }
}

export function handleLoupeKey(e) {
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  switch (e.key) {
    case 'Escape': close(); break;
    case 'ArrowLeft': go(index - 1); break;
    case 'ArrowRight': go(index + 1); break;
    case 'p':
    case 'P': toggleCurrentPick(); break;
    case ' ':
    case 'z':
    case 'Z': toggleZoom(); break;
    default: return false;
  }
  e.preventDefault();
  return true;
}

// ---- Input: drag pans, two fingers pinch, wheel zooms, swipe steps when fitted, double-click/tap toggles fit/100% ----

const pointers = new Map();
let pinch = null;
let swipe = null;

function canvasPoint(e) {
  const r = canvas.getBoundingClientRect();
  return [(e.clientX - r.left) * devicePixelRatio, (e.clientY - r.top) * devicePixelRatio];
}

canvas.addEventListener('pointerdown', e => {
  canvas.setPointerCapture(e.pointerId);
  pointers.set(e.pointerId, canvasPoint(e));
  if (pointers.size === 1 && view.fit && (e.pointerType === 'touch' || e.pointerType === 'pen')) {
    swipe = { id: e.pointerId, x0: e.clientX, y0: e.clientY };
  } else if (pointers.size === 2) {
    swipe = null;
    pinch = pinchState();
  }
});

canvas.addEventListener('pointermove', e => {
  if (!pointers.has(e.pointerId) || !shown) return;
  const [x, y] = canvasPoint(e);
  const [px, py] = pointers.get(e.pointerId);
  pointers.set(e.pointerId, [x, y]);
  if (!image) return;
  if (pointers.size === 1 && !view.fit) {
    view.cx -= (x - px) / view.scale;
    view.cy -= (y - py) / view.scale;
    draw();
  } else if (pointers.size === 2 && pinch) {
    const now = pinchState();
    const s0 = view.fit ? fitScale(shown) : view.scale;
    const min = fitScale(shown);
    const s = Math.max(min, Math.min(s0 * now.d / pinch.d, 4));
    // keep the image point under the pinch midpoint in place
    const ix = (view.fit ? shown.width / 2 : view.cx) + (pinch.x - canvas.width / 2) / s0;
    const iy = (view.fit ? shown.height / 2 : view.cy) + (pinch.y - canvas.height / 2) / s0;
    view.fit = s <= min;
    view.scale = s;
    view.cx = ix - (now.x - canvas.width / 2) / s;
    view.cy = iy - (now.y - canvas.height / 2) / s;
    pinch = now;
    draw();
  }
});

canvas.addEventListener('pointerup', e => {
  if (swipe && e.pointerId === swipe.id && view.fit) {
    const dx = e.clientX - swipe.x0, dy = e.clientY - swipe.y0;
    if (Math.abs(dx) >= 50 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      go(index + (dx < 0 ? 1 : -1));
    }
  }
  if (swipe?.id === e.pointerId) swipe = null;
  endPointer(e);
});

canvas.addEventListener('pointercancel', e => {
  if (swipe?.id === e.pointerId) swipe = null;
  endPointer(e);
});

function endPointer(e) {
  pointers.delete(e.pointerId);
  if (pointers.size < 2) pinch = null;
}

function pinchState() {
  const [[x1, y1], [x2, y2]] = [...pointers.values()];
  return { x: (x1 + x2) / 2, y: (y1 + y2) / 2, d: Math.hypot(x2 - x1, y2 - y1) || 1 };
}

canvas.addEventListener('wheel', e => {
  e.preventDefault();
  if (!image) return;
  const [px, py] = canvasPoint(e);
  const s0 = view.fit ? fitScale(image) : view.scale;
  const min = fitScale(image);
  const max = Math.max(4, min);
  const s = Math.max(min, Math.min(s0 * Math.exp(-e.deltaY * 0.002), max));
  const ix = (view.fit ? image.width / 2 : view.cx) + (px - canvas.width / 2) / s0;
  const iy = (view.fit ? image.height / 2 : view.cy) + (py - canvas.height / 2) / s0;
  view.fit = s <= min * 1.001;
  view.scale = s;
  view.cx = ix - (px - canvas.width / 2) / s;
  view.cy = iy - (py - canvas.height / 2) / s;
  draw();
}, { passive: false });

canvas.addEventListener('dblclick', e => toggleZoom(...canvasPoint(e)));

$('loupe-close').addEventListener('click', close);
$('loupe-prev').addEventListener('click', () => go(index - 1));
$('loupe-next').addEventListener('click', () => go(index + 1));
$('loupe-pick').addEventListener('click', toggleCurrentPick);
$('loupe-zoom').addEventListener('click', () => toggleZoom());
$('loupe-share').addEventListener('click', () => shareFile(cells[index].frame.jpg));
$('loupe-share-raw').addEventListener('click', () => shareFile(cells[index].frame.raw));

function resize() {
  const r = canvas.getBoundingClientRect();
  canvas.width = Math.round(r.width * devicePixelRatio);
  canvas.height = Math.round(r.height * devicePixelRatio);
  draw();
}
new ResizeObserver(() => { if (!root.hidden) resize(); }).observe(canvas);
