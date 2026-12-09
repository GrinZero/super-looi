import { token } from "nsh";
import type { FaceTint } from "../face-recipes";

type AllTokenKeys = Parameters<typeof token>[0];
export type FaceTokenKey = {
  [K in AllTokenKeys]: ReturnType<typeof token<K>> extends string ? K : never;
}[AllTokenKeys];
export type TokenResolver = (name: FaceTokenKey) => string;

export interface TintPalette {
  core: string;
  mid: string;
  edge: string;
  haloCore: string;
  haloMid: string;
  haloLow: string;
  haloZero: string;
  stroke: string;
}

export function clamp(value: number, minimum: number, maximum: number): number {
  return Number.isFinite(value)
    ? Math.max(minimum, Math.min(maximum, value))
    : minimum;
}

export function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function parseCssRgba(input: string): [number, number, number, number] | null {
  const s = input.trim();
  if (s.startsWith("#")) {
    const hex = s.slice(1);
    if (hex.length === 3) {
      return [
        parseInt(hex[0] + hex[0], 16),
        parseInt(hex[1] + hex[1], 16),
        parseInt(hex[2] + hex[2], 16),
        1,
      ];
    }
    if (hex.length === 6 || hex.length === 8) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
      if (
        Number.isFinite(r) &&
        Number.isFinite(g) &&
        Number.isFinite(b) &&
        Number.isFinite(a)
      ) {
        return [r, g, b, a];
      }
    }
    return null;
  }
  const m = s.match(
    /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)$/i,
  );
  if (!m) return null;
  return [
    Number(m[1]),
    Number(m[2]),
    Number(m[3]),
    m[4] !== undefined ? Number(m[4]) : 1,
  ];
}

export function mixCssColor(a: string, b: string, t: number): string {
  if (t <= 0 || a === b) return a;
  if (t >= 1) return b;
  const ca = parseCssRgba(a);
  const cb = parseCssRgba(b);
  if (!ca || !cb) return t < 0.5 ? a : b;
  const r = Math.round(lerp(ca[0], cb[0], t));
  const g = Math.round(lerp(ca[1], cb[1], t));
  const bl = Math.round(lerp(ca[2], cb[2], t));
  const al = clamp(lerp(ca[3], cb[3], t), 0, 1);
  return `rgba(${r},${g},${bl},${al.toFixed(3)})`;
}

export function mixTintPalette(
  a: TintPalette,
  b: TintPalette,
  t: number,
): TintPalette {
  if (t <= 0) return a;
  if (t >= 1) return b;
  return {
    core: mixCssColor(a.core, b.core, t),
    mid: mixCssColor(a.mid, b.mid, t),
    edge: mixCssColor(a.edge, b.edge, t),
    haloCore: mixCssColor(a.haloCore, b.haloCore, t),
    haloMid: mixCssColor(a.haloMid, b.haloMid, t),
    haloLow: mixCssColor(a.haloLow, b.haloLow, t),
    haloZero: mixCssColor(a.haloZero, b.haloZero, t),
    stroke: mixCssColor(a.stroke, b.stroke, t),
  };
}

export function resolveTintPalette(
  tint: FaceTint,
  resolveToken: TokenResolver,
): TintPalette {
  switch (tint) {
    case "coral": {
      const zero = resolveToken("alarmed-zero");
      return {
        core: resolveToken("alarmed-highlight"),
        mid: resolveToken("destructive"),
        edge: resolveToken("alarmed-rim"),
        haloCore: resolveToken("alarmed-halo"),
        haloMid: zero,
        haloLow: zero,
        haloZero: zero,
        stroke: resolveToken("destructive"),
      };
    }
    case "ivory": {
      const zero = resolveToken("face-ivory-zero");
      return {
        core: resolveToken("face-ivory-core"),
        mid: resolveToken("face-ivory-core"),
        edge: resolveToken("face-ivory-edge"),
        haloCore: resolveToken("face-ivory-halo"),
        haloMid: resolveToken("halo-mid"),
        haloLow: resolveToken("halo-low"),
        haloZero: zero,
        stroke: resolveToken("face-ivory-core"),
      };
    }
    case "amber": {
      const zero = resolveToken("face-amber-zero");
      return {
        core: resolveToken("face-amber-core"),
        mid: resolveToken("face-amber-core"),
        edge: resolveToken("face-amber-edge"),
        haloCore: resolveToken("face-amber-halo"),
        haloMid: zero,
        haloLow: zero,
        haloZero: zero,
        stroke: resolveToken("face-amber-core"),
      };
    }
    case "sage": {
      const zero = resolveToken("face-sage-zero");
      return {
        core: resolveToken("face-sage-core"),
        mid: resolveToken("face-sage-core"),
        edge: resolveToken("face-sage-edge"),
        haloCore: resolveToken("face-sage-halo"),
        haloMid: zero,
        haloLow: zero,
        haloZero: zero,
        stroke: resolveToken("face-sage-core"),
      };
    }
    case "rose": {
      const zero = resolveToken("face-rose-zero");
      return {
        core: resolveToken("face-rose-core"),
        mid: resolveToken("face-rose-core"),
        edge: resolveToken("face-rose-edge"),
        haloCore: resolveToken("face-rose-halo"),
        haloMid: zero,
        haloLow: zero,
        haloZero: zero,
        stroke: resolveToken("face-stroke"),
      };
    }
    case "mist": {
      const zero = resolveToken("face-mist-zero");
      return {
        core: resolveToken("eye-core"),
        mid: resolveToken("eye-core"),
        edge: resolveToken("eye-edge"),
        haloCore: resolveToken("face-mist-halo"),
        haloMid: zero,
        haloLow: zero,
        haloZero: zero,
        stroke: resolveToken("face-stroke"),
      };
    }
    case "warm":
    default:
      return {
        core: resolveToken("eye-core"),
        mid: resolveToken("eye-core"),
        edge: resolveToken("eye-edge"),
        haloCore: resolveToken("eye-halo"),
        haloMid: resolveToken("halo-mid"),
        haloLow: resolveToken("halo-low"),
        haloZero: resolveToken("halo-zero"),
        stroke: resolveToken("face-stroke"),
      };
  }
}
