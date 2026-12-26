// Floor plan projection adapted from tassada400, tassada/super-looi@5616b03 (GPL-3.0-only).
export type HubFloorplanPoint = readonly [number, number];
export type HubFloorplanPolygon = readonly HubFloorplanPoint[];
export type HubFloorplanSegment = readonly [HubFloorplanPoint, HubFloorplanPoint];

export interface HubFloorplanRoom {
  readonly room_id: string;
  readonly name: string;
  readonly auto_name: string;
  readonly icon?: string;
  readonly color_idx: number;
  readonly area_m2: number;
  readonly label_world: HubFloorplanPoint;
  readonly nav_world: HubFloorplanPoint;
  readonly poly: HubFloorplanPolygon;
}

export interface HubFloorplanScene {
  readonly version: 1;
  readonly map_uid: string;
  readonly grid_digest: string;
  readonly edit_rev: number;
  readonly align_deg: number;
  readonly bounds_world: {
    readonly min_x: number;
    readonly min_y: number;
    readonly max_x: number;
    readonly max_y: number;
  };
  readonly outer_polys: readonly HubFloorplanPolygon[];
  readonly island_polys: readonly HubFloorplanPolygon[];
  readonly rooms: readonly HubFloorplanRoom[];
  readonly seams: readonly HubFloorplanSegment[];
}

export interface FloorplanCanvasFit {
  readonly midRx: number;
  readonly midRy: number;
  readonly scale: number;
  readonly cosA: number;
  readonly sinA: number;
  readonly alignRad: number;
  readonly width: number;
  readonly height: number;
}

/** Compute exact rigid fit for a Scheme C `HubFloorplanScene` inside a native `<Canvas>`. */
export function computeFloorplanFit(
  scene: HubFloorplanScene,
  canvasWidth: number,
  canvasHeight: number,
  pad = 14,
): FloorplanCanvasFit | null {
  if (canvasWidth <= pad * 2 || canvasHeight <= pad * 2 || scene.outer_polys.length === 0) return null;
  const alignRad = ((Number.isFinite(scene.align_deg) ? scene.align_deg : 0) * Math.PI) / 180;
  const cosA = Math.cos(alignRad);
  const sinA = Math.sin(alignRad);
  let minRx = Infinity;
  let maxRx = -Infinity;
  let minRy = Infinity;
  let maxRy = -Infinity;
  for (const poly of scene.outer_polys) {
    for (const [wx, wy] of poly) {
      const rx = wx * cosA + wy * sinA;
      const ry = wx * sinA - wy * cosA;
      if (rx < minRx) minRx = rx;
      if (rx > maxRx) maxRx = rx;
      if (ry < minRy) minRy = ry;
      if (ry > maxRy) maxRy = ry;
    }
  }
  if (!Number.isFinite(minRx) || !Number.isFinite(maxRx)) return null;
  const spanRx = Math.max(0.5, maxRx - minRx);
  const spanRy = Math.max(0.5, maxRy - minRy);
  const availW = Math.max(20, canvasWidth - pad * 2);
  const availH = Math.max(20, canvasHeight - pad * 2);
  const scale = Math.min(availW / spanRx, availH / spanRy);
  return {
    midRx: 0.5 * (minRx + maxRx),
    midRy: 0.5 * (minRy + maxRy),
    scale,
    cosA,
    sinA,
    alignRad,
    width: canvasWidth,
    height: canvasHeight,
  };
}

/** ROS world meters -> native `<Canvas>` points (aligned upright by `scene.align_deg`). */
export function floorplanWorldToCanvas(
  wx: number,
  wy: number,
  fit: FloorplanCanvasFit,
): { readonly x: number; readonly y: number } {
  const rx = wx * fit.cosA + wy * fit.sinA;
  const ry = wx * fit.sinA - wy * fit.cosA;
  return {
    x: fit.width * 0.5 + (rx - fit.midRx) * fit.scale,
    y: fit.height * 0.5 + (ry - fit.midRy) * fit.scale,
  };
}

/** Exact inverse: native `<Canvas>` tap points -> ROS world meters (self-inverse orthogonal matrix). */
export function floorplanTapToWorld(
  scene: HubFloorplanScene,
  localX: number,
  localY: number,
  canvasWidth: number,
  canvasHeight: number,
  pad = 14,
): { readonly x: number; readonly y: number } | null {
  if (!Number.isFinite(localX) || !Number.isFinite(localY)) return null;
  if (localX < 0 || localX > canvasWidth || localY < 0 || localY > canvasHeight) return null;
  const fit = computeFloorplanFit(scene, canvasWidth, canvasHeight, pad);
  if (!fit || fit.scale <= 0) return null;
  const rx = fit.midRx + (localX - fit.width * 0.5) / fit.scale;
  const ry = fit.midRy + (localY - fit.height * 0.5) / fit.scale;
  const wx = rx * fit.cosA + ry * fit.sinA;
  const wy = rx * fit.sinA - ry * fit.cosA;
  return { x: Number(wx.toFixed(3)), y: Number(wy.toFixed(3)) };
}

function point(raw: unknown): raw is HubFloorplanPoint {
  return Array.isArray(raw) && raw.length === 2 && raw.every((n) => Number.isFinite(n) && Math.abs(n) <= 500);
}

function polygon(raw: unknown): raw is HubFloorplanPolygon {
  return Array.isArray(raw) && raw.length >= 3 && raw.every(point);
}

export function isFloorplan(raw: unknown): raw is HubFloorplanScene {
  const scene = raw as Partial<HubFloorplanScene> | null;
  return (
    scene?.version === 1 &&
    typeof scene.map_uid === "string" &&
    scene.map_uid.length > 0 &&
    Number.isInteger(scene.edit_rev) &&
    Number.isFinite(scene.align_deg) &&
    Array.isArray(scene.outer_polys) &&
    scene.outer_polys.length > 0 &&
    scene.outer_polys.every(polygon) &&
    Array.isArray(scene.island_polys) &&
    scene.island_polys.every(polygon) &&
    Array.isArray(scene.seams) &&
    scene.seams.every((line) => Array.isArray(line) && line.length === 2 && line.every(point)) &&
    Array.isArray(scene.rooms) &&
    scene.rooms.every(
      (room) =>
        typeof room?.name === "string" &&
        Number.isInteger(room.color_idx) &&
        room.color_idx >= 0 &&
        point(room.label_world) &&
        point(room.nav_world) &&
        polygon(room.poly),
    )
  );
}

function contains(poly: HubFloorplanPolygon, x: number, y: number) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

export function onFloor(scene: HubFloorplanScene, x: number, y: number) {
  return (
    Number.isFinite(x) &&
    Number.isFinite(y) &&
    scene.outer_polys.some((poly) => contains(poly, x, y)) &&
    !scene.island_polys.some((poly) => contains(poly, x, y))
  );
}
