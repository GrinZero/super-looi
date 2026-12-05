import { deflateSync } from "node:zlib";

// Minimal zero-dependency QR Code (Byte mode, ECC Level L, Versions 1..16) + PNG Data URI renderer.
// Capacity at Version 16-L is 586 bytes, sufficient for looi-orca://pair/v1/... payloads (~290-360 bytes).
const ECC_CODEWORDS_L = [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18, 20, 24, 26, 30, 22, 24];
const NUM_BLOCKS_L = [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4, 4, 4, 4, 4, 6, 6];
const ALIGN_POS: readonly (readonly number[])[] = [
  [], [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38],
  [6, 24, 42], [6, 26, 46], [6, 28, 50], [6, 30, 54], [6, 32, 58],
  [6, 34, 62], [6, 26, 46, 66], [6, 26, 48, 70], [6, 26, 50, 74],
];

function gfMul(x: number, y: number): number {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    if (((y >>> i) & 1) !== 0) z ^= x;
  }
  return z;
}

function rsDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      result[j] = gfMul(result[j]!, root);
      if (j + 1 < degree) result[j]! ^= result[j + 1]!;
    }
    root = gfMul(root, 0x02);
  }
  return result;
}

function rsRemainder(data: Uint8Array, divisor: Uint8Array): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (const b of data) {
    const factor = b ^ result[0]!;
    result.copyWithin(0, 1);
    result[result.length - 1] = 0;
    for (let i = 0; i < divisor.length; i++) {
      result[i]! ^= gfMul(divisor[i]!, factor);
    }
  }
  return result;
}

function numRawDataModules(ver: number): number {
  let res = (16 * ver + 128) * ver + 64;
  if (ver >= 2) {
    const numAlign = Math.floor(ver / 7) + 2;
    res -= (25 * numAlign - 10) * numAlign - 55;
    if (ver >= 7) res -= 36;
  }
  return res;
}

function dataCapacityBytesL(ver: number): number {
  const totalCodewords = Math.floor(numRawDataModules(ver) / 8);
  return totalCodewords - ECC_CODEWORDS_L[ver]! * NUM_BLOCKS_L[ver]!;
}

function encodeDataBits(bytes: Uint8Array, ver: number): Uint8Array {
  const capBytes = dataCapacityBytesL(ver);
  const capBits = capBytes * 8;
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1);
  };
  pushBits(0b0100, 4); // Byte mode
  pushBits(bytes.length, ver >= 10 ? 16 : 8);
  for (const b of bytes) pushBits(b, 8);
  pushBits(0, Math.min(4, capBits - bits.length));
  while (bits.length % 8 !== 0) bits.push(0);
  for (let pad = 0xec; bits.length < capBits; pad ^= 0xec ^ 0x11) pushBits(pad, 8);
  const out = new Uint8Array(capBytes);
  for (let i = 0; i < capBytes; i++) {
    let val = 0;
    for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b]!;
    out[i] = val;
  }
  return out;
}

function interleaveEcc(data: Uint8Array, ver: number): Uint8Array {
  const blocks = NUM_BLOCKS_L[ver]!;
  const eccLen = ECC_CODEWORDS_L[ver]!;
  const rawTotal = Math.floor(numRawDataModules(ver) / 8);
  const shortLen = Math.floor(rawTotal / blocks);
  const numShort = blocks - (rawTotal % blocks);
  const shortDataLen = shortLen - eccLen;
  const divisor = rsDivisor(eccLen);
  const dataBlocks: Uint8Array[] = [];
  const eccBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let i = 0; i < blocks; i++) {
    const len = shortDataLen + (i < numShort ? 0 : 1);
    const blk = data.subarray(offset, offset + len);
    offset += len;
    dataBlocks.push(blk);
    eccBlocks.push(rsRemainder(blk, divisor));
  }
  const result = new Uint8Array(rawTotal);
  let k = 0;
  for (let i = 0; i < shortDataLen + 1; i++) {
    for (let j = 0; j < blocks; j++) {
      if (i < dataBlocks[j]!.length) result[k++] = dataBlocks[j]![i]!;
    }
  }
  for (let i = 0; i < eccLen; i++) {
    for (let j = 0; j < blocks; j++) result[k++] = eccBlocks[j]![i]!;
  }
  return result;
}

function createQrMatrix(text: string): { size: number; modules: Uint8Array } {
  const bytes = new TextEncoder().encode(text);
  let ver = 1;
  while (ver <= 16) {
    const headerBits = 4 + (ver >= 10 ? 16 : 8);
    if (bytes.length * 8 + headerBits <= dataCapacityBytesL(ver) * 8) break;
    ver++;
  }
  if (ver > 16) throw new Error(`QR payload too large (${bytes.length} bytes)`);

  const size = ver * 4 + 17;
  const grid = new Uint8Array(size * size);
  const isFunc = new Uint8Array(size * size);
  const setFn = (x: number, y: number, dark: boolean) => {
    grid[y * size + x] = dark ? 1 : 0;
    isFunc[y * size + x] = 1;
  };
  const drawFinder = (cx: number, cy: number) => {
    for (let dy = -4; dy <= 4; dy++) {
      for (let dx = -4; dx <= 4; dx++) {
        const x = cx + dx;
        const y = cy + dy;
        if (x < 0 || y < 0 || x >= size || y >= size) continue;
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFn(x, y, dist !== 2 && dist !== 4);
      }
    }
  };
  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0);
    setFn(i, 6, i % 2 === 0);
  }
  const align = ALIGN_POS[ver]!;
  for (const ay of align) {
    for (const ax of align) {
      if ((ax === 6 && ay === 6) || (ax === 6 && ay >= size - 8) || (ax >= size - 8 && ay === 6)) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          setFn(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false);
      setFn(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) setFn(i, 8, false);
  for (let i = size - 7; i < size; i++) setFn(8, i, false);
  setFn(8, size - 8, true);

  if (ver >= 7) {
    let rem = ver;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (ver << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const bit = ((bits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFn(a, b, bit);
      setFn(b, a, bit);
    }
  }

  const allCodewords = interleaveEcc(encodeDataBits(bytes, ver), ver);
  let bitIdx = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        const upward = ((right + 1) & 2) === 0;
        const y = upward ? size - 1 - vert : vert;
        if (!isFunc[y * size + x]! && bitIdx < allCodewords.length * 8) {
          const bit = ((allCodewords[bitIdx >>> 3]! >>> (7 - (bitIdx & 7))) & 1) !== 0;
          const masked = bit !== (((x + y) % 2) === 0); // Mask 0
          grid[y * size + x] = masked ? 1 : 0;
          bitIdx++;
        }
      }
    }
  }

  // Format bits for ECC Level L (01) + Mask 0 (000) -> BCH = 0b111011111000100
  const fmt = 0b111011111000100;
  for (let i = 0; i <= 5; i++) setFn(8, i, ((fmt >>> i) & 1) !== 0);
  setFn(8, 7, ((fmt >>> 6) & 1) !== 0);
  setFn(8, 8, ((fmt >>> 7) & 1) !== 0);
  setFn(7, 8, ((fmt >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i++) setFn(14 - i, 8, ((fmt >>> i) & 1) !== 0);
  for (let i = 0; i < 8; i++) setFn(size - 1 - i, 8, ((fmt >>> i) & 1) !== 0);
  for (let i = 8; i < 15; i++) setFn(8, size - 15 + i, ((fmt >>> i) & 1) !== 0);

  return { size, modules: grid };
}

function pngCrc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i]!;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, "ascii");
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(pngCrc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

export function renderQrPngDataUrl(text: string, scale = 4, quietZone = 4): string {
  const { size, modules } = createQrMatrix(text);
  const dim = (size + quietZone * 2) * scale;
  const raw = Buffer.alloc((dim + 1) * dim, 255);
  for (let py = 0; py < dim; py++) {
    const row = py * (dim + 1);
    raw[row] = 0;
    const my = Math.floor(py / scale) - quietZone;
    if (my < 0 || my >= size) continue;
    for (let px = 0; px < dim; px++) {
      const mx = Math.floor(px / scale) - quietZone;
      if (mx >= 0 && mx < size && modules[my * size + mx] === 1) {
        raw[row + 1 + px] = 0;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(dim, 0);
  ihdr.writeUInt32BE(dim, 4);
  ihdr[8] = 8; // 8-bit grayscale
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", deflateSync(raw, { level: 6 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  return `data:image/png;base64,${png.toString("base64")}`;
}
