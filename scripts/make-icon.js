// Generates FrameApp's icons without any dependencies:
//   assets/icon.png (256) + assets/icon.ico (256/64/48/32/16)   app icon
//   assets/tray.png (16) + tray@2x.png (32)                       tray icon
//   assets/tray-rec.png (16) + tray-rec@2x.png (32)               tray icon while recording
// Run with: npm run icons
'use strict';

const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}
function encodePng(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}

// Renders a shape function (u, v in 0..1 -> [r, g, b] or null) with 4x4 supersampling.
function render(size, sample) {
  const ss = 4;
  const buf = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (let j = 0; j < ss; j++) {
        for (let i = 0; i < ss; i++) {
          const c = sample((x + (i + 0.5) / ss) / size, (y + (j + 0.5) / ss) / size);
          if (c) { r += c[0]; g += c[1]; b += c[2]; a++; }
        }
      }
      const o = (y * size + x) * 4;
      if (a) {
        buf[o] = r / a;
        buf[o + 1] = g / a;
        buf[o + 2] = b / a;
        buf[o + 3] = (a / (ss * ss)) * 255;
      }
    }
  }
  return encodePng(size, buf);
}

// App icon: purple rounded square, white frame corners, red "record" dot.
function appIcon(u, v) {
  const inRounded = (x, y, x0, y0, x1, y1, r) => {
    const cx = Math.min(Math.max(x, x0 + r), x1 - r);
    const cy = Math.min(Math.max(y, y0 + r), y1 - r);
    return (x - cx) ** 2 + (y - cy) ** 2 <= r * r && x >= x0 && x <= x1 && y >= y0 && y <= y1;
  };
  if (!inRounded(u, v, 0.02, 0.02, 0.98, 0.98, 0.22)) return null;
  const t = (u + v) / 2;
  let col = [139 + (76 - 139) * t, 92 + (29 - 92) * t, 246 + (149 - 246) * t]; // #8b5cf6 -> #4c1d95
  const inset = 0.17; const len = 0.22; const thick = 0.065;
  const corner = [[0, 0], [1, 0], [0, 1], [1, 1]].some(([sx, sy]) => {
    const x = sx ? 1 - u : u;
    const y = sy ? 1 - v : v;
    return (x >= inset && x <= inset + len && y >= inset && y <= inset + thick)
      || (x >= inset && x <= inset + thick && y >= inset && y <= inset + len);
  });
  if (corner) col = [255, 255, 255];
  const d = Math.hypot(u - 0.5, v - 0.5);
  if (d <= 0.2) col = [255, 255, 255];
  if (d <= 0.15) col = [239, 68, 68];
  if (d <= 0.15 && Math.hypot(u - 0.45, v - 0.45) < 0.05) col = [255, 140, 140];
  return col;
}

// Tray icon while recording: red dot with a white ring.
function recIcon(u, v) {
  const d = Math.hypot(u - 0.5, v - 0.5);
  if (d > 0.48) return null;
  return d <= 0.36 ? [239, 68, 68] : [255, 255, 255];
}

const out = path.join(__dirname, '..', 'assets');
fs.mkdirSync(out, { recursive: true });
fs.writeFileSync(path.join(out, 'icon.png'), render(256, appIcon));
fs.writeFileSync(path.join(out, 'tray.png'), render(16, appIcon));
fs.writeFileSync(path.join(out, 'tray@2x.png'), render(32, appIcon));
fs.writeFileSync(path.join(out, 'tray-rec.png'), render(16, recIcon));
fs.writeFileSync(path.join(out, 'tray-rec@2x.png'), render(32, recIcon));

const sizes = [256, 64, 48, 32, 16];
const images = sizes.map((s) => render(s, appIcon));
const header = Buffer.alloc(6);
header.writeUInt16LE(0, 0);
header.writeUInt16LE(1, 2); // icon
header.writeUInt16LE(sizes.length, 4);
let offset = 6 + 16 * sizes.length;
const entries = sizes.map((s, i) => {
  const e = Buffer.alloc(16);
  e[0] = s === 256 ? 0 : s;
  e[1] = s === 256 ? 0 : s;
  e.writeUInt16LE(1, 4); // planes
  e.writeUInt16LE(32, 6); // bits per pixel
  e.writeUInt32LE(images[i].length, 8);
  e.writeUInt32LE(offset, 12);
  offset += images[i].length;
  return e;
});
fs.writeFileSync(path.join(out, 'icon.ico'), Buffer.concat([header, ...entries, ...images]));
console.log('Icons written to assets/');
