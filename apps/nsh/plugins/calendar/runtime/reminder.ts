import type { PluginContext } from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import type {
  CalendarActiveReminderCard,
  CalendarEvent,
  CalendarReminderConfig,
  CalendarReminderRecord,
} from "../contracts.js";
import { enrichEventMeetingLink, isMeetingEvent, normalizeMeetingUrlForDedupe } from "./meeting-link.js";

const FIRED_STORAGE_KEY = "calendar.remindersFired.v1";
const MAX_TIMER_STEP_MS = 60_000;
const DEDUPE_RETENTION_MS = 48 * 3_600_000;
const CROSS_SOURCE_TIME_WINDOW_MS = 2 * 60_000;

export const DEFAULT_RETRY_BACKOFF_MS = 60_000;
export const DEFAULT_MAX_RETRY_ATTEMPTS = 3;

export interface ReminderCandidate {
  readonly event: CalendarEvent;
  readonly dedupeKey: string;
  readonly aliasKeys: readonly string[];
  readonly xsrcKeys: readonly string[];
  readonly hasTitleCollision: boolean;
}

interface ParsedXsrcKey {
  readonly sourceId: string;
  readonly kind: "url" | "title";
  readonly identity: string;
  readonly location: string;
  readonly minuteBucket: number;
  readonly leadMinutes: number;
}

interface RetryState {
  readonly attempts: number;
  readonly nextRetryAtMs: number;
}

export interface CalendarReminderSchedulerDeps {
  readonly now: () => number;
  readonly getConfig: () => CalendarReminderConfig;
  readonly getEvents: () => readonly CalendarEvent[];
  readonly isForeground?: () => boolean;
  readonly isExclusiveStage?: () => boolean;
  readonly onRecord: (record: CalendarReminderRecord) => void;
  readonly onShowCard?: (card: CalendarActiveReminderCard) => void;
  readonly onAttentionCue?: (event: CalendarEvent) => void;
  readonly retryBackoffMs?: number;
  readonly maxRetryAttempts?: number;
}

function normalizeTitleForDedupe(title: string): string {
  return title.trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizeLocationForDedupe(location: string | undefined): string {
  return (location ?? "").trim().toLowerCase().replace(/\s+/g, " ");
}

function eventCompletenessScore(ev: CalendarEvent): number {
  let score = 0;
  if (ev.meetingUrl) score += 100;
  if ((ev.attendees?.length ?? 0) > 0) score += 20;
  if (ev.location?.trim()) score += 10;
  if (ev.description?.trim()) score += 5;
  if (ev.canEdit) score += 2;
  if (ev.provider === "feishu" || ev.provider === "google") score += 1;
  return score;
}

function canonicalFingerprint(ev: CalendarEvent, leadMinutes: number, overrideLocation?: string): string {
  const minuteBucket = Math.round(ev.startMs / 60_000);
  if (ev.meetingUrl) {
    return `url:${normalizeMeetingUrlForDedupe(ev.meetingUrl)}@${minuteBucket}:${leadMinutes}`;
  }
  const loc = overrideLocation ?? normalizeLocationForDedupe(ev.location);
  if (loc) {
    return `title:${normalizeTitleForDedupe(ev.title)}|loc:${loc}@${minuteBucket}:${leadMinutes}`;
  }
  return `title:${normalizeTitleForDedupe(ev.title)}@${minuteBucket}:${leadMinutes}`;
}

function rawEventKey(ev: CalendarEvent, leadMinutes: number): string {
  return `${ev.key}:${ev.startMs}:${leadMinutes}`;
}

/**
 * Computes pairwise cross-source match rank:
 * - 0: incompatible or same source (never merge)
 * - 1: identical normalized meeting URL
 * - 2: identical normalized title + identical non-empty normalized location
 * - 3: identical normalized title with location missing on at least one side
 */
function crossSourceMatchRank(a: CalendarEvent, b: CalendarEvent): 0 | 1 | 2 | 3 {
  if (a.sourceId === b.sourceId) return 0;
  if (Math.abs(a.startMs - b.startMs) > CROSS_SOURCE_TIME_WINDOW_MS) return 0;
  if (a.meetingUrl && b.meetingUrl) {
    return normalizeMeetingUrlForDedupe(a.meetingUrl) === normalizeMeetingUrlForDedupe(b.meetingUrl)
      ? 1
      : 0;
  }
  const ta = normalizeTitleForDedupe(a.title);
  const tb = normalizeTitleForDedupe(b.title);
  if (!ta || ta !== tb) return 0;
  const la = normalizeLocationForDedupe(a.location);
  const lb = normalizeLocationForDedupe(b.location);
  if (la && lb) return la === lb ? 2 : 0;
  return 3;
}

function eventsConflict(a: CalendarEvent, b: CalendarEvent): boolean {
  if (Math.abs(a.startMs - b.startMs) > CROSS_SOURCE_TIME_WINDOW_MS) return true;
  if (a.meetingUrl && b.meetingUrl) {
    if (normalizeMeetingUrlForDedupe(a.meetingUrl) !== normalizeMeetingUrlForDedupe(b.meetingUrl)) {
      return true;
    }
  }
  const la = normalizeLocationForDedupe(a.location);
  const lb = normalizeLocationForDedupe(b.location);
  if (la && lb && la !== lb) return true;
  return false;
}

function canMergeGroups(groupA: readonly CalendarEvent[], groupB: readonly CalendarEvent[]): boolean {
  const sourcesA = new Set(groupA.map((e) => e.sourceId));
  for (const evB of groupB) {
    if (sourcesA.has(evB.sourceId)) return false;
  }
  for (const evA of groupA) {
    for (const evB of groupB) {
      if (eventsConflict(evA, evB)) return false;
    }
  }
  return true;
}

function canonicalPairTieKey(a: CalendarEvent, b: CalendarEvent): string {
  const ka = `${a.sourceId}\0${a.key}`;
  const kb = `${b.sourceId}\0${b.key}`;
  return ka < kb ? `${ka}\x01${kb}` : `${kb}\x01${ka}`;
}

function hasSameSourceTitleCollision(
  target: CalendarEvent,
  allEvents: readonly CalendarEvent[],
): boolean {
  const targetTitle = normalizeTitleForDedupe(target.title);
  if (!targetTitle) return false;
  for (const other of allEvents) {
    if (other.sourceId !== target.sourceId) continue;
    if (other.key === target.key && other.startMs === target.startMs) continue;
    if (Math.abs(other.startMs - target.startMs) > CROSS_SOURCE_TIME_WINDOW_MS) continue;
    if (normalizeTitleForDedupe(other.title) === targetTitle) return true;
  }
  return false;
}

function hasCrossSourceTitleCollision(
  group: readonly CalendarEvent[],
  allEvents: readonly CalendarEvent[],
): boolean {
  const groupKeys = new Set(group.map((e) => e.key));
  for (const member of group) {
    const title = normalizeTitleForDedupe(member.title);
    if (!title) continue;
    for (const other of allEvents) {
      if (groupKeys.has(other.key)) continue;
      if (Math.abs(other.startMs - member.startMs) > CROSS_SOURCE_TIME_WINDOW_MS) continue;
      if (normalizeTitleForDedupe(other.title) === title) return true;
    }
  }
  return false;
}

function pickPrimaryEvent(group: readonly CalendarEvent[]): CalendarEvent {
  let primary = group[0]!;
  let bestScore = eventCompletenessScore(primary);
  for (let i = 1; i < group.length; i++) {
    const candidate = group[i]!;
    const score = eventCompletenessScore(candidate);
    if (score > bestScore) {
      primary = candidate;
      bestScore = score;
    }
  }
  return primary;
}

function buildXsrcKey(
  ev: CalendarEvent,
  leadMinutes: number,
  resolvedLocation: string,
): string {
  const minuteBucket = Math.round(ev.startMs / 60_000);
  const kind = ev.meetingUrl ? "url" : "title";
  const identity = ev.meetingUrl
    ? normalizeMeetingUrlForDedupe(ev.meetingUrl)
    : normalizeTitleForDedupe(ev.title);
  return `xsrc:${encodeURIComponent(ev.sourceId)}|${kind}|${encodeURIComponent(identity)}|${encodeURIComponent(resolvedLocation)}|${minuteBucket}|${leadMinutes}`;
}

function parseXsrcKey(raw: string): ParsedXsrcKey | undefined {
  if (!raw.startsWith("xsrc:")) return undefined;
  const parts = raw.slice(5).split("|");
  if (parts.length !== 6) return undefined;
  const [srcEnc, kind, idEnc, locEnc, bucketRaw, leadRaw] = parts;
  if (kind !== "url" && kind !== "title") return undefined;
  const minuteBucket = Number(bucketRaw);
  const leadMinutes = Number(leadRaw);
  if (!Number.isFinite(minuteBucket) || !Number.isFinite(leadMinutes)) return undefined;
  try {
    return {
      sourceId: decodeURIComponent(srcEnc!),
      kind,
      identity: decodeURIComponent(idEnc!),
      location: decodeURIComponent(locEnc!),
      minuteBucket,
      leadMinutes,
    };
  } catch {
    return undefined;
  }
}

function buildDedupeKeyAndAliases(
  group: readonly CalendarEvent[],
  primary: CalendarEvent,
  leadMinutes: number,
  allEvents: readonly CalendarEvent[],
): { dedupeKey: string; aliasKeys: string[]; xsrcKeys: string[]; hasTitleCollision: boolean } {
  // Resolve a single canonical location for the group if members agree on one non-empty value.
  const distinctLocs = Array.from(
    new Set(group.map((g) => normalizeLocationForDedupe(g.location)).filter((l) => l.length > 0)),
  );
  const groupLocation = distinctLocs.length === 1 ? distinctLocs[0]! : "";
  const titleCollides = hasCrossSourceTitleCollision(group, allEvents);
  const hasSameSourceCollisionInGroup = group.some((m) => hasSameSourceTitleCollision(m, allEvents));

  const hasCrossSourceCopy = group.length > 1;
  const dedupeKey = hasCrossSourceCopy
    ? !primary.meetingUrl && !groupLocation && (titleCollides || hasSameSourceCollisionInGroup)
      ? rawEventKey(primary, leadMinutes)
      : canonicalFingerprint(primary, leadMinutes, groupLocation)
    : rawEventKey(primary, leadMinutes);
  const aliasSet = new Set<string>([dedupeKey]);
  const xsrcSet = new Set<string>();

  for (const item of group) {
    aliasSet.add(rawEventKey(item, leadMinutes));
    const normTitle = normalizeTitleForDedupe(item.title);
    const itemLoc = normalizeLocationForDedupe(item.location) || groupLocation;
    if (item.meetingUrl) {
      xsrcSet.add(buildXsrcKey(item, leadMinutes, itemLoc));
      continue;
    }
    if (!normTitle) continue;
    // Never emit a broad locationless title xsrc alias when same-source or cross-source
    // title+time collisions exist, so red-room A/B never swallows blue-room C.
    const sameSourceCollision = hasSameSourceTitleCollision(item, allEvents);
    if (!itemLoc && (sameSourceCollision || titleCollides)) continue;
    xsrcSet.add(buildXsrcKey(item, leadMinutes, itemLoc));
  }
  return {
    dedupeKey,
    aliasKeys: Array.from(aliasSet),
    xsrcKeys: Array.from(xsrcSet),
    hasTitleCollision: titleCollides || group.some((m) => hasSameSourceTitleCollision(m, allEvents)),
  };
}

/**
 * Deterministically groups matching cross-source meetings FIRST (order-independent,
 * at most 1 event per `sourceId` per group, never merging conflicting `meetingUrl` or
 * non-empty normalized locations). Rank order: exact URL -> title+location -> unique 1:1
 * title match when location is missing. Suppresses the entire group if ANY member is
 * marked `declined` by self, then applies `includeAllDay` / `meetingsOnly`.
 */
export function selectReminderCandidates(
  events: readonly CalendarEvent[],
  config: CalendarReminderConfig,
): ReminderCandidate[] {
  const nonCancelled = events
    .filter((ev) => ev.status !== "cancelled")
    .map((ev) => enrichEventMeetingLink(ev))
    .sort(
      (a, b) =>
        a.startMs - b.startMs ||
        a.sourceId.localeCompare(b.sourceId) ||
        a.key.localeCompare(b.key),
    );

  // Start with one singleton group per event; track group membership by index.
  const groupIdOf = nonCancelled.map((_, i) => i);
  const groups = nonCancelled.map((ev) => [ev]);

  const edges: Array<{
    i: number;
    j: number;
    rank: 1 | 2 | 3;
    timeDiff: number;
    tie: string;
  }> = [];
  for (let i = 0; i < nonCancelled.length; i++) {
    for (let j = i + 1; j < nonCancelled.length; j++) {
      const a = nonCancelled[i]!;
      const b = nonCancelled[j]!;
      const rank = crossSourceMatchRank(a, b);
      if (rank === 0) continue;
      edges.push({
        i,
        j,
        rank,
        timeDiff: Math.abs(a.startMs - b.startMs),
        tie: canonicalPairTieKey(a, b),
      });
    }
  }
  edges.sort((a, b) => a.rank - b.rank || a.timeDiff - b.timeDiff || a.tie.localeCompare(b.tie));

  const tryMerge = (i: number, j: number): void => {
    const gi = groupIdOf[i]!;
    const gj = groupIdOf[j]!;
    if (gi === gj) return;
    if (!canMergeGroups(groups[gi]!, groups[gj]!)) return;
    const keep = gi < gj ? gi : gj;
    const drop = gi < gj ? gj : gi;
    for (const ev of groups[drop]!) {
      groups[keep]!.push(ev);
    }
    groups[drop] = [];
    for (let k = 0; k < groupIdOf.length; k++) {
      if (groupIdOf[k] === drop) groupIdOf[k] = keep;
    }
  };

  // Pass 1 (rank 1: exact meetingUrl) and Pass 2 (rank 2: title + matching non-empty location)
  for (const edge of edges) {
    if (edge.rank === 1 || edge.rank === 2) {
      tryMerge(edge.i, edge.j);
    }
  }

  // Pass 3 (rank 3: title match with missing location) — merge ONLY when uniquely 1:1
  // between the two groups/sources so an ambiguous locationless mirror never attaches to
  // the wrong room.
  const rank3Edges = edges.filter((e) => e.rank === 3);
  const partnerCountByEventAndSource = new Map<string, number>();
  const bumpPartnerCount = (idx: number, otherSourceId: string) => {
    const key = `${idx}\0${otherSourceId}`;
    partnerCountByEventAndSource.set(key, (partnerCountByEventAndSource.get(key) ?? 0) + 1);
  };
  for (const e of rank3Edges) {
    const gi = groupIdOf[e.i]!;
    const gj = groupIdOf[e.j]!;
    if (gi === gj || !canMergeGroups(groups[gi]!, groups[gj]!)) continue;
    bumpPartnerCount(e.i, nonCancelled[e.j]!.sourceId);
    bumpPartnerCount(e.j, nonCancelled[e.i]!.sourceId);
  }
  for (const e of rank3Edges) {
    const ci = partnerCountByEventAndSource.get(`${e.i}\0${nonCancelled[e.j]!.sourceId}`) ?? 0;
    const cj = partnerCountByEventAndSource.get(`${e.j}\0${nonCancelled[e.i]!.sourceId}`) ?? 0;
    if (ci === 1 && cj === 1) {
      tryMerge(e.i, e.j);
    }
  }

  const out: ReminderCandidate[] = [];
  for (const group of groups) {
    if (group.length === 0) continue;
    // If ANY cross-source copy is declined by the user, suppress the whole meeting group.
    if (group.some((ev) => ev.myRsvp === "declined")) continue;

    const primary = pickPrimaryEvent(group);
    if (group.every((ev) => ev.allDay) && !config.includeAllDay) continue;
    if (config.meetingsOnly && !group.some((ev) => isMeetingEvent(ev))) continue;

    const { dedupeKey, aliasKeys, xsrcKeys, hasTitleCollision } = buildDedupeKeyAndAliases(
      group,
      primary,
      config.leadMinutes,
      nonCancelled,
    );
    out.push({
      event: primary,
      dedupeKey,
      aliasKeys,
      xsrcKeys,
      hasTitleCollision,
    });
  }
  out.sort((a, b) => a.event.startMs - b.event.startMs || a.dedupeKey.localeCompare(b.dedupeKey));
  return out;
}

export function buildReminderCard(
  candidate: ReminderCandidate,
  nowMs: number,
  quietHours: boolean,
  shownAtMs = nowMs,
): CalendarActiveReminderCard {
  const ev = candidate.event;
  return {
    eventKey: ev.key,
    dedupeKey: candidate.dedupeKey,
    title: ev.title,
    startMs: ev.startMs,
    endMs: ev.endMs,
    allDay: ev.allDay,
    calendarTitle: ev.calendarTitle,
    provider: ev.provider,
    ...(ev.location ? { location: ev.location } : {}),
    ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
    ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
    shownAtMs,
    expiresAtMs: Math.max(nowMs + 60_000, ev.startMs),
    ...(quietHours ? { quietHours: true } : {}),
  };
}

export class CalendarReminderScheduler {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delivered = new Map<string, number>();
  private inFlight = new Set<string>();
  private retryStates = new Map<string, RetryState>();
  private exhaustedKeys = new Set<string>();
  private stopped = false;
  private checking = false;
  private generation = 0;
  private readonly retryBackoffMs: number;
  private readonly maxRetryAttempts: number;

  constructor(
    private readonly ctx: PluginContext<any>,
    private readonly deps: CalendarReminderSchedulerDeps,
  ) {
    this.retryBackoffMs = deps.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS;
    this.maxRetryAttempts = deps.maxRetryAttempts ?? DEFAULT_MAX_RETRY_ATTEMPTS;

    const saved = ctx.storage.get<Record<string, number>>(FIRED_STORAGE_KEY);
    if (saved && typeof saved === "object") {
      for (const [k, ts] of Object.entries(saved)) {
        if (typeof ts === "number") this.delivered.set(k, ts);
      }
      this.pruneDelivered();
    }
    ctx.scope.onDispose(() => {
      this.stop();
    });
  }

  private pruneDelivered(): void {
    const cutoff = this.deps.now() - DEDUPE_RETENTION_MS;
    let changed = false;
    for (const [k, ts] of this.delivered.entries()) {
      if (ts < cutoff) {
        this.delivered.delete(k);
        changed = true;
      }
    }
    if (changed) this.persistDelivered();
  }

  private persistDelivered(): void {
    this.ctx.storage.set(FIRED_STORAGE_KEY, Object.fromEntries(this.delivered.entries()));
  }

  private findDeliveredTimestamp(candidate: ReminderCandidate): number | undefined {
    for (const k of candidate.aliasKeys) {
      const ts = this.delivered.get(k);
      if (ts !== undefined) return ts;
    }
    if (candidate.xsrcKeys.length === 0) return undefined;
    const candidateParsed = candidate.xsrcKeys
      .map((k) => parseXsrcKey(k))
      .filter((p): p is ParsedXsrcKey => Boolean(p));
    if (candidateParsed.length === 0) return undefined;
    const groupSources = new Set(candidateParsed.map((p) => p.sourceId));
    for (const [k, ts] of this.delivered.entries()) {
      const stored = parseXsrcKey(k);
      if (!stored || groupSources.has(stored.sourceId)) continue;
      for (const cur of candidateParsed) {
        if (
          stored.kind !== cur.kind ||
          stored.identity !== cur.identity ||
          stored.leadMinutes !== cur.leadMinutes ||
          Math.abs(stored.minuteBucket - cur.minuteBucket) > 2
        ) {
          continue;
        }
        if (cur.kind === "title") {
          if (stored.location && cur.location) {
            if (stored.location !== cur.location) continue;
          } else if (candidate.hasTitleCollision) {
            continue;
          }
        }
        return ts;
      }
    }
    return undefined;
  }

  /** Ensures newly discovered cross-source aliases are persisted when a group was already delivered. */
  private backfillDeliveredAliases(candidate: ReminderCandidate, ts: number): void {
    let changed = false;
    for (const k of candidate.aliasKeys) {
      if (!this.delivered.has(k)) {
        this.delivered.set(k, ts);
        changed = true;
      }
    }
    for (const k of candidate.xsrcKeys) {
      if (!this.delivered.has(k)) {
        this.delivered.set(k, ts);
        changed = true;
      }
    }
    if (changed) this.persistDelivered();
  }

  private isDelivered(candidate: ReminderCandidate): boolean {
    const ts = this.findDeliveredTimestamp(candidate);
    if (ts === undefined) return false;
    this.backfillDeliveredAliases(candidate, ts);
    return true;
  }

  private markDelivered(candidate: ReminderCandidate, nowMs: number): void {
    for (const k of candidate.aliasKeys) {
      this.delivered.set(k, nowMs);
    }
    for (const k of candidate.xsrcKeys) {
      this.delivered.set(k, nowMs);
    }
    this.retryStates.delete(candidate.dedupeKey);
    this.exhaustedKeys.delete(candidate.dedupeKey);
    this.persistDelivered();
  }

  stop(): void {
    this.stopped = true;
    ++this.generation;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
  }

  /**
   * Reconciles retry state against the latest event snapshot and bumps generation so
   * any in-flight async delivery loop stops before touching stale events.
   */
  reconcile(events: readonly CalendarEvent[]): void {
    ++this.generation;
    const config = this.deps.getConfig();
    const activeCandidates = selectReminderCandidates(events, config);
    const activeKeys = new Set(activeCandidates.map((c) => c.dedupeKey));
    const nowMs = this.deps.now();
    for (const candidate of activeCandidates) {
      const ts = this.findDeliveredTimestamp(candidate);
      if (ts !== undefined) {
        this.backfillDeliveredAliases(candidate, ts);
      } else if (candidate.event.startMs <= nowMs) {
        this.retryStates.delete(candidate.dedupeKey);
      }
    }
    for (const key of Array.from(this.retryStates.keys())) {
      if (!activeKeys.has(key)) this.retryStates.delete(key);
    }
    for (const key of Array.from(this.exhaustedKeys)) {
      if (!activeKeys.has(key)) this.exhaustedKeys.delete(key);
    }
  }

  arm(): void {
    if (this.stopped || !this.ctx.scope.active) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    const config = this.deps.getConfig();
    if (!config.enabled) return;

    const nowMs = this.deps.now();
    const leadMs = config.leadMinutes * 60_000;
    const candidates = selectReminderCandidates(this.deps.getEvents(), config);
    let nextDelay = MAX_TIMER_STEP_MS;

    for (const candidate of candidates) {
      const ev = candidate.event;
      if (ev.startMs <= nowMs) continue;
      if (this.isDelivered(candidate) || this.exhaustedKeys.has(candidate.dedupeKey) || this.inFlight.has(candidate.dedupeKey)) {
        continue;
      }
      const retry = this.retryStates.get(candidate.dedupeKey);
      const fireAt = retry ? retry.nextRetryAtMs : ev.startMs - leadMs;
      const wait = Math.max(0, fireAt - nowMs);
      if (wait < nextDelay) nextDelay = wait;
    }

    this.timer = setTimeout(() => {
      void this.tick();
    }, nextDelay);
  }

  private isRunStillValid(runGen: number, candidate: ReminderCandidate): boolean {
    if (this.stopped || !this.ctx.scope.active || runGen !== this.generation) {
      return false;
    }
    const nowMs = this.deps.now();
    if (candidate.event.startMs <= nowMs) return false;
    const latestConfig = this.deps.getConfig();
    if (!latestConfig.enabled) return false;
    const latest = selectReminderCandidates(this.deps.getEvents(), latestConfig);
    return latest.some((c) => c.dedupeKey === candidate.dedupeKey);
  }

  async tick(): Promise<void> {
    if (this.stopped || !this.ctx.scope.active || this.checking) return;
    this.checking = true;
    const runGen = this.generation;
    try {
      const config = this.deps.getConfig();
      if (!config.enabled) return;

      const nowMs = this.deps.now();
      const leadMs = config.leadMinutes * 60_000;
      const candidates = selectReminderCandidates(this.deps.getEvents(), config);

      for (const candidate of candidates) {
        if (this.stopped || !this.ctx.scope.active || runGen !== this.generation) break;
        const ev = candidate.event;
        const key = candidate.dedupeKey;

        if (this.isDelivered(candidate) || this.inFlight.has(key) || this.exhaustedKeys.has(key)) {
          continue;
        }
        if (ev.startMs <= nowMs) {
          if (this.retryStates.has(key)) {
            this.retryStates.delete(key);
            this.deps.onRecord({
              eventKey: ev.key,
              title: ev.title,
              startMs: ev.startMs,
              firedAt: new Date(nowMs).toISOString(),
              state: "expired",
              skippedReason: "expired",
              ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
              ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
            });
          }
          continue;
        }

        const retry = this.retryStates.get(key);
        const fireAt = retry ? retry.nextRetryAtMs : ev.startMs - leadMs;
        if (fireAt > nowMs) continue;

        const attempt = (retry?.attempts ?? 0) + 1;
        this.inFlight.add(key);

        try {
          const minsLeft = Math.max(1, Math.round((ev.startMs - nowMs) / 60_000));
          const locationNote = ev.location ? `，地点在${ev.location}` : "";
          const spokenText = `${minsLeft}分钟后有日程：${ev.title}${locationNote}。`;
          const foreground = this.deps.isForeground ? this.deps.isForeground() : true;
          const quietNow = Boolean(this.ctx.ai?.isQuietHoursNow?.());
          const exclusiveStage = Boolean(this.deps.isExclusiveStage?.());

          if (foreground) {
            this.deps.onShowCard?.(buildReminderCard(candidate, nowMs, quietNow));
            if (!quietNow && !exclusiveStage) {
              this.deps.onAttentionCue?.(ev);
            }
          }

          if (!this.ctx.ai?.proposeAnnouncement && !this.ctx.ai?.speak) {
            if (foreground && this.isRunStillValid(runGen, candidate)) {
              this.markDelivered(candidate, nowMs);
              this.deps.onRecord({
                eventKey: ev.key,
                title: ev.title,
                startMs: ev.startMs,
                firedAt: new Date(nowMs).toISOString(),
                state: "delivered",
                attempt,
                spokenText,
                ...(quietNow ? { skippedReason: "quiet_hours" } : {}),
                ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
                ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
              });
            }
            continue;
          }

          if (!this.ctx.ai.proposeAnnouncement && quietNow) {
            if (this.isRunStillValid(runGen, candidate)) {
              this.markDelivered(candidate, nowMs);
              this.deps.onRecord({
                eventKey: ev.key,
                title: ev.title,
                startMs: ev.startMs,
                firedAt: new Date(nowMs).toISOString(),
                state: "delivered",
                attempt,
                spokenText,
                skippedReason: "quiet_hours",
                ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
                ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
              });
            }
            continue;
          }

          const contextNote = `Upcoming calendar event (${ev.calendarTitle}): ${ev.title} at ${new Date(ev.startMs).toLocaleTimeString()}`;
          let delivered = false;
          let skippedReason: CalendarReminderRecord["skippedReason"];
          let errorReason: string | undefined;

          if (this.ctx.ai.proposeAnnouncement) {
            const outcome = await this.ctx.ai.proposeAnnouncement({
              id: `calendar_${key}_a${attempt}`,
              category: "reminder",
              contract: "user_explicit",
              dedupeKey: `calendar:${key}`,
              title: ev.title,
              rawSummary: spokenText,
              spokenCandidate: spokenText,
              contextReceipt: contextNote,
              urgencyHint: "high",
              followUpExpected: false,
              verbatim: true,
              expiresAtMs: ev.startMs,
            });
            const visualDelivered =
              outcome.action === "visual_only" &&
              outcome.channel === "visual_only" &&
              !outcome.error;
            const osDelivered =
              outcome.action === "os_notification" &&
              outcome.channel === "os_notification" &&
              !outcome.error;
            delivered = outcome.spoken || visualDelivered || osDelivered;
            if (!delivered) {
              if (outcome.error) {
                skippedReason =
                  outcome.action === "os_notification" ? "os_notification_failed" : "error";
                errorReason = `[stage=${outcome.error.stage}${outcome.error.code !== undefined ? ` code=${outcome.error.code}` : ""}] ${outcome.error.reason}`;
              } else if (outcome.action === "os_notification") {
                skippedReason = "os_notification_failed";
                errorReason = outcome.reason;
              } else if (outcome.suppressedReason === "quiet_hours_suppressed") {
                skippedReason = "quiet_hours";
              } else if (outcome.suppressedReason === "expired") {
                skippedReason = "expired";
              } else {
                skippedReason = "speak_interrupted";
              }
            } else if (outcome.suppressedReason === "quiet_hours_suppressed") {
              skippedReason = "quiet_hours";
            }
          } else {
            const receipt = await this.ctx.ai.speak({
              spokenText,
              contextNote,
              delivery: "when_idle",
              capturePolicy: "muted_broadcast",
              verbatim: true,
              respectQuietHours: true,
              closeToStandbyOnComplete: true,
            });
            delivered = receipt.completed;
            if (!delivered) skippedReason = "speak_interrupted";
          }

          // Re-check snapshot generation/membership after await before writing delivery or retry state.
          if (delivered) {
            this.markDelivered(candidate, this.deps.now());
            if (!this.stopped && this.ctx.scope.active) {
              this.deps.onRecord({
                eventKey: ev.key,
                title: ev.title,
                startMs: ev.startMs,
                firedAt: new Date(nowMs).toISOString(),
                state: "delivered",
                attempt,
                spokenText,
                ...(skippedReason ? { skippedReason } : {}),
                ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
                ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
              });
            }
            if (runGen !== this.generation) break;
            continue;
          }

          if (!this.isRunStillValid(runGen, candidate)) {
            if (runGen !== this.generation) break;
            continue;
          }

          const settledNow = this.deps.now();
          const nextRetryAtMs = settledNow + this.retryBackoffMs;
          const canRetry =
            skippedReason !== "expired" &&
            attempt < this.maxRetryAttempts &&
            nextRetryAtMs < ev.startMs;
          if (canRetry) {
            this.retryStates.set(key, { attempts: attempt, nextRetryAtMs });
            this.deps.onRecord({
              eventKey: ev.key,
              title: ev.title,
              startMs: ev.startMs,
              firedAt: new Date(nowMs).toISOString(),
              state: "retrying",
              attempt,
              nextRetryAt: new Date(nextRetryAtMs).toISOString(),
              spokenText,
              ...(skippedReason ? { skippedReason } : {}),
              ...(errorReason ? { errorReason } : {}),
              ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
              ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
            });
          } else {
            this.retryStates.delete(key);
            this.exhaustedKeys.add(key);
            this.deps.onRecord({
              eventKey: ev.key,
              title: ev.title,
              startMs: ev.startMs,
              firedAt: new Date(nowMs).toISOString(),
              state: skippedReason === "expired" ? "expired" : "skipped",
              attempt,
              spokenText,
              ...(skippedReason ? { skippedReason } : {}),
              ...(errorReason ? { errorReason } : {}),
              ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
              ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
            });
          }
        } catch (error) {
          if (!this.isRunStillValid(runGen, candidate)) {
            if (runGen !== this.generation) break;
            continue;
          }
          const failure = extractPluginFailure(error, "calendar.reminder.speak", "ERR_CALENDAR_REMINDER_SPEAK");
          const errorReason = `[stage=${failure.stage}${failure.code !== undefined ? ` code=${failure.code}` : ""}] ${failure.reason}`;
          const settledNow = this.deps.now();
          const nextRetryAtMs = settledNow + this.retryBackoffMs;
          const canRetry = attempt < this.maxRetryAttempts && nextRetryAtMs < ev.startMs;
          if (canRetry) {
            this.retryStates.set(key, { attempts: attempt, nextRetryAtMs });
            this.deps.onRecord({
              eventKey: ev.key,
              title: ev.title,
              startMs: ev.startMs,
              firedAt: new Date(nowMs).toISOString(),
              state: "retrying",
              attempt,
              nextRetryAt: new Date(nextRetryAtMs).toISOString(),
              skippedReason: "error",
              errorReason,
              ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
              ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
            });
          } else {
            this.retryStates.delete(key);
            this.exhaustedKeys.add(key);
            this.deps.onRecord({
              eventKey: ev.key,
              title: ev.title,
              startMs: ev.startMs,
              firedAt: new Date(nowMs).toISOString(),
              state: "skipped",
              attempt,
              skippedReason: "error",
              errorReason,
              ...(ev.meetingUrl ? { meetingUrl: ev.meetingUrl } : {}),
              ...(ev.meetingPlatform ? { meetingPlatform: ev.meetingPlatform } : {}),
            });
          }
        } finally {
          this.inFlight.delete(key);
        }
      }
    } finally {
      this.checking = false;
      this.arm();
    }
  }
}
