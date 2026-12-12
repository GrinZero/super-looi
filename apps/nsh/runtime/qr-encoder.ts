import { QR_VERSION_SPECS } from "./qr-version-specs.js";

function encodeUtf8Bytes(input: string): Uint8Array {
  if (typeof TextEncoder !== "undefined") {
    return new TextEncoder().encode(input);
  }
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i += 1) {
    let code = input.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < input.length) {
      const low = input.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        code = ((code - 0xd800) << 10) + (low - 0xdc00) + 0x10000;
        i += 1;
      }
    }
    if (code <= 0x7f) {
      bytes.push(code);
    } else if (code <= 0x7ff) {
      bytes.push(0xc0 | (code >>> 6), 0x80 | (code & 0x3f));
    } else if (code <= 0xffff) {
      bytes.push(
        0xe0 | (code >>> 12),
        0x80 | ((code >>> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    } else {
      bytes.push(
        0xf0 | (code >>> 18),
        0x80 | ((code >>> 12) & 0x3f),
        0x80 | ((code >>> 6) & 0x3f),
        0x80 | (code & 0x3f),
      );
    }
  }
  return Uint8Array.from(bytes);
}

function gfMultiply(x: number, y: number): number {
  let result = 0;
  for (let i = 7; i >= 0; i -= 1) {
    result = (result << 1) ^ ((result >>> 7) * 0x11d);
    result ^= ((y >>> i) & 1) * x;
  }
  return result;
}

function buildReedSolomonDivisor(degree: number): Uint8Array {
  const result = new Uint8Array(degree);
  result[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i += 1) {
    for (let j = 0; j < degree; j += 1) {
      result[j] = gfMultiply(result[j]!, root);
      if (j + 1 < degree) {
        result[j] ^= result[j + 1]!;
      }
    }
    root = gfMultiply(root, 0x02);
  }
  return result;
}

function computeReedSolomonRemainder(
  data: Uint8Array,
  divisor: Uint8Array,
): Uint8Array {
  const result = new Uint8Array(divisor.length);
  for (let i = 0; i < data.length; i += 1) {
    const factor = data[i]! ^ result[0]!;
    result.copyWithin(0, 1);
    result[divisor.length - 1] = 0;
    for (let j = 0; j < divisor.length; j += 1) {
      result[j] ^= gfMultiply(divisor[j]!, factor);
    }
  }
  return result;
}

function appendBits(target: number[], value: number, bitLength: number): void {
  for (let i = bitLength - 1; i >= 0; i -= 1) {
    target.push((value >>> i) & 1);
  }
}

function maskBit(mask: number, row: number, col: number): boolean {
  switch (mask) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
    default:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
  }
}

function drawFormatBits(
  modules: boolean[][],
  isFunction: boolean[][],
  ecLevelBits: number,
  mask: number,
): void {
  const size = modules.length;
  const data5 = (ecLevelBits << 3) | mask;
  let rem = data5 << 10;
  for (let i = 14; i >= 10; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  const bits = ((data5 << 10) | rem) ^ 0x5412;

  const setFn = (col: number, row: number, dark: boolean) => {
    modules[row]![col] = dark;
    isFunction[row]![col] = true;
  };

  for (let i = 0; i <= 5; i += 1) setFn(8, i, ((bits >>> i) & 1) !== 0);
  setFn(8, 7, ((bits >>> 6) & 1) !== 0);
  setFn(8, 8, ((bits >>> 7) & 1) !== 0);
  setFn(7, 8, ((bits >>> 8) & 1) !== 0);
  for (let i = 9; i < 15; i += 1) setFn(14 - i, 8, ((bits >>> i) & 1) !== 0);

  for (let i = 0; i < 8; i += 1) {
    setFn(size - 1 - i, 8, ((bits >>> i) & 1) !== 0);
  }
  for (let i = 8; i < 15; i += 1) {
    setFn(8, size - 15 + i, ((bits >>> i) & 1) !== 0);
  }
  setFn(8, size - 8, true);
}

function drawVersionInfo(
  modules: boolean[][],
  isFunction: boolean[][],
  version: number,
): void {
  if (version < 7) return;
  const size = modules.length;
  let rem = version << 12;
  for (let i = 17; i >= 12; i -= 1) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  const bits = (version << 12) | rem;
  for (let i = 0; i < 6; i += 1) {
    for (let j = 0; j < 3; j += 1) {
      const dark = ((bits >>> (i * 3 + j)) & 1) !== 0;
      modules[i]![size - 11 + j] = dark;
      isFunction[i]![size - 11 + j] = true;
      modules[size - 11 + j]![i] = dark;
      isFunction[size - 11 + j]![i] = true;
    }
  }
}

function computePenaltyScore(modules: readonly (readonly boolean[])[]): number {
  const size = modules.length;
  let penalty = 0;

  // Rule 1: runs of >= 5 identical modules in row/col
  for (let r = 0; r < size; r += 1) {
    let runColor = modules[r]![0]!;
    let runLen = 1;
    for (let c = 1; c < size; c += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
  }
  for (let c = 0; c < size; c += 1) {
    let runColor = modules[0]![c]!;
    let runLen = 1;
    for (let r = 1; r < size; r += 1) {
      if (modules[r]![c] === runColor) {
        runLen += 1;
        if (runLen === 5) penalty += 3;
        else if (runLen > 5) penalty += 1;
      } else {
        runColor = modules[r]![c]!;
        runLen = 1;
      }
    }
  }

  // Rule 2: 2x2 solid blocks
  for (let r = 0; r < size - 1; r += 1) {
    for (let c = 0; c < size - 1; c += 1) {
      const color = modules[r]![c]!;
      if (
        color === modules[r]![c + 1] &&
        color === modules[r + 1]![c] &&
        color === modules[r + 1]![c + 1]
      ) {
        penalty += 3;
      }
    }
  }

  // Rule 3: 1:1:3:1:1 finder-like patterns preceded or followed by 4 light modules
  const matchesRule3At = (line: readonly boolean[], start: number): boolean => {
    const patA = [true, false, true, true, true, false, true, false, false, false, false];
    const patB = [false, false, false, false, true, false, true, true, true, false, true];
    let okA = true;
    let okB = true;
    for (let k = 0; k < 11; k += 1) {
      if (line[start + k] !== patA[k]) okA = false;
      if (line[start + k] !== patB[k]) okB = false;
      if (!okA && !okB) return false;
    }
    return true;
  };
  for (let r = 0; r < size; r += 1) {
    const row = modules[r]!;
    for (let c = 0; c <= size - 11; c += 1) {
      if (matchesRule3At(row, c)) penalty += 40;
    }
  }
  for (let c = 0; c < size; c += 1) {
    const colLine: boolean[] = [];
    for (let r = 0; r < size; r += 1) colLine.push(modules[r]![c]!);
    for (let r = 0; r <= size - 11; r += 1) {
      if (matchesRule3At(colLine, r)) penalty += 40;
    }
  }

  // Rule 4: dark/light balance
  let darkCount = 0;
  for (let r = 0; r < size; r += 1) {
    for (let c = 0; c < size; c += 1) {
      if (modules[r]![c]) darkCount += 1;
    }
  }
  const total = size * size;
  const k = Math.ceil((Math.abs(darkCount * 20 - total * 10) + total - 1) / total) - 1;
  if (k > 0) penalty += k * 10;

  return penalty;
}

/**
 * Encodes an ASCII / UTF-8 string into an ISO/IEC 18004 boolean module matrix
 * (`true` = dark module, `false` = light module), supporting Versions 1–9 (up to 230 UTF-8 bytes).
 */
export function encodeQrMatrix(text: string): boolean[][] {
  const payload = encodeUtf8Bytes(text);
  const spec = QR_VERSION_SPECS.find(
    (item) => payload.length + (item.version < 10 ? 2 : 3) <= item.totalDataCodewords,
  );
  if (!spec) {
    throw Object.assign(
      new Error(
        `[stage=qr.encode code=ERR_QR_PAYLOAD_TOO_LONG] QR payload (${payload.length} bytes) exceeds 2953-byte capacity`,
      ),
      { stage: "qr.encode", code: "ERR_QR_PAYLOAD_TOO_LONG" },
    );
  }

  const capacityBits = spec.totalDataCodewords * 8;
  const bits: number[] = [];
  appendBits(bits, 0b0100, 4); // Byte mode indicator
  appendBits(bits, payload.length, spec.version < 10 ? 8 : 16);
  for (let i = 0; i < payload.length; i += 1) {
    appendBits(bits, payload[i]!, 8);
  }
  appendBits(bits, 0, Math.min(4, capacityBits - bits.length));
  appendBits(bits, 0, (8 - (bits.length % 8)) % 8);

  const dataCodewords = new Uint8Array(spec.totalDataCodewords);
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let b = 0; b < 8; b += 1) {
      byte = (byte << 1) | bits[i + b]!;
    }
    dataCodewords[i >>> 3] = byte;
  }
  let padToggle = 0;
  for (let idx = bits.length >>> 3; idx < spec.totalDataCodewords; idx += 1) {
    dataCodewords[idx] = padToggle === 0 ? 0xec : 0x11;
    padToggle ^= 1;
  }

  const shortLength = Math.floor(spec.totalDataCodewords / spec.numBlocks);
  const shortBlocks = spec.numBlocks - (spec.totalDataCodewords % spec.numBlocks);
  const rsDivisor = buildReedSolomonDivisor(spec.ecCodewordsPerBlock);
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;
  for (let b = 0; b < spec.numBlocks; b += 1) {
    const length = shortLength + (b >= shortBlocks ? 1 : 0);
    const slice = dataCodewords.subarray(offset, offset + length);
    offset += length;
    dataBlocks.push(slice);
    ecBlocks.push(computeReedSolomonRemainder(slice, rsDivisor));
  }

  const allCodewords: number[] = [];
  for (let i = 0; i < dataBlocks[dataBlocks.length - 1]!.length; i += 1) {
    for (let b = 0; b < spec.numBlocks; b += 1) {
      if (i < dataBlocks[b]!.length) allCodewords.push(dataBlocks[b]![i]!);
    }
  }
  for (let i = 0; i < spec.ecCodewordsPerBlock; i += 1) {
    for (let b = 0; b < spec.numBlocks; b += 1) {
      allCodewords.push(ecBlocks[b]![i]!);
    }
  }

  const size = spec.size;
  const baseModules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false),
  );

  const setFn = (col: number, row: number, dark: boolean) => {
    if (col < 0 || col >= size || row < 0 || row >= size) return;
    baseModules[row]![col] = dark;
    isFunction[row]![col] = true;
  };

  const drawFinder = (centerCol: number, centerRow: number) => {
    for (let dy = -4; dy <= 4; dy += 1) {
      for (let dx = -4; dx <= 4; dx += 1) {
        const dist = Math.max(Math.abs(dx), Math.abs(dy));
        setFn(centerCol + dx, centerRow + dy, dist !== 2 && dist !== 4);
      }
    }
  };

  drawFinder(3, 3);
  drawFinder(size - 4, 3);
  drawFinder(3, size - 4);

  for (let i = 0; i < size; i += 1) {
    if (!isFunction[6]![i]) setFn(i, 6, i % 2 === 0);
    if (!isFunction[i]![6]) setFn(6, i, i % 2 === 0);
  }

  for (const cy of spec.alignmentCenters) {
    for (const cx of spec.alignmentCenters) {
      if (
        (cx === 6 && cy === 6) ||
        (cx === 6 && cy === size - 7) ||
        (cx === size - 7 && cy === 6)
      ) {
        continue;
      }
      for (let dy = -2; dy <= 2; dy += 1) {
        for (let dx = -2; dx <= 2; dx += 1) {
          setFn(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
        }
      }
    }
  }

  // Reserve version & format areas before placing data zigzag.
  drawVersionInfo(baseModules, isFunction, spec.version);
  drawFormatBits(baseModules, isFunction, spec.ecLevelBits, 0);

  let bitCursor = 0;
  const totalCodewordBits = allCodewords.length * 8;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // Skip vertical timing column
    for (let vert = 0; vert < size; vert += 1) {
      for (let j = 0; j < 2; j += 1) {
        const col = right - j;
        const upward = ((right + 1) & 2) === 0;
        const row = upward ? size - 1 - vert : vert;
        if (!isFunction[row]![col]) {
          let dark = false;
          if (bitCursor < totalCodewordBits) {
            const byte = allCodewords[bitCursor >>> 3]!;
            dark = ((byte >>> (7 - (bitCursor & 7))) & 1) !== 0;
          }
          baseModules[row]![col] = dark;
          bitCursor += 1;
        }
      }
    }
  }

  let bestMatrix = baseModules;
  let bestPenalty = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < 8; mask += 1) {
    const candidate = baseModules.map((row, r) =>
      row.map((val, c) =>
        isFunction[r]![c] ? val : val !== maskBit(mask, r, c),
      ),
    );
    const fnCopy = isFunction.map((row) => [...row]);
    drawFormatBits(candidate, fnCopy, spec.ecLevelBits, mask);
    const penalty = computePenaltyScore(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMatrix = candidate;
    }
  }

  return bestMatrix;
}

export interface QrDrawRect {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

/**
 * Computes run-length merged dark module rectangles in floating-point logical coordinates
 * without `Math.floor` quantization, plus thin vertical seam bridges strictly inside
 * adjacent dark modules so retina rasterization avoids 2:1 module distortion and hairline gaps.
 */
export function computeQrDrawRects(
  matrix: readonly (readonly boolean[])[],
  width: number,
  height: number,
  quietModules = 4,
): QrDrawRect[] {
  const moduleCount = matrix.length;
  if (moduleCount === 0 || width <= 0 || height <= 0) {
    return [];
  }

  const totalGrid = moduleCount + quietModules * 2;
  const side = Math.min(width, height);
  const step = side / totalGrid;
  const originX = (width - side) / 2;
  const originY = (height - side) / 2;
  const rects: QrDrawRect[] = [];

  for (let r = 0; r < moduleCount; r += 1) {
    const row = matrix[r]!;
    const y = originY + (r + quietModules) * step;
    let c = 0;
    while (c < moduleCount) {
      if (!row[c]) {
        c += 1;
        continue;
      }
      const cStart = c;
      while (c < moduleCount && row[c]) {
        c += 1;
      }
      rects.push({
        x: originX + (cStart + quietModules) * step,
        y,
        w: (c - cStart) * step,
        h: step,
      });
    }
  }

  const bleed = Math.min(0.25, step * 0.1);
  if (bleed > 0) {
    for (let r = 0; r < moduleCount - 1; r += 1) {
      const row = matrix[r]!;
      const nextRow = matrix[r + 1]!;
      const yEdge = originY + (r + 1 + quietModules) * step;
      let c = 0;
      while (c < moduleCount) {
        if (!(row[c] && nextRow[c])) {
          c += 1;
          continue;
        }
        const cStart = c;
        while (c < moduleCount && row[c] && nextRow[c]) {
          c += 1;
        }
        rects.push({
          x: originX + (cStart + quietModules) * step,
          y: yEdge - bleed,
          w: (c - cStart) * step,
          h: bleed * 2,
        });
      }
    }
  }

  return rects;
}
