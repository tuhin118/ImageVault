import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const OUTPUT_DIR = path.resolve(process.cwd(), 'icons');

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i++) {
    crc = CRC_TABLE[(crc ^ buffer[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function makeChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);

  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);

  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePNG(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter None
    rgba.copy(raw, rowStart + 1, y * stride, (y + 1) * stride);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });

  return Buffer.concat([
    signature,
    makeChunk('IHDR', ihdr),
    makeChunk('IDAT', compressed),
    makeChunk('IEND', Buffer.alloc(0))
  ]);
}

function roundedBoxSDF(px, py, halfW, halfH, radius) {
  const qx = Math.abs(px) - halfW + radius;
  const qy = Math.abs(py) - halfH + radius;
  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  return Math.hypot(outX, outY) + Math.min(Math.max(qx, qy), 0) - radius;
}

function mixChannel(a, b, t) {
  return Math.round(a + (b - a) * Math.max(0, Math.min(1, t)));
}

function renderIcon(size, maskable = false) {
  const rgba = Buffer.alloc(size * size * 4);
  const scale = maskable ? 0.78 : 1.0;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      // Normalized coords in [-1, 1]
      const nx = ((x + 0.5) / size) * 2 - 1;
      const ny = ((y + 0.5) / size) * 2 - 1;

      // Background (#05070A -> subtle #063D2A radial glow)
      const distCenter = Math.hypot(nx, ny);
      const glow = Math.max(0, 1 - distCenter * 1.15);
      let r = mixChannel(5, 6, glow * 0.85);
      let g = mixChannel(7, 61, glow * 0.85);
      let b = mixChannel(10, 42, glow * 0.85);
      let a = 255;

      if (!maskable) {
        const bgDist = roundedBoxSDF(nx, ny, 0.96, 0.96, 0.42);
        const bgAlpha = Math.max(0, Math.min(1, 0.5 - bgDist * size * 0.5));
        a = Math.round(bgAlpha * 255);
      }

      // Scaled foreground coordinates
      const sx = nx / scale;
      const sy = ny / scale;

      // Outer vault frame
      const frameDist = roundedBoxSDF(sx, sy, 0.56, 0.56, 0.24);
      const frameEdge = Math.abs(frameDist) - 0.042;
      const frameAlpha = Math.max(0, Math.min(1, 0.5 - frameEdge * size * 0.45));

      // Center lens ring
      const ringDist = Math.abs(Math.hypot(sx, sy) - 0.28) - 0.042;
      const ringAlpha = Math.max(0, Math.min(1, 0.5 - ringDist * size * 0.45));

      // Center core dot
      const coreDist = Math.hypot(sx, sy) - 0.09;
      const coreAlpha = Math.max(0, Math.min(1, 0.5 - coreDist * size * 0.45));

      // Viewfinder dot
      const dotDist = Math.hypot(sx - 0.34, sy + 0.34) - 0.055;
      const dotAlpha = Math.max(0, Math.min(1, 0.5 - dotDist * size * 0.45));

      const neonCoverage = Math.max(frameAlpha, ringAlpha, coreAlpha, dotAlpha);
      if (neonCoverage > 0) {
        r = mixChannel(r, 0, neonCoverage);
        g = mixChannel(g, 255, neonCoverage);
        b = mixChannel(b, 136, neonCoverage);
      }

      const idx = (y * size + x) * 4;
      rgba[idx] = r;
      rgba[idx + 1] = g;
      rgba[idx + 2] = b;
      rgba[idx + 3] = a;
    }
  }

  return encodePNG(size, size, rgba);
}

fs.mkdirSync(OUTPUT_DIR, { recursive: true });

const targets = [
  { file: 'icon-192.png', size: 192, maskable: false },
  { file: 'icon-512.png', size: 512, maskable: false },
  { file: 'icon-maskable-512.png', size: 512, maskable: true },
  { file: 'apple-touch-icon.png', size: 180, maskable: true }
];

for (const target of targets) {
  const pngBuffer = renderIcon(target.size, target.maskable);
  const outPath = path.join(OUTPUT_DIR, target.file);
  fs.writeFileSync(outPath, pngBuffer);
  console.log(`Generated ${path.relative(process.cwd(), outPath)} (${pngBuffer.length} bytes)`);
}
