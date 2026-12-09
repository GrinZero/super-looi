import type {
  TabletopSeatAnchor,
  TabletopSeatMap,
} from "../../vision-person-tracker/contracts.js";

const DEFAULT_TARGET_FACE_HEIGHT = 0.3;

export function wrapBearing360(deg: number): number {
  if (!Number.isFinite(deg)) return 0;
  const mod = deg % 360;
  return mod < 0 ? mod + 360 : mod;
}

export function defaultEvenSeatBearing(seat: number, playerCount: number): number {
  const safeCount = Math.max(1, playerCount);
  return Math.round(wrapBearing360(((seat - 1) / safeCount) * 360) * 10) / 10;
}

export function extractMvpSeatFromReview(text: string, playerCount: number): number | null {
  if (!text || playerCount < 1) return null;
  const patterns = [
    /(?:MVP|全场最佳)[^0-9]{0,20}(\d{1,2})\s*(?:号|號)/iu,
    /(\d{1,2})\s*(?:号|號)[^。！？\n]{0,16}(?:MVP|全场最佳)/iu,
    /(?:MVP|Match MVP)[^0-9]{0,20}(?:Seat\s*#?|Player\s*#?|#)(\d{1,2})\b/iu,
    /(?:Seat\s*#?|Player\s*#?|#)(\d{1,2})\b[^.!?\n]{0,20}(?:MVP|Match MVP)/iu,
  ];
  for (const re of patterns) {
    const match = re.exec(text);
    if (!match) continue;
    const seat = Number(match[1]);
    if (Number.isInteger(seat) && seat >= 1 && seat <= playerCount) {
      return seat;
    }
  }
  return null;
}

export function buildEditableSeatMap(
  current: TabletopSeatMap | null,
  playerCount: number,
): TabletopSeatMap {
  if (current && current.seats.length === playerCount) {
    return current;
  }
  const seats: TabletopSeatAnchor[] = Array.from({ length: playerCount }, (_, idx) => {
    const seatNum = idx + 1;
    const existing = current?.seats.find((s) => s.seat === seatNum);
    return (
      existing ?? {
        seat: seatNum,
        bearingDeg: null,
        portraitUri: null,
        portraitId: null,
        approachMs: null,
        targetFaceHeight: DEFAULT_TARGET_FACE_HEIGHT,
        confidence: 0,
        status: "empty",
      }
    );
  });
  return {
    version: 1,
    playerCount,
    referenceHeadingDeg: current?.referenceHeadingDeg ?? 0,
    updatedAtMs: Date.now(),
    seats,
    unassignedCandidates: current?.unassignedCandidates ?? [],
  };
}

export function swapSeatAnchorsInMap(
  map: TabletopSeatMap,
  seatA: number,
  seatB: number,
): TabletopSeatMap | null {
  const idxA = seatA - 1;
  const idxB = seatB - 1;
  if (idxA < 0 || idxB < 0 || idxA >= map.seats.length || idxB >= map.seats.length || idxA === idxB) {
    return null;
  }
  const nextSeats = [...map.seats];
  const a = nextSeats[idxA]!;
  const b = nextSeats[idxB]!;
  nextSeats[idxA] = { ...b, seat: seatA };
  nextSeats[idxB] = { ...a, seat: seatB };
  return { ...map, seats: nextSeats, updatedAtMs: Date.now() };
}

export function rotateSeatOneInMap(
  map: TabletopSeatMap,
  newSeatOne: number,
): TabletopSeatMap | null {
  const n = map.seats.length;
  if (newSeatOne < 1 || newSeatOne > n || newSeatOne === 1) return null;
  const shift = newSeatOne - 1;
  const nextSeats: TabletopSeatAnchor[] = Array.from({ length: n }, (_, i) => ({
    ...map.seats[(i + shift) % n]!,
    seat: i + 1,
  }));
  const newRef = nextSeats[0]?.bearingDeg ?? map.referenceHeadingDeg;
  return {
    ...map,
    referenceHeadingDeg: newRef,
    seats: nextSeats,
    updatedAtMs: Date.now(),
  };
}

export function assignCandidateInMap(
  map: TabletopSeatMap,
  candidateId: string,
  seat: number,
): { readonly nextMap: TabletopSeatMap; readonly replacedPortraitId: string | null } | null {
  const cand = map.unassignedCandidates.find((c) => c.id === candidateId);
  const idx = seat - 1;
  if (!cand || idx < 0 || idx >= map.seats.length) return null;

  const prev = map.seats[idx]!;
  const nextSeats = [...map.seats];
  nextSeats[idx] = {
    ...prev,
    seat,
    bearingDeg: cand.bearingDeg,
    portraitUri: cand.portraitUri,
    portraitId: cand.portraitId,
    confidence: cand.confidence,
    status: "confirmed",
  };
  const remaining = map.unassignedCandidates.filter((c) => c.id !== candidateId);
  return {
    nextMap: { ...map, seats: nextSeats, unassignedCandidates: remaining, updatedAtMs: Date.now() },
    replacedPortraitId:
      prev.portraitId && prev.portraitId !== cand.portraitId ? prev.portraitId : null,
  };
}

export function dismissCandidateInMap(
  map: TabletopSeatMap,
  candidateId: string,
): { readonly nextMap: TabletopSeatMap; readonly removedPortraitId: string | null } | null {
  const target = map.unassignedCandidates.find((c) => c.id === candidateId);
  if (!target) return null;
  return {
    nextMap: {
      ...map,
      unassignedCandidates: map.unassignedCandidates.filter((c) => c.id !== candidateId),
      updatedAtMs: Date.now(),
    },
    removedPortraitId: target.portraitId,
  };
}

export function recordPortraitInMap(
  map: TabletopSeatMap,
  seat: number,
  uri: string,
  portraitId: string | null,
  headingDeg: number | null,
): { readonly nextMap: TabletopSeatMap; readonly replacedPortraitId: string | null } | null {
  const idx = seat - 1;
  if (idx < 0 || idx >= map.seats.length) return null;
  const prev = map.seats[idx]!;
  const nextSeats = [...map.seats];
  nextSeats[idx] = {
    ...prev,
    seat,
    bearingDeg: prev.bearingDeg ?? (headingDeg !== null ? Math.round(wrapBearing360(headingDeg) * 10) / 10 : null),
    portraitUri: uri,
    portraitId,
    status: "confirmed",
  };
  return {
    nextMap: { ...map, seats: nextSeats, updatedAtMs: Date.now() },
    replacedPortraitId:
      prev.portraitId && prev.portraitId !== portraitId ? prev.portraitId : null,
  };
}
