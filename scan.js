// Open a folder or a set of files, group JPEG/RAW into frames, read header metadata and sort.
import exifr from './vendor/exifr.mjs';

const HEAD_BYTES = 131072;   // all needed metadata sits in the first 128 KB (checked on the samples)
const SHEET_PREVIEW_MAX = 1048576;
const SCAN_PARALLEL = 4;

const JPEG_EXT = ['jpg', 'jpeg'];
const RAW_EXT = ['arw', 'raf', 'cr2'];

// Basename, case-insensitive, without a short copy suffix (Creators' App adds "_1").
// Only 1-3 digits: longer ones are part of the name itself (IMG_1234, 20261101_183015).
export function frameKey(name) {
  return baseName(name).replace(/_\d{1,3}$/, '');
}

function baseName(name) {
  return name.replace(/\.[^.]+$/, '').toLowerCase();
}

function ext(name) {
  const i = name.lastIndexOf('.');
  return i < 0 ? '' : name.slice(i + 1).toLowerCase();
}

// Folder mode: top level of the picked folder, plus the RAWs moved into its Picks folder, so a
// shoot always opens complete. The JPEGs in Picks are copies made by Export and are skipped, as is
// a RAW in Picks whose name is also in the shoot folder (a copy from an earlier version).
// Each file keeps its handle and where it is (inPicks), for moving.
// DxO PhotoLab's .dop and XMP .xmp sidecars are collected too, for their ratings (read only).
export async function filesFromFolder(dir) {
  const files = [], dops = [], xmps = [];
  let picks = null;
  for await (const entry of dir.values()) {
    if (entry.kind === 'file' && isImage(entry.name)) files.push(await fileWithHandle(entry, false));
    if (entry.kind === 'file' && ext(entry.name) === 'dop') dops.push(await entry.getFile());
    if (entry.kind === 'file' && ext(entry.name) === 'xmp') xmps.push(await entry.getFile());
    if (entry.kind === 'directory' && entry.name === 'Picks') picks = entry;
  }
  if (picks) {
    const here = new Set(files.map(f => f.name.toLowerCase()));
    for await (const entry of picks.values()) {
      if (entry.kind === 'file' && RAW_EXT.includes(ext(entry.name)) && !here.has(entry.name.toLowerCase())) {
        files.push(await fileWithHandle(entry, true));
      }
      if (entry.kind === 'file' && ext(entry.name) === 'dop') dops.push(await entry.getFile());
      if (entry.kind === 'file' && ext(entry.name) === 'xmp') xmps.push(await entry.getFile());
    }
  }
  return groupFiles(files, dops, xmps);
}

async function fileWithHandle(handle, inPicks) {
  const file = await handle.getFile();
  return Object.assign(file, { handle, inPicks });
}

// Files mode: the selected files, including any .dop or .xmp selected with them.
export function filesFromInput(fileList) {
  const files = [...fileList];
  return groupFiles(files, files.filter(f => ext(f.name) === 'dop'), files.filter(f => ext(f.name) === 'xmp'));
}

function isImage(name) {
  return JPEG_EXT.includes(ext(name)) || RAW_EXT.includes(ext(name));
}

// A JPEG and a RAW sharing a key form one frame. Two files of the same kind are never merged:
// the second keeps its own full name as its key and becomes a frame of its own. Names without
// a copy suffix go first, so DSC04919.JPG keeps the key and DSC04919_1.JPG stands apart.
// Each group also gets the PhotoLab (.dop) and XMP (.xmp) sidecars of its files.
function groupFiles(files, dops = [], xmps = []) {
  const groups = new Map();
  const images = files.filter(f => isImage(f.name));
  const sorted = [...images.filter(f => frameKey(f.name) === baseName(f.name)),
                  ...images.filter(f => frameKey(f.name) !== baseName(f.name))];
  for (const f of sorted) {
    const slot = JPEG_EXT.includes(ext(f.name)) ? 'jpg' : 'raw';
    const key = [frameKey(f.name), baseName(f.name), f.name.toLowerCase()]
      .find(k => !groups.get(k)?.[slot]) ?? `${f.name.toLowerCase()}#${groups.size}`;
    if (!groups.has(key)) groups.set(key, { key, jpg: null, raw: null });
    groups.get(key)[slot] = f;
  }
  const dopByName = new Map(dops.map(d => [d.name.toLowerCase(), d]));
  const xmpByName = new Map(xmps.map(x => [x.name.toLowerCase(), x]));
  for (const g of groups.values()) {
    const members = [g.raw, g.jpg].filter(Boolean);
    g.dops = members.map(f => dopByName.get(f.name.toLowerCase() + '.dop')).filter(Boolean);
    const seen = new Set();
    g.xmps = [];
    for (const f of members) {
      for (const name of [f.name.toLowerCase() + '.xmp', baseName(f.name) + '.xmp']) {
        const x = xmpByName.get(name);
        if (x && !seen.has(x)) { seen.add(x); g.xmps.push(x); }
      }
    }
  }
  return [...groups.values()];
}

// Reads metadata (and RAW preview locations) for every frame, then sorts by capture time, then filename.
export async function scanFrames(groups, onProgress) {
  const frames = groups.map(g => ({
    key: g.key,
    name: (g.jpg || g.raw).name,
    jpg: g.jpg,
    raw: g.raw,
    dops: g.dops,
    xmps: g.xmps || [],
    rating: 0,       // the higher of the camera's and sidecar ratings; decides the Rated only layout
    sidecarRating: 0,// PhotoLab (.dop) or XMP (.xmp) sidecar rating
    time: '',        // "YYYY:MM:DD HH:MM:SS"
    subsec: '',
    orientation: 1,
    barePreview: false,
    exif: null,      // { model, focal, aperture, shutter, iso }
    previews: null,  // RAW-only frames: { sheet: {offset, length}, full: {offset, length} }
  }));

  let next = 0, done = 0;
  async function worker() {
    while (next < frames.length) {
      const f = frames[next++];
      try { await readFrame(f); } catch (e) { console.warn('scan failed', f.name, e); }
      try { await readSidecars(f); } catch (e) { console.warn('sidecar read failed', f.name, e); }
      onProgress?.(++done, frames.length);
    }
  }
  await Promise.all(Array.from({ length: SCAN_PARALLEL }, worker));

  frames.sort((a, b) => sortKey(a).localeCompare(sortKey(b)) || a.name.localeCompare(b.name));
  return frames;
}

// PhotoLab keeps its star rating in the .dop as `Rating = 2,`. XMP sidecars store `xmp:Rating="2"`
// or `<xmp:Rating>2</xmp:Rating>`. 0 (or -1 Rejected) means unrated, so it never clears a camera rating.
async function readSidecars(f) {
  for (const dop of f.dops) {
    const m = /^\s*Rating\s*=\s*(\d+)/m.exec(await dop.text());
    if (m) f.sidecarRating = Math.max(f.sidecarRating, Number(m[1]));
  }
  for (const xmp of f.xmps) {
    const m = /\bxmp:Rating\s*=\s*["'](-?\d+)["']|<xmp:Rating>\s*(-?\d+)\s*<\/xmp:Rating>/i.exec(await xmp.text());
    if (m) f.sidecarRating = Math.max(f.sidecarRating, Math.max(0, Number(m[1] ?? m[2])));
  }
  f.rating = Math.max(f.rating, f.sidecarRating);
}

function sortKey(f) {
  return f.time ? f.time + '.' + f.subsec.padEnd(3, '0') : '9999';
}

// With a RAW present, metadata and the sheet image both come from the RAW header and its
// small embedded preview: far less to read from a slow HDD than a full JPEG.
async function readFrame(f) {
  let head;
  if (!f.raw) {
    head = await f.jpg.slice(0, HEAD_BYTES).arrayBuffer();
  } else {
    const rawExt = ext(f.raw.name);
    head = await f.raw.slice(0, HEAD_BYTES).arrayBuffer();
    if (rawExt === 'raf') {
      f.previews = rafPreviews(head);
      // exifr does not read RAF; its metadata lives in the embedded JPEG.
      const p = f.previews.full;
      head = await f.raw.slice(p.offset, p.offset + HEAD_BYTES).arrayBuffer();
    } else if (rawExt === 'cr2') {
      f.previews = cr2Previews(head);
    } else {
      f.previews = await tiffPreviews(f.raw, head);
    }
  }
  const m = await exifr.parse(head, {
    xmp: true, mergeOutput: false, translateValues: false, reviveValues: false,
    ifd1: false, gps: false, interop: false,
  });
  if (!m) return;
  f.rating = Number(m.xmp?.Rating ?? m.ifd0?.Rating ?? 0) || 0;
  f.time = m.exif?.DateTimeOriginal || m.ifd0?.ModifyDate || '';
  f.subsec = String(m.exif?.SubSecTimeOriginal ?? '').trim();
  f.orientation = m.ifd0?.Orientation || 1;
  const iso = Array.isArray(m.exif?.ISO) ? m.exif.ISO[0] : m.exif?.ISO;
  f.exif = {
    model: String(m.ifd0?.Model ?? '').trim(),
    focal: Number(m.exif?.FocalLength) || 0,
    aperture: Number(m.exif?.FNumber) || 0,
    shutter: Number(m.exif?.ExposureTime) || 0,
    iso: Number(iso) || 0,
  };
  // For 180° rotation we can't tell from dimensions whether the browser already rotated the preview,
  // so check whether the embedded JPEG carries its own Orientation tag (RAF does; CR2/ARW don't).
  if (f.orientation === 3 && f.previews) {
    try {
      const p = f.previews.sheet;
      const buf = await f.raw.slice(p.offset, p.offset + Math.min(p.length, 4096)).arrayBuffer();
      const pm = await exifr.parse(buf, {
        ifd0: { pick: ['Orientation'] }, exif: false, xmp: false, ifd1: false, gps: false, interop: false,
      });
      f.barePreview = !(pm?.ifd0?.Orientation ?? pm?.Orientation);
    } catch {
      f.barePreview = true;
    }
  }
}

// RAF header: big-endian offset/length of the embedded JPEG at bytes 84/88.
function rafPreviews(head) {
  const v = new DataView(head);
  const p = { offset: v.getUint32(84), length: v.getUint32(88) };
  return { sheet: p, full: p };
}

// CR2 (TIFF): IFD#0 holds the embedded baseline JPEG preview under StripOffsets (0x0111) /
// StripByteCounts (0x0117). Do NOT follow nextIfdOffset: IFD#1 is a tiny 160x120 thumbnail, and
// IFD#2 / IFD#3 also set Compression=6 with StripOffsets on bodies like the EOS 5D Classic.
function cr2Previews(head) {
  const v = new DataView(head);
  const le = v.getUint16(0) === 0x4949;
  const off = v.getUint32(4, le);
  if (off + 2 > head.byteLength) throw new Error('CR2 IFD0 outside header');
  const n = v.getUint16(off, le);
  let offset = 0, length = 0;
  for (let i = 0; i < n; i++) {
    const e = off + 2 + i * 12;
    if (e + 12 > head.byteLength) break;
    const tag = v.getUint16(e, le);
    const type = v.getUint16(e + 2, le);
    const val = type === 3 ? v.getUint16(e + 8, le) : v.getUint32(e + 8, le);
    if (tag === 0x0111) offset = val;
    if (tag === 0x0117) length = val;
  }
  if (!offset || !length) throw new Error('no embedded preview');
  const p = { offset, length };
  return { sheet: p, full: p };
}

// ARW (TIFF): collect JPEGInterchangeFormat (0x0201/0x0202) along the IFD chain.
// Later IFDs can sit past the header slice; those are read with a small extra slice.
async function tiffPreviews(file, head) {
  const le = new DataView(head).getUint16(0) === 0x4949;
  const found = [];
  let off = new DataView(head).getUint32(4, le);
  for (let guard = 0; off && off < file.size && guard < 8; guard++) {
    let v = new DataView(head), base = 0;
    if (off + 4096 > head.byteLength) {
      v = new DataView(await file.slice(off, off + 4096).arrayBuffer());
      base = off;
    }
    const n = v.getUint16(off - base, le);
    let jo = 0, jl = 0;
    for (let i = 0; i < n; i++) {
      const e = off - base + 2 + i * 12;
      const tag = v.getUint16(e, le);
      if (tag === 0x0201) jo = v.getUint32(e + 8, le);
      if (tag === 0x0202) jl = v.getUint32(e + 8, le);
    }
    if (jo && jl) found.push({ offset: jo, length: jl });
    off = v.getUint32(off - base + 2 + n * 12, le);
  }
  if (!found.length) throw new Error('no embedded preview');
  found.sort((a, b) => a.length - b.length);
  const full = found[found.length - 1];
  const sheet = found.filter(p => p.length <= SHEET_PREVIEW_MAX).pop() || full;
  return { sheet, full };
}

// The JPEG to display. Sheet: the RAW's embedded preview when there is a RAW, else the JPEG.
// Full size (loupe): the JPEG when there is one, else the RAW's largest preview.
export function frameBlob(frame, size) {
  if (!frame.previews || (size === 'full' && frame.jpg)) return frame.jpg;
  const p = frame.previews[size];
  return frame.raw.slice(p.offset, p.offset + p.length, 'image/jpeg');
}

export function isBarePreview(frame, size) {
  return Boolean(frame.barePreview && frame.previews && !(size === 'full' && frame.jpg));
}
