import type { DetectedCameraFace } from "../contracts.js";

/** Wraps an angle in degrees into `[0, 360)`. */
export function wrapBearing360(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

/** Computes the shortest signed clockwise delta in `[-180, 180)` from `fromDeg` to `toDeg`. */
export function shortestDeltaDeg(fromDeg: number, toDeg: number): number {
  if (!Number.isFinite(fromDeg) || !Number.isFinite(toDeg)) return 0;
  let diff = ((toDeg - fromDeg + 180) % 360 + 360) % 360 - 180;
  if (diff === 180) diff = -180;
  return diff;
}

/**
 * Estimates the absolute clockwise tabletop bearing of a detected face from:
 * - `headingDeg`: current clockwise device heading from IMU
 * - `offsetX`: normalized horizontal face center offset (`-1` left .. `0` center .. `+1` right)
 * - `hfovDeg`: camera horizontal field of view in degrees (typically 55°–75° in landscape)
 */
export function bearingFromFaceOffset(
  headingDeg: number,
  offsetX: number,
  hfovDeg: number,
): number {
  const safeHfov = Number.isFinite(hfovDeg) && hfovDeg > 15 && hfovDeg < 150 ? hfovDeg : 64;
  const clampedOffsetX = Number.isFinite(offsetX) ? Math.max(-1, Math.min(1, offsetX)) : 0;
  // In landscape front camera, a face to the right (`offsetX > 0`) lies clockwise (+deg) of center.
  return wrapBearing360(headingDeg + clampedOffsetX * (safeHfov / 2));
}

/** Computes circular mean of bearings in degrees `[0, 360)`. */
export function circularMeanDeg(bearings: readonly number[], weights?: readonly number[]): number {
  if (bearings.length === 0) return 0;
  let sumSin = 0;
  let sumCos = 0;
  for (let i = 0; i < bearings.length; i += 1) {
    const b = bearings[i]!;
    if (!Number.isFinite(b)) continue;
    const w = weights && Number.isFinite(weights[i]) ? Math.max(0.01, weights[i]!) : 1;
    const rad = (b * Math.PI) / 180;
    sumSin += Math.sin(rad) * w;
    sumCos += Math.cos(rad) * w;
  }
  if (Math.hypot(sumSin, sumCos) < 1e-6) {
    return wrapBearing360(bearings[0]!);
  }
  return wrapBearing360((Math.atan2(sumSin, sumCos) * 180) / Math.PI);
}

/** Scores a face detection for portrait quality and centering during a 360° tabletop scan. */
export function scoreFaceObservation(face: DetectedCameraFace): number {
  const area = Math.max(0.0004, face.width * face.height);
  const centerBonus = Math.max(0.15, 1 - Math.abs(face.offsetX) * 0.75 - Math.abs(face.offsetY) * 0.35);
  const confidence = Number.isFinite(face.confidence) ? Math.max(0.1, Math.min(1, face.confidence)) : 0.8;
  return area * centerBonus * centerBonus * confidence;
}

export interface ScanFaceObservation {
  readonly bearingDeg: number;
  readonly headingDeg: number;
  readonly capturedAtMs: number;
  readonly face: DetectedCameraFace;
  readonly portraitUri?: string | null;
  readonly portraitId?: string | null;
}

export interface ClusteredFaceCandidate {
  readonly id: string;
  readonly bearingDeg: number;
  readonly sampleCount: number;
  readonly bestScore: number;
  readonly confidence: number;
  readonly typicalFaceHeight: number;
  readonly portraitUri: string | null;
  readonly portraitId: string | null;
  readonly bestFace: DetectedCameraFace;
}

/**
 * Merges repeated face sightings across overlapping 360° scan frames using circular angular
 * proximity, keeping the sharpest/most-centered frame's portrait & box for each person.
 */
export function clusterScanObservations(
  observations: readonly ScanFaceObservation[],
  options?: {
    readonly mergeThresholdDeg?: number;
    readonly minSamples?: number;
  },
): ClusteredFaceCandidate[] {
  const mergeThresholdDeg = options?.mergeThresholdDeg ?? 18;
  const minSamples = options?.minSamples ?? 1;

  interface MutableCluster {
    bearings: number[];
    weights: number[];
    meanBearingDeg: number;
    sampleCount: number;
    bestScore: number;
    bestFace: DetectedCameraFace;
    confidenceSum: number;
    heightSum: number;
    portraitUri: string | null;
    portraitId: string | null;
  }

  const clusters: MutableCluster[] = [];

  for (const obs of observations) {
    if (!Number.isFinite(obs.bearingDeg)) continue;
    const score = scoreFaceObservation(obs.face);
    let bestCluster: MutableCluster | null = null;
    let bestDist = Infinity;

    for (const cluster of clusters) {
      const dist = Math.abs(shortestDeltaDeg(cluster.meanBearingDeg, obs.bearingDeg));
      if (dist <= mergeThresholdDeg && dist < bestDist) {
        bestDist = dist;
        bestCluster = cluster;
      }
    }

    if (!bestCluster) {
      clusters.push({
        bearings: [obs.bearingDeg],
        weights: [score],
        meanBearingDeg: wrapBearing360(obs.bearingDeg),
        sampleCount: 1,
        bestScore: score,
        bestFace: obs.face,
        confidenceSum: obs.face.confidence,
        heightSum: obs.face.height,
        portraitUri: obs.portraitUri ?? null,
        portraitId: obs.portraitId ?? null,
      });
      continue;
    }

    bestCluster.bearings.push(obs.bearingDeg);
    bestCluster.weights.push(score);
    bestCluster.sampleCount += 1;
    bestCluster.confidenceSum += obs.face.confidence;
    bestCluster.heightSum += obs.face.height;
    bestCluster.meanBearingDeg = circularMeanDeg(bestCluster.bearings, bestCluster.weights);

    const hasBetterPortrait = Boolean(obs.portraitUri) && !bestCluster.portraitUri;
    if (score > bestCluster.bestScore || hasBetterPortrait) {
      if (score > bestCluster.bestScore) {
        bestCluster.bestScore = score;
        bestCluster.bestFace = obs.face;
      }
      if (obs.portraitUri) {
        bestCluster.portraitUri = obs.portraitUri;
        bestCluster.portraitId = obs.portraitId ?? null;
      }
    }
  }

  // Second pass: merge clusters whose updated circular means drifted within threshold
  const merged: MutableCluster[] = [];
  for (const cluster of clusters) {
    const existing = merged.find(
      (item) => Math.abs(shortestDeltaDeg(item.meanBearingDeg, cluster.meanBearingDeg)) <= mergeThresholdDeg * 0.85,
    );
    if (!existing) {
      merged.push(cluster);
    } else {
      existing.bearings.push(...cluster.bearings);
      existing.weights.push(...cluster.weights);
      existing.sampleCount += cluster.sampleCount;
      existing.confidenceSum += cluster.confidenceSum;
      existing.heightSum += cluster.heightSum;
      existing.meanBearingDeg = circularMeanDeg(existing.bearings, existing.weights);
      if (cluster.bestScore > existing.bestScore) {
        existing.bestScore = cluster.bestScore;
        existing.bestFace = cluster.bestFace;
        if (cluster.portraitUri) {
          existing.portraitUri = cluster.portraitUri;
          existing.portraitId = cluster.portraitId;
        }
      } else if (!existing.portraitUri && cluster.portraitUri) {
        existing.portraitUri = cluster.portraitUri;
        existing.portraitId = cluster.portraitId;
      }
    }
  }

  return merged
    .filter((c) => c.sampleCount >= minSamples)
    .sort((a, b) => a.meanBearingDeg - b.meanBearingDeg)
    .map((c, idx) => ({
      id: `cand_${idx + 1}_${Math.round(c.meanBearingDeg)}`,
      bearingDeg: Math.round(c.meanBearingDeg * 10) / 10,
      sampleCount: c.sampleCount,
      bestScore: c.bestScore,
      confidence: Math.round((c.confidenceSum / Math.max(1, c.sampleCount)) * 100) / 100,
      typicalFaceHeight: Math.round((c.heightSum / Math.max(1, c.sampleCount)) * 1000) / 1000,
      portraitUri: c.portraitUri,
      portraitId: c.portraitId,
      bestFace: c.bestFace,
    }));
}

export interface AssignedSeatCandidateResult {
  readonly seatCandidates: ReadonlyArray<ClusteredFaceCandidate | null>;
  readonly extras: readonly ClusteredFaceCandidate[];
}

/**
 * Maps detected tabletop candidates to seats `1..playerCount` clockwise starting from `seatOneRefDeg`
 * (the direction LOOI faced when scan began).
 *
 * - Picks the candidate closest to `seatOneRefDeg` (within ±45°) as Seat 1, or otherwise the first clockwise candidate.
 * - When more candidates than `playerCount` exist (bystanders), keeps the `playerCount` highest-scored
 *   candidates sorted clockwise and surfaces the rest in `extras` so the host can review/swap/dismiss.
 * - When fewer candidates than `playerCount` exist, assigns them in clockwise order and leaves missing
 *   trailing slots as `null` for manual capture or uneven-gap editing.
 */
export function assignCandidatesToSeatsClockwise(
  candidates: readonly ClusteredFaceCandidate[],
  playerCount: number,
  seatOneRefDeg = 0,
): AssignedSeatCandidateResult {
  const safeCount = Math.max(1, Math.round(playerCount));
  if (candidates.length === 0) {
    return {
      seatCandidates: Array.from({ length: safeCount }, () => null),
      extras: [],
    };
  }

  let kept = [...candidates];
  let extras: ClusteredFaceCandidate[] = [];

  if (kept.length > safeCount) {
    // Keep strongest foreground players (largest/most centered/most observed), push bystanders to extras.
    const ranked = [...kept].sort(
      (a, b) => b.bestScore * Math.sqrt(b.sampleCount) - a.bestScore * Math.sqrt(a.sampleCount),
    );
    const keptIds = new Set(ranked.slice(0, safeCount).map((c) => c.id));
    kept = kept.filter((c) => keptIds.has(c.id));
    extras = candidates.filter((c) => !keptIds.has(c.id));
  }

  // Sort kept candidates clockwise relative to seatOneRefDeg, treating small negative offsets [-25°, 0)
  // as belonging to Seat 1 rather than wrapping to the last seat.
  const cwOffset = (bearingDeg: number): number => {
    const delta = shortestDeltaDeg(seatOneRefDeg, bearingDeg);
    if (delta >= -25 && delta < 0) {
      return delta;
    }
    return wrapBearing360(bearingDeg - seatOneRefDeg);
  };

  kept.sort((a, b) => cwOffset(a.bearingDeg) - cwOffset(b.bearingDeg));

  const seatCandidates: Array<ClusteredFaceCandidate | null> = Array.from(
    { length: safeCount },
    (_, idx) => kept[idx] ?? null,
  );

  return { seatCandidates, extras };
}

/**
 * Re-anchors all seat bearings so that `newSeatOneBearingDeg` becomes `0°` (or the requested
 * `targetRefDeg`) while preserving all relative inter-seat angles.
 */
export function shiftBearingsForSeatOneAlignment(
  bearings: readonly (number | null)[],
  oldSeatOneBearingDeg: number,
  currentSeatOneBearingDeg: number,
): Array<number | null> {
  const delta = shortestDeltaDeg(oldSeatOneBearingDeg, currentSeatOneBearingDeg);
  return bearings.map((b) => (b === null ? null : Math.round(wrapBearing360(b + delta) * 10) / 10));
}

/**
 * Estimates a fallback even-spaced clockwise bearing for seat `seat` (1-indexed) when no scanned
 * bearing exists yet.
 */
export function defaultEvenSeatBearing(seat: number, playerCount: number): number {
  const safeCount = Math.max(1, playerCount);
  return Math.round(wrapBearing360(((seat - 1) / safeCount) * 360) * 10) / 10;
}

/**
 * Computes proportional approach forward speed (`0..maxSpeed`) as face size grows toward
 * `targetFaceHeight` (visual servo docking curve).
 */
export function computeApproachForwardSpeed(params: {
  readonly currentFaceHeight: number | null;
  readonly targetFaceHeight: number;
  readonly minSpeed: number;
  readonly maxSpeed: number;
}): { readonly arrived: boolean; readonly speed: number } {
  const { currentFaceHeight, targetFaceHeight, minSpeed, maxSpeed } = params;
  const safeTarget = Math.max(0.16, Math.min(0.55, targetFaceHeight));
  if (currentFaceHeight !== null && currentFaceHeight >= safeTarget) {
    return { arrived: true, speed: 0 };
  }
  if (currentFaceHeight === null || currentFaceHeight <= 0.04) {
    return { arrived: false, speed: maxSpeed };
  }
  const progress = Math.max(0, Math.min(1, currentFaceHeight / safeTarget));
  // Smooth deceleration in the last 35% of visual scale so the robot stops cleanly in front of the player.
  const remaining = Math.max(0, 1 - progress);
  const speed = Math.round(minSpeed + (maxSpeed - minSpeed) * Math.min(1, remaining / 0.55));
  return {
    arrived: false,
    speed: Math.max(minSpeed, Math.min(maxSpeed, speed)),
  };
}
