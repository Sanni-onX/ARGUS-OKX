/**
 * Generates the ARGUS avatar (assets/argus-avatar.png) — the watchman's eye,
 * amber on dark charcoal, matching the dashboard theme. No dependencies:
 * pixels are drawn procedurally and encoded as PNG by hand (zlib is built in).
 *
 * Run: npx tsx scripts/gen-avatar.mts
 */
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const S = 512;
const CX = S / 2, CY = S / 2;

type RGB = [number, number, number];
const BG: RGB = [14, 17, 22];        // #0e1116 charcoal
const AMBER: RGB = [232, 176, 75];   // #e8b04b
const AMBER_DEEP: RGB = [138, 106, 47];
const PUPIL: RGB = [10, 12, 16];
const HIGHLIGHT: RGB = [247, 227, 180];

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const mix = (a: RGB, b: RGB, t: number): RGB => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
  a[2] + (b[2] - a[2]) * t,
];
/** soft-edged disc coverage: 1 inside radius, fades over `soft` px */
const disc = (r: number, radius: number, soft = 1.6) => clamp01((radius - r) / soft);

const px = Buffer.alloc(S * S * 4);
for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    const dx = x - CX + 0.5;
    const dy = y - CY + 0.5;
    const r = Math.hypot(dx, dy);

    let c: RGB = BG;

    // faint radial glow behind everything
    c = mix(c, AMBER_DEEP, 0.16 * clamp01(1 - r / 250) ** 2);

    // iris: amber, darker toward its rim
    const irisT = clamp01(r / 150);
    const irisColor = mix(AMBER, AMBER_DEEP, irisT * irisT * 0.85);
    c = mix(c, irisColor, disc(r, 150));

    // pupil
    c = mix(c, PUPIL, disc(r, 60));

    // highlight dot (upper-left of iris)
    const rh = Math.hypot(x - (CX - 54) + 0.5, y - (CY - 58) + 0.5);
    c = mix(c, HIGHLIGHT, 0.9 * disc(rh, 20, 2));

    // outer watch-ring
    const ring = clamp01((8 - Math.abs(r - 226)) / 1.8);
    c = mix(c, AMBER, ring);

    const i = (y * S + x) * 4;
    px[i] = Math.round(c[0]);
    px[i + 1] = Math.round(c[1]);
    px[i + 2] = Math.round(c[2]);
    px[i + 3] = 255;
  }
}

// ---- minimal PNG encoder (RGBA8, no filtering) ----
const CRC_TABLE = new Uint32Array(256).map((_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const head = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const out = Buffer.alloc(8 + data.length + 4);
  out.writeUInt32BE(data.length, 0);
  head.copy(out, 4);
  out.writeUInt32BE(crc32(head), 8 + data.length);
  return out;
}

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(S, 0);
ihdr.writeUInt32BE(S, 4);
ihdr[8] = 8;  // bit depth
ihdr[9] = 6;  // color type RGBA
// bytes 10-12: compression/filter/interlace = 0

const raw = Buffer.alloc(S * (1 + S * 4));
for (let y = 0; y < S; y++) {
  raw[y * (1 + S * 4)] = 0; // filter: none
  px.copy(raw, y * (1 + S * 4) + 1, y * S * 4, (y + 1) * S * 4);
}

const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk("IHDR", ihdr),
  chunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
  chunk("IEND", Buffer.alloc(0)),
]);

const out = path.resolve(import.meta.dirname, "..", "assets", "argus-avatar.png");
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, png);
console.log(`${out} — ${(png.length / 1024).toFixed(1)} KB, ${S}x${S}`);
