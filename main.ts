import { readFileSync, writeFileSync, readdirSync, mkdirSync, existsSync } from 'node:fs';
import { join, dirname, relative } from 'node:path';
import { inflateSync, deflateSync, constants } from 'node:zlib';

// Lossless PNG squeezer: decode the stored RGBA screenshot, then re-encode it
// in whichever legal PNG colour type and per-row filter choice produces the
// smallest file. Every pixel (including the colour of fully transparent
// pixels) round-trips exactly.

const crcTable = new Int32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  crcTable[n] = c;
}
function crc32(buf: Buffer, start: number, end: number): number {
  let c = 0xffffffff;
  for (let i = start; i < end; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out, 4, 8 + data.length), 8 + data.length);
  return out;
}

interface Image { width: number; height: number; rgba: Buffer }

function decodePng(buf: Buffer): Image {
  let width = 0, height = 0, colorType = 6;
  let palette: Buffer | null = null;
  let trns: Buffer | null = null;
  const idat: Buffer[] = [];
  let off = 8;
  while (off + 8 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('ascii', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    if (type === 'IHDR') {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      colorType = data[9];
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
    off += 12 + len;
  }
  const channels = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const px = Buffer.alloc(stride * height);
  let p = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[p++];
    const rowOff = y * stride;
    const prevOff = rowOff - stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? px[rowOff + x - channels] : 0;
      const b = y > 0 ? px[prevOff + x] : 0;
      const c = x >= channels && y > 0 ? px[prevOff + x - channels] : 0;
      let v = raw[p++];
      if (filter === 1) v = (v + a) & 0xff;
      else if (filter === 2) v = (v + b) & 0xff;
      else if (filter === 3) v = (v + ((a + b) >> 1)) & 0xff;
      else if (filter === 4) {
        const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
        v = (v + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
      }
      px[rowOff + x] = v;
    }
  }
  const rgba = Buffer.alloc(width * height * 4);
  for (let i = 0; i < width * height; i++) {
    const o = i * 4;
    if (colorType === 6) {
      rgba[o] = px[i * 4]; rgba[o + 1] = px[i * 4 + 1]; rgba[o + 2] = px[i * 4 + 2]; rgba[o + 3] = px[i * 4 + 3];
    } else if (colorType === 2) {
      rgba[o] = px[i * 3]; rgba[o + 1] = px[i * 3 + 1]; rgba[o + 2] = px[i * 3 + 2]; rgba[o + 3] = 255;
    } else if (colorType === 0) {
      rgba[o] = rgba[o + 1] = rgba[o + 2] = px[i]; rgba[o + 3] = 255;
    } else if (colorType === 4) {
      rgba[o] = rgba[o + 1] = rgba[o + 2] = px[i * 2]; rgba[o + 3] = px[i * 2 + 1];
    } else if (colorType === 3 && palette) {
      const idx = px[i];
      rgba[o] = palette[idx * 3]; rgba[o + 1] = palette[idx * 3 + 1]; rgba[o + 2] = palette[idx * 3 + 2];
      rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }
  return { width, height, rgba };
}

function filterRow(filter: number, row: Buffer, prev: Buffer | null, bpp: number, out: Buffer, outOff: number): number {
  let cost = 0;
  for (let x = 0; x < row.length; x++) {
    const a = x >= bpp ? row[x - bpp] : 0;
    const b = prev ? prev[x] : 0;
    const c = x >= bpp && prev ? prev[x - bpp] : 0;
    let pred = 0;
    if (filter === 1) pred = a;
    else if (filter === 2) pred = b;
    else if (filter === 3) pred = (a + b) >> 1;
    else if (filter === 4) {
      const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c);
      pred = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
    }
    const v = (row[x] - pred) & 0xff;
    out[outOff + x] = v;
    cost += v < 128 ? v : 256 - v;
  }
  return cost;
}

function filteredData(pixels: Buffer, width: number, height: number, bpp: number, mode: number): Buffer {
  const stride = width * bpp;
  const out = Buffer.alloc((stride + 1) * height);
  const scratch = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const row = pixels.subarray(y * stride, (y + 1) * stride) as Buffer;
    const prev = y > 0 ? (pixels.subarray((y - 1) * stride, y * stride) as Buffer) : null;
    const outOff = y * (stride + 1);
    if (mode === 1) {
      out[outOff] = 4;
      filterRow(4, row, prev, bpp, out, outOff + 1);
    } else {
      let bestFilter = 0;
      let bestCost = Infinity;
      for (let f = 0; f <= 4; f++) {
        const cost = filterRow(f, row, prev, bpp, scratch, 0);
        if (cost < bestCost) { bestCost = cost; bestFilter = f; }
      }
      out[outOff] = bestFilter;
      filterRow(bestFilter, row, prev, bpp, out, outOff + 1);
    }
  }
  return out;
}

function encodeCandidate(img: Image, colorType: number, pixels: Buffer, plte: Buffer | null, trns: Buffer | null): Buffer {
  const bpp = colorType === 0 || colorType === 3 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  let best: Buffer | null = null;
  for (const mode of [0, 1]) {
    const data = filteredData(pixels, img.width, img.height, bpp, mode);
    for (const strategy of [constants.Z_FILTERED, constants.Z_DEFAULT_STRATEGY]) {
      const comp = deflateSync(data, { level: 9, strategy, memLevel: 9 });
      if (!best || comp.length < best.length) best = comp;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(img.width, 0);
  ihdr.writeUInt32BE(img.height, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  const parts = [Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr)];
  if (plte) parts.push(chunk('PLTE', plte));
  if (trns) parts.push(chunk('tRNS', trns));
  parts.push(chunk('IDAT', best as Buffer));
  parts.push(chunk('IEND', Buffer.alloc(0)));
  return Buffer.concat(parts);
}

function squeeze(img: Image): Buffer {
  const { width, height, rgba } = img;
  const n = width * height;
  let allOpaque = true;
  let allGrey = true;
  const counts = new Map<number, number>();
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    const r = rgba[o], g = rgba[o + 1], b = rgba[o + 2], a = rgba[o + 3];
    if (a !== 255) allOpaque = false;
    if (r !== g || g !== b) allGrey = false;
    if (counts.size <= 256) {
      const key = ((r << 24) | (g << 16) | (b << 8) | a) >>> 0;
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }
  const candidates: Buffer[] = [];
  if (counts.size <= 256) {
    const entries = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0] - y[0]);
    const indexOf = new Map<number, number>();
    const plte = Buffer.alloc(entries.length * 3);
    const alphas: number[] = [];
    entries.forEach(([key], idx) => {
      indexOf.set(key, idx);
      plte[idx * 3] = (key >>> 24) & 0xff;
      plte[idx * 3 + 1] = (key >>> 16) & 0xff;
      plte[idx * 3 + 2] = (key >>> 8) & 0xff;
      alphas.push(key & 0xff);
    });
    let trnsLen = alphas.length;
    while (trnsLen > 0 && alphas[trnsLen - 1] === 255) trnsLen--;
    const trns = trnsLen > 0 ? Buffer.from(alphas.slice(0, trnsLen)) : null;
    const idx = Buffer.alloc(n);
    for (let i = 0; i < n; i++) {
      const o = i * 4;
      idx[i] = indexOf.get(((rgba[o] << 24) | (rgba[o + 1] << 16) | (rgba[o + 2] << 8) | rgba[o + 3]) >>> 0) as number;
    }
    candidates.push(encodeCandidate(img, 3, idx, plte, trns));
  }
  if (allGrey && allOpaque) {
    const grey = Buffer.alloc(n);
    for (let i = 0; i < n; i++) grey[i] = rgba[i * 4];
    candidates.push(encodeCandidate(img, 0, grey, null, null));
  }
  if (allGrey && !allOpaque) {
    const ga = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) { ga[i * 2] = rgba[i * 4]; ga[i * 2 + 1] = rgba[i * 4 + 3]; }
    candidates.push(encodeCandidate(img, 4, ga, null, null));
  }
  if (allOpaque) {
    const rgb = Buffer.alloc(n * 3);
    for (let i = 0; i < n; i++) { rgb[i * 3] = rgba[i * 4]; rgb[i * 3 + 1] = rgba[i * 4 + 1]; rgb[i * 3 + 2] = rgba[i * 4 + 2]; }
    candidates.push(encodeCandidate(img, 2, rgb, null, null));
  } else {
    candidates.push(encodeCandidate(img, 6, rgba, null, null));
  }
  let best = candidates[0];
  for (const c of candidates) if (c.length < best.length) best = c;
  return best;
}

function findImages(dir: string, acc: string[]): void {
  for (const name of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, name.name);
    if (name.isDirectory()) findImages(p, acc);
    else if (name.name === 'image.png') acc.push(p);
  }
}

const inputDir = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const outputDir = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const files: string[] = [];
if (existsSync(inputDir)) findImages(inputDir, files);
files.sort();
for (const file of files) {
  const img = decodePng(readFileSync(file));
  const out = squeeze(img);
  const dest = join(outputDir, relative(inputDir, file));
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, out);
}
