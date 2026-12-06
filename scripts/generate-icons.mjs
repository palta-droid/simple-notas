// Genera los íconos PNG de la PWA en public/ sin dependencias (rasteriza a mano y codifica PNG con zlib).
// Uso: node scripts/generate-icons.mjs
import { deflateSync } from "node:zlib";
import { writeFileSync, mkdirSync } from "node:fs";

const BG = [0xc2, 0x41, 0x0c]; // --accent de la UI
const FG = [0xff, 0xff, 0xff];
const CHECK = [[0.29, 0.52], [0.44, 0.67], [0.72, 0.37]]; // ✓ en coordenadas 0..1
const STROKE = 0.085;

const distSeg = (px, py, [ax, ay], [bx, by]) => {
  const dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - ax - t * dx, py - ay - t * dy);
};
// Rectángulo redondeado de lado 1 con radio r (r = 0: cuadrado completo, para íconos "maskable").
const inRoundRect = (x, y, r) => {
  if (r <= 0) return true;
  const cx = Math.min(Math.max(x, r), 1 - r), cy = Math.min(Math.max(y, r), 1 - r);
  return Math.hypot(x - cx, y - cy) <= r;
};

function render(size, { radius, scale }) {
  const SS = 4; // supermuestreo 4x4 para antialiasing
  const px = Buffer.alloc(size * size * 4);
  const pts = CHECK.map(([x, y]) => [0.5 + (x - 0.5) * scale, 0.5 + (y - 0.5) * scale]);
  for (let j = 0; j < size; j++) for (let i = 0; i < size; i++) {
    let bg = 0, fg = 0;
    for (let sj = 0; sj < SS; sj++) for (let si = 0; si < SS; si++) {
      const x = (i + (si + 0.5) / SS) / size, y = (j + (sj + 0.5) / SS) / size;
      if (!inRoundRect(x, y, radius)) continue;
      bg++;
      if (Math.min(distSeg(x, y, pts[0], pts[1]), distSeg(x, y, pts[1], pts[2])) <= (STROKE * scale) / 2) fg++;
    }
    const o = (j * size + i) * 4, a = bg / (SS * SS), f = bg ? fg / bg : 0;
    for (let c = 0; c < 3; c++) px[o + c] = Math.round(BG[c] * (1 - f) + FG[c] * f);
    px[o + 3] = Math.round(a * 255);
  }
  return png(size, px);
}

const CRC = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c; });
const crc32 = (buf) => { let c = -1; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; };
const chunk = (type, data) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};
function png(size, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 6; // 8 bits, RGBA
  const raw = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]);
}

const out = new URL("../public/", import.meta.url);
mkdirSync(out, { recursive: true });
writeFileSync(new URL("icon-192.png", out), render(192, { radius: 0.22, scale: 1 }));
writeFileSync(new URL("icon-512.png", out), render(512, { radius: 0.22, scale: 1 }));
writeFileSync(new URL("icon-maskable-512.png", out), render(512, { radius: 0, scale: 0.8 }));
console.log("Íconos generados en public/");
