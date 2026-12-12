export interface QrVersionSpec {
  readonly version: number;
  readonly size: number;
  readonly ecLevelBits: number; // M = 0b00, L = 0b01
  readonly totalDataCodewords: number;
  readonly ecCodewordsPerBlock: number;
  readonly numBlocks: number;
  readonly alignmentCenters: readonly number[];
}

/**
 * ISO/IEC 18004 block layouts. Prefer level M for short links.
 * Versions 1–6 Level M provide 15% error correction for angled tabletop phone scans;
 * Use level L for longer device authorization URLs.
 */
export const QR_VERSION_SPECS: readonly QrVersionSpec[] = [
  {
    version: 1,
    size: 21,
    ecLevelBits: 0b00,
    totalDataCodewords: 16,
    ecCodewordsPerBlock: 10,
    numBlocks: 1,
    alignmentCenters: [],
  },
  {
    version: 2,
    size: 25,
    ecLevelBits: 0b00,
    totalDataCodewords: 28,
    ecCodewordsPerBlock: 16,
    numBlocks: 1,
    alignmentCenters: [6, 18],
  },
  {
    version: 3,
    size: 29,
    ecLevelBits: 0b00,
    totalDataCodewords: 44,
    ecCodewordsPerBlock: 26,
    numBlocks: 1,
    alignmentCenters: [6, 22],
  },
  {
    version: 4,
    size: 33,
    ecLevelBits: 0b00,
    totalDataCodewords: 64,
    ecCodewordsPerBlock: 18,
    numBlocks: 2,
    alignmentCenters: [6, 26],
  },
  {
    version: 5,
    size: 37,
    ecLevelBits: 0b00,
    totalDataCodewords: 86,
    ecCodewordsPerBlock: 24,
    numBlocks: 2,
    alignmentCenters: [6, 30],
  },
  {
    version: 6,
    size: 41,
    ecLevelBits: 0b00,
    totalDataCodewords: 108,
    ecCodewordsPerBlock: 16,
    numBlocks: 4,
    alignmentCenters: [6, 34],
  },
  {
    version: 6,
    size: 41,
    ecLevelBits: 0b01,
    totalDataCodewords: 136,
    ecCodewordsPerBlock: 18,
    numBlocks: 2,
    alignmentCenters: [6, 34],
  },
  {
    version: 7,
    size: 45,
    ecLevelBits: 0b01,
    totalDataCodewords: 156,
    ecCodewordsPerBlock: 20,
    numBlocks: 2,
    alignmentCenters: [6, 22, 38],
  },
  {
    version: 8,
    size: 49,
    ecLevelBits: 0b01,
    totalDataCodewords: 194,
    ecCodewordsPerBlock: 24,
    numBlocks: 2,
    alignmentCenters: [6, 24, 42],
  },
  {
    version: 9,
    size: 53,
    ecLevelBits: 0b01,
    totalDataCodewords: 232,
    ecCodewordsPerBlock: 30,
    numBlocks: 2,
    alignmentCenters: [6, 26, 46],
  },
  // Version, total data codewords, parity codewords per block, block count, alignment centers.
  ...([
    [10, 274, 18, 4, [6, 28, 50]],
    [11, 324, 20, 4, [6, 30, 54]],
    [12, 370, 24, 4, [6, 32, 58]],
    [13, 428, 26, 4, [6, 34, 62]],
    [14, 461, 30, 4, [6, 26, 46, 66]],
    [15, 523, 22, 6, [6, 26, 48, 70]],
    [16, 589, 24, 6, [6, 26, 50, 74]],
    [17, 647, 28, 6, [6, 30, 54, 78]],
    [18, 721, 30, 6, [6, 30, 56, 82]],
    [19, 795, 28, 7, [6, 30, 58, 86]],
    [20, 861, 28, 8, [6, 34, 62, 90]],
    [21, 932, 28, 8, [6, 28, 50, 72, 94]],
    [22, 1006, 28, 9, [6, 26, 50, 74, 98]],
    [23, 1094, 30, 9, [6, 30, 54, 78, 102]],
    [24, 1174, 30, 10, [6, 28, 54, 80, 106]],
    [25, 1276, 26, 12, [6, 32, 58, 84, 110]],
    [26, 1370, 28, 12, [6, 30, 58, 86, 114]],
    [27, 1468, 30, 12, [6, 34, 62, 90, 118]],
    [28, 1531, 30, 13, [6, 26, 50, 74, 98, 122]],
    [29, 1631, 30, 14, [6, 30, 54, 78, 102, 126]],
    [30, 1735, 30, 15, [6, 26, 52, 78, 104, 130]],
    [31, 1843, 30, 16, [6, 30, 56, 82, 108, 134]],
    [32, 1955, 30, 17, [6, 34, 60, 86, 112, 138]],
    [33, 2071, 30, 18, [6, 30, 58, 86, 114, 142]],
    [34, 2191, 30, 19, [6, 34, 62, 90, 118, 146]],
    [35, 2306, 30, 19, [6, 30, 54, 78, 102, 126, 150]],
    [36, 2434, 30, 20, [6, 24, 50, 76, 102, 128, 154]],
    [37, 2566, 30, 21, [6, 28, 54, 80, 106, 132, 158]],
    [38, 2702, 30, 22, [6, 32, 58, 84, 110, 136, 162]],
    [39, 2812, 30, 24, [6, 26, 54, 82, 110, 138, 166]],
    [40, 2956, 30, 25, [6, 30, 58, 86, 114, 142, 170]],
  ] as const).map(([version, totalDataCodewords, ecCodewordsPerBlock, numBlocks, alignmentCenters]) => ({
    version, size: version * 4 + 17, ecLevelBits: 1, totalDataCodewords, ecCodewordsPerBlock, numBlocks, alignmentCenters,
  })),
];
