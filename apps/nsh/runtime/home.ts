import { createHash, randomUUID } from "node:crypto";
import type {
  ActionReceipt,
  HomeControlCommand,
  HomeEntityDefinition,
  HomeStateSnapshot,
  JsonObject,
} from "@super-looi/contracts";
import {
  defineHaEntity,
  MiotCameraError,
  DirectMiotTransportAdapter,
  listHomeDevices,
  searchHomeEntities,
  HomeAssistantGateway,
  homeControlInstruction,
  HomeAssistantRestTransport,
  InMemoryHaTransportAdapter,
  MiotHttpClient,
  MIOT_CLIENT_ID,
  MiotOAuthClient,
  MiotSpecResolver,
  readHomeRegistry,
  transportErrorDetails,
  upgradeMiotEntityId,
  type CredentialStore,
  type ExecuteCommandOptions,
  type HaTransportAdapter,
  type HomeEntityMetadata,
  type HomeRegistryOptions,
  type HomeRegistrySocket,
  type MiotAuthSession,
  type MiotCallbackResult,
  type MiotCryptoProvider,
  type MiotRegion,
} from "@super-looi/home-assistant";
import {
  buildHomeDashboardModel,
  classifyControlRisk,
  compileHomeSemanticIndex,
  createEmptyLayoutPreferences,
  createRichSimulationCatalog,
  extractInferredRoom,
  getRoomSynonyms,
  isSafeForRoomBatchPower,
  normalizeRoomName,
  primitiveToHomeCommand,
  resolveHomeSemanticQuery,
  updateApplianceOrder,
  updateApplianceSpan,
  type ApplianceControlPrimitive,
  type HomeAppliance,
  type HomeDashboardModel,
  type HomeLayoutPreferences,
  type HomeSemanticIndex,
  type HomeSourceId,
  type ModeOption,
  type RawHomeEntityRecord,
  type RiskTier,
  type SemanticTier,
  type TileSpan,
} from "@super-looi/home-devices";
import type { NativeCamera } from "./camera.js";
import type { HomeCache } from "./home-cache.js";

export type HomeMode =
  | "disabled"
  | "simulation"
  | "external_ha"
  | "direct_miot";
export interface HomeVault {
  get(key: string): string;
  set(key: string, value: string): void;
  remove(key: string): void;
}
export interface HomeSettings {
  mode: HomeMode;
  haUrl?: string;
  haToken?: string;
  region?: MiotRegion;
  enabledSources?: Partial<Record<HomeSourceId, boolean>>;
}
export type HomeSourceStatus = {
  enabled: boolean;
  configured: boolean;
  healthy: boolean;
  entityCount: number;
  error: string | null;
  diagnostics?: JsonObject;
};
export interface HomeConfiguration {
  mode: HomeMode;
  haUrl: string;
  region: MiotRegion;
  hasToken: boolean;
  hasMiotAccount: boolean;
  enabledSources?: Record<HomeSourceId, boolean>;
  layout?: HomeLayoutPreferences;
}
export interface HomeConnection {
  mode: HomeMode;
  simulation: boolean;
  configured: boolean;
  healthy: boolean;
  connectionId: string | null;
  lastVerifiedAt: string | null;
  error: string | null;
  diagnostics?: JsonObject;
  entityCount: number;
  sources?: Record<HomeSourceId, HomeSourceStatus>;
}
export interface HomeControlResult {
  receipt: ActionReceipt;
  simulation: boolean;
  connectionId: string;
  instruction: string;
}
export interface HomeAction {
  requestId: string;
  connectionId: string;
  signal?: AbortSignal;
  canDispatch?: () => boolean;
  confirmGuarded?: boolean;
}
export interface HomeApplianceControlSummary {
  readonly id: string;
  readonly entityId: string;
  readonly domain: string;
  readonly kind: ApplianceControlPrimitive["kind"];
  readonly label: string;
  readonly tier: SemanticTier;
  readonly riskTier: RiskTier;
  readonly controllable: boolean;
  readonly value?: boolean | number | string;
  readonly unit?: string;
  readonly min?: number;
  readonly max?: number;
  readonly step?: number;
  readonly options?: readonly ModeOption[];
}
export interface HomeApplianceSummary {
  readonly applianceId: string;
  readonly name: string;
  readonly room: string;
  readonly inferredRoom?: string;
  readonly roomAliases: readonly string[];
  readonly source: HomeSourceId;
  readonly online: boolean;
  readonly riskTier: RiskTier;
  readonly semanticCategory: string;
  readonly controls: readonly HomeApplianceControlSummary[];
}
export interface HomeAppliancesPage {
  readonly appliances: readonly HomeApplianceSummary[];
  readonly total: number;
  readonly offset: number;
  readonly limit: number;
  readonly next_offset: number | null;
  readonly connectionId: string | null;
  readonly simulation: boolean;
  readonly instruction: string;
}
export interface HomeControlPrimitiveResult extends HomeControlResult {
  readonly actualTargetValue: boolean | number | string | null;
  readonly applianceId: string;
  readonly controlId: string;
}
export interface RoomBatchControlOptions {
  readonly category?: "light" | "switch" | "all";
  readonly value?: boolean;
}
export interface RoomBatchDeviceReceipt {
  readonly applianceId: string;
  readonly applianceName: string;
  readonly entityId: string;
  readonly status: "applied" | "noop" | "failed" | "skipped_high_risk";
  readonly receipt?: ActionReceipt;
  readonly reason?: string;
  readonly stage?: string;
  readonly code?: string;
  readonly riskReasons?: readonly string[];
}
export interface RoomBatchControlResult {
  readonly room: string;
  readonly value: boolean;
  readonly totalMatched: number;
  readonly executedCount: number;
  readonly skippedCount: number;
  readonly results: readonly RoomBatchDeviceReceipt[];
}
export interface HomeTargetName {
  name: string;
  room?: string;
}
type HomeOperation = Pick<HomeControlCommand, "service" | "service_data">;
interface HomeTargetChoices {
  status: "needs_selection";
  candidates: Array<HomeEntityDefinition & { simulation: boolean }>;
  total: number;
  simulation: boolean;
  connectionId: string;
}

function coercePrimitiveTargetValue(
  kind: ApplianceControlPrimitive["kind"],
  raw: unknown,
): unknown {
  if (kind === "action") {
    return undefined;
  }
  if (kind === "toggle") {
    if (typeof raw === "boolean") return raw;
    if (typeof raw === "string") {
      const normalized = raw.trim().toLowerCase();
      if (normalized === "on" || normalized === "true" || normalized === "1" || normalized === "开" || normalized === "打开") {
        return true;
      }
      if (normalized === "off" || normalized === "false" || normalized === "0" || normalized === "关" || normalized === "关闭") {
        return false;
      }
    }
    return raw;
  }
  if (kind === "range") {
    if (typeof raw === "number") return raw;
    if (typeof raw === "string") {
      const trimmed = raw.trim();
      if (trimmed !== "") {
        const parsed = Number(trimmed);
        if (Number.isFinite(parsed)) return parsed;
      }
    }
    return raw;
  }
  if (kind === "choice") {
    if (typeof raw === "string") return raw;
    if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
    return raw;
  }
  return raw;
}

const normalizeHomeName = (name = "") =>
  name.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

const controlRoomName = (room = "") =>
  normalizeHomeName(/^\S+(?:的家|家庭)\s/.test(room.trim()) ? normalizeRoomName(room).room : room);

function homeTargetError(code: string, message: string, diagnostics?: JsonObject) {
  return Object.assign(new Error(message), { code, stage: "home.target_resolution", diagnostics });
}

interface SavedHome {
  version: 1;
  config: {
    mode: HomeMode;
    haUrl: string;
    region: MiotRegion;
    callbackId: string;
    enabledSources?: Partial<Record<HomeSourceId, boolean>>;
    layout?: HomeLayoutPreferences;
  };
  credentials: Record<string, string>;
}
function validateSaved(saved: SavedHome): void {
  if (
    saved.version !== 1 || !saved.config ||
    !modes.includes(saved.config.mode) || !regions.includes(saved.config.region) ||
    typeof saved.config.haUrl !== "string" ||
    !/^[a-f0-9-]{36}$/i.test(saved.config.callbackId) ||
    !saved.credentials || typeof saved.credentials !== "object" ||
    Array.isArray(saved.credentials) ||
    Object.entries(saved.credentials).some(([key, value]) => !key || typeof value !== "string")
  ) throw new Error("home_configuration_unavailable");
  if (saved.config.haUrl) saved.config.haUrl = httpsAddress(saved.config.haUrl);
}
interface ConnectionOwner {
  generation: number;
  id: string;
  gateway: HomeAssistantGateway;
  uiGateway: HomeAssistantGateway;
  directMiot?: DirectMiotTransportAdapter;
  dashboardEntities: Array<
    HomeEntityDefinition & {
      source: HomeSourceId;
      device_model?: string;
      original_name?: string;
    }
  >;
  lastKnownSnapshots: Map<string, HomeStateSnapshot>;
  transport: HaTransportAdapter;
}
interface CachedHomeDashboard {
  scope: string;
  records: RawHomeEntityRecord[];
  cameraDeviceIds: string[];
}
const dashboardCacheKey = "dashboard-v1";
const MAX_DEDUP_ACTIONS = 2048;
const APPLIANCE_PAGE_LIMIT = 30;
const WARMUP_STALE_AGE_MS = 30_000;
const SIMULATION_POLL_INTERVALS_MS = [0, 200] as const;
const NETWORK_POLL_INTERVALS_MS = [100, 180, 300, 450] as const;
const modes: HomeMode[] = [
  "disabled",
  "simulation",
  "external_ha",
  "direct_miot",
];
const regions: MiotRegion[] = ["cn", "de", "i2", "ru", "sg", "us"];
const defaultCrypto: MiotCryptoProvider = {
  randomUUID,
  async sha1(value) {
    return createHash("sha1").update(value).digest("hex");
  },
};
function httpsAddress(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("home_https_url_required");
  }
  if (
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.href.length > 2048
  )
    throw new Error("home_https_url_required");
  return url.href.replace(/\/$/, "");
}
function credentialKey(url: string) {
  return `ha:${url}`;
}
function copy<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function resolveEnabledSources(config: SavedHome["config"]): Record<HomeSourceId, boolean> {
  if (config.enabledSources) {
    return {
      direct_miot: Boolean(config.enabledSources.direct_miot),
      external_ha: Boolean(config.enabledSources.external_ha),
      simulation: Boolean(config.enabledSources.simulation),
    };
  }
  return {
    direct_miot: config.mode === "direct_miot",
    external_ha: config.mode === "external_ha",
    simulation: config.mode === "simulation",
  };
}

/** Foreground-only home owner. Secrets are held in the native encrypted `home`
 * slot, never in NodeCompat files or public state. No commands are retried. */
export class HomeRuntime {
  private saved: SavedHome;
  private dashboardSnapshot?: CachedHomeDashboard;
  private generation = 0;
  private closed = false;
  private owner?: ConnectionOwner;
  private connecting?: Promise<HomeConnection>;
  private oauth?: MiotOAuthClient;
  private lastError: string | null = null;
  private connectionError?: JsonObject;
  private sourceStatuses: Record<HomeSourceId, HomeSourceStatus> = {
    direct_miot: { enabled: false, configured: false, healthy: false, entityCount: 0, error: null },
    external_ha: { enabled: false, configured: false, healthy: false, entityCount: 0, error: null },
    simulation: { enabled: false, configured: true, healthy: false, entityCount: 0, error: null },
  };
  private controllers = new Set<AbortController>();
  private sockets = new Set<HomeRegistrySocket>();
  private actions = new Set<string>();
  private deviceQueues = new Map<string, Promise<unknown>>();
  private semanticIndex: HomeSemanticIndex = compileHomeSemanticIndex([]);
  private warmingUp: Promise<void> | null = null;
  private dashboarding?: {
    generation: number;
    lang: "zh-CN" | "en-US";
    promise: Promise<HomeDashboardModel>;
  };
  private cameraGeneration = 0;
  private cameraSession?: string;
  private camera?: NativeCamera;
  private cameraQueue: Promise<unknown> = Promise.resolve();
  private readonly sessionId: string;
  private readonly crypto: MiotCryptoProvider;

  constructor(
    private readonly options: {
      vault: HomeVault;
      cache?: HomeCache;
      fetch?: typeof fetch;
      crypto?: MiotCryptoProvider;
      registry?: (
        url: string,
        token: string,
        integration: string,
        options: HomeRegistryOptions,
      ) => Promise<Map<string, HomeEntityMetadata>>;
      createWebSocket?: (url: string) => HomeRegistrySocket;
    },
  ) {
    this.crypto = options.crypto ?? defaultCrypto;
    this.sessionId = this.crypto.randomUUID();
    try {
      const raw = options.vault.get("home");
      const saved: SavedHome = raw
        ? JSON.parse(raw)
        : {
            version: 1,
            config: {
              mode: "disabled",
              haUrl: "",
              region: "cn",
              callbackId: this.crypto.randomUUID(),
            },
            credentials: {},
          };
      validateSaved(saved);
      this.saved = saved;
    } catch {
      throw new Error("home_configuration_unavailable");
    }
    try {
      const snapshot = JSON.parse(options.cache?.get(dashboardCacheKey) ?? "null") as CachedHomeDashboard | null;
      if (snapshot?.scope === this.cacheScope()) {
        this.dashboardSnapshot = {
          ...snapshot,
          records: snapshot.records.map(record => {
            if (record.source !== "direct_miot" || !record.device_id) return record;
            const entity_id = upgradeMiotEntityId(record.entity_id, record.device_id);
            if (entity_id === record.entity_id) return record;
            return {
              ...record,
              entity_id,
              ...(record.snapshot ? { snapshot: { ...record.snapshot, entity_id } } : {}),
            };
          }),
        };
        const cachedModel = this.buildDashboard(
          this.dashboardSnapshot.records,
          this.dashboardSnapshot.cameraDeviceIds,
          "zh-CN",
        );
        this.semanticIndex = compileHomeSemanticIndex(cachedModel.allAppliances);
      }
    } catch { /* A missing cache does not prevent a fresh connection. */ }
  }

  private miotCredentialKey(region = this.saved.config.region): string {
    return `super-looi.miot.${region}.${MIOT_CLIENT_ID}.${encodeURIComponent(`http://homeassistant.local:8123/api/webhook/${this.saved.config.callbackId}`)}`;
  }
  private hasMiotCredential(region = this.saved.config.region): boolean {
    return Boolean(this.saved.credentials[this.miotCredentialKey(region)]);
  }
  private cacheScope(): string {
    const { haUrl, region } = this.saved.config;
    const enabled = resolveEnabledSources(this.saved.config);
    let miotDeviceId: string | undefined;
    const credential = this.saved.credentials[this.miotCredentialKey()];
    if (enabled.direct_miot && credential) {
      try { miotDeviceId = JSON.parse(credential).deviceId; } catch { /* Invalid credentials are handled by login. */ }
    }
    return createHash("sha256").update(JSON.stringify({
      enabled,
      ha: enabled.external_ha ? [haUrl, this.saved.credentials[credentialKey(haUrl)]] : null,
      miot: enabled.direct_miot ? [region, miotDeviceId] : null,
    })).digest("hex");
  }
  private cachedStates(): Map<string, HomeStateSnapshot> {
    return new Map(this.dashboardSnapshot?.records.flatMap((record) =>
      record.snapshot ? [[record.entity_id, record.snapshot] as const] : []) ?? []);
  }
  cachedDashboard(lang: "zh-CN" | "en-US" = "zh-CN"): HomeDashboardModel | null {
    this.assertOpen();
    const snapshot = this.dashboardSnapshot;
    return snapshot ? this.buildDashboard(snapshot.records, snapshot.cameraDeviceIds, lang) : null;
  }

  configuration(): HomeConfiguration {
    const { mode, haUrl, region, layout } = this.saved.config;
    const enabledSources = resolveEnabledSources(this.saved.config);
    return {
      mode,
      haUrl,
      region,
      hasToken: Boolean(this.saved.credentials[credentialKey(haUrl)]),
      hasMiotAccount: this.hasMiotCredential(region),
      enabledSources,
      layout: layout ?? createEmptyLayoutPreferences(),
    };
  }
  connection(): HomeConnection {
    const { mode, haUrl, region } = this.saved.config,
      owner = this.owner;
    const enabledSources = resolveEnabledSources(this.saved.config);
    const hasHaToken = Boolean(haUrl && this.saved.credentials[credentialKey(haUrl)]);
    const hasMiot = this.hasMiotCredential(region);
    return {
      mode,
      simulation: mode === "simulation" && !enabledSources.direct_miot && !enabledSources.external_ha,
      configured:
        mode === "simulation" ||
        (mode === "external_ha"
          ? hasHaToken
          : Boolean(owner)),
      healthy: Boolean(!this.closed && owner?.transport.isHealthy()),
      connectionId: this.closed ? null : (owner?.id ?? null),
      lastVerifiedAt: owner?.transport.getLastVerifiedAt() ?? null,
      error: this.lastError,
      ...(this.connectionError ? { diagnostics: this.connectionError } : {}),
      entityCount: this.entityCount,
      sources: {
        direct_miot: {
          ...this.sourceStatuses.direct_miot,
          enabled: enabledSources.direct_miot,
          configured: hasMiot,
        },
        external_ha: {
          ...this.sourceStatuses.external_ha,
          enabled: enabledSources.external_ha,
          configured: hasHaToken,
        },
        simulation: {
          ...this.sourceStatuses.simulation,
          enabled: enabledSources.simulation,
          configured: true,
        },
      },
    };
  }
  private entityCount = 0;
  private assertOpen() {
    if (this.closed) throw new Error("home_runtime_closed");
  }
  private assertCurrent(generation: number) {
    this.assertOpen();
    if (generation !== this.generation)
      throw new Error("home_connection_changed");
  }
  /** Every mutation of the encrypted envelope is synchronous: no await can split
   * read/modify/commit and concurrent OAuth/configuration writes cannot lose data. */
  private commit(next: SavedHome) {
    const previousScope = this.cacheScope();
    const raw = JSON.stringify(next);
    if (new TextEncoder().encode(raw).byteLength > 32_768)
      throw new Error("home_credential_capacity_exceeded");
    try {
      this.options.vault.set("home", raw);
    } catch {
      if (Object.keys(next.credentials).length > 0) {
        throw new Error("home_credential_store_failed");
      }
    }
    this.saved = next;
    if (previousScope !== this.cacheScope()) {
      this.dashboardSnapshot = undefined;
      this.semanticIndex = compileHomeSemanticIndex([]);
      try { this.options.cache?.remove(dashboardCacheKey); } catch { /* Cache writes are optional. */ }
    }
  }
  private invalidate() {
    this.camera?.stopAll();
    void this.stopCamera().catch(() => {});
    ++this.generation;
    this.oauth?.cancelAuthSession();
    this.oauth = undefined;
    for (const controller of this.controllers) controller.abort();
    this.controllers.clear();
    for (const socket of this.sockets) {
      try {
        socket.close();
      } catch {
        /* teardown continues */
      }
    }
    this.sockets.clear();
    this.owner = undefined;
    this.connecting = undefined;
    this.entityCount = 0;
    this.actions.clear();
    this.lastError = null;
    this.connectionError = undefined;
    this.sourceStatuses = {
      direct_miot: { enabled: false, configured: false, healthy: false, entityCount: 0, error: null },
      external_ha: { enabled: false, configured: false, healthy: false, entityCount: 0, error: null },
      simulation: { enabled: false, configured: true, healthy: false, entityCount: 0, error: null },
    };
    // Old device queues are allowed to settle as unknown, never to hold new commands.
    this.deviceQueues.clear();
    this.warmingUp = null;
    this.dashboarding = undefined;
  }

  async configure(input: HomeSettings): Promise<HomeConfiguration> {
    this.assertOpen();
    if (
      !modes.includes(input.mode) ||
      (input.region !== undefined && !regions.includes(input.region))
    )
      throw new Error("home_invalid_configuration");
    const haUrl =
      input.haUrl !== undefined
        ? input.haUrl.trim()
          ? httpsAddress(input.haUrl.trim())
          : ""
        : this.saved.config.haUrl;
    if (input.mode === "external_ha" && !haUrl)
      throw new Error("home_https_url_required");
    if (
      input.haToken !== undefined &&
      (typeof input.haToken !== "string" ||
        input.haToken.length > 8192 ||
        /[\r\n]/.test(input.haToken))
    )
      throw new Error("home_invalid_token");
    const next = copy(this.saved);
    const enabledSources: Partial<Record<HomeSourceId, boolean>> | undefined = input.enabledSources
      ? {
          direct_miot: Boolean(input.enabledSources.direct_miot),
          external_ha: Boolean(input.enabledSources.external_ha),
          simulation: Boolean(input.enabledSources.simulation),
        }
      : undefined;
    next.config = {
      ...next.config,
      mode: input.mode,
      haUrl,
      region: input.region ?? next.config.region,
      ...(enabledSources ? { enabledSources } : { enabledSources: undefined }),
    };
    if (input.haToken !== undefined) {
      if (!haUrl) throw new Error("home_https_url_required");
      if (input.haToken.trim())
        next.credentials[credentialKey(haUrl)] = input.haToken.trim();
      else delete next.credentials[credentialKey(haUrl)];
    }
    // Stop old work before persistence, including on a failing credential write.
    this.invalidate();
    this.commit(next);
    return this.configuration();
  }

  async setSourceEnabled(source: HomeSourceId, enabled: boolean): Promise<HomeConnection> {
    this.assertOpen();
    const currentSources = resolveEnabledSources(this.saved.config);
    const nextSources: Record<HomeSourceId, boolean> = {
      ...currentSources,
      [source]: enabled,
    };
    const nextMode: HomeMode = nextSources.direct_miot
      ? "direct_miot"
      : nextSources.external_ha
        ? "external_ha"
        : nextSources.simulation
          ? "simulation"
          : "disabled";
    const next = copy(this.saved);
    next.config = {
      ...next.config,
      mode: nextMode,
      enabledSources: nextSources,
    };
    this.invalidate();
    this.commit(next);
    if (nextMode === "disabled") {
      return this.connection();
    }
    return this.connect();
  }

  setApplianceLayout(
    applianceId: string,
    patch: { span?: TileSpan; order?: number },
  ): HomeLayoutPreferences {
    this.assertOpen();
    const next = copy(this.saved);
    let layout = next.config.layout ?? createEmptyLayoutPreferences();
    if (patch.span) {
      layout = updateApplianceSpan(layout, applianceId, patch.span);
    }
    if (patch.order !== undefined) {
      layout = updateApplianceOrder(layout, applianceId, patch.order);
    }
    next.config.layout = layout;
    this.commit(next);
    return layout;
  }

  /** Release only the preview consumer; Agent captures keep their own lease. */
  stopCamera(): Promise<void> {
    ++this.cameraGeneration;
    if (this.cameraSession) this.camera?.closePreview(this.cameraSession);
    this.cameraSession = undefined;
    const pending = this.cameraQueue.then(() => undefined, () => undefined);
    this.cameraQueue = pending;
    return pending;
  }

  startCamera(did: string) {
    this.assertOpen();
    const generation = ++this.cameraGeneration;
    const connectionGeneration = this.generation;
    if (this.cameraSession) this.camera?.closePreview(this.cameraSession);
    this.cameraSession = undefined;
    const current = () =>
      !this.closed &&
      generation === this.cameraGeneration &&
      connectionGeneration === this.generation;
    const pending = this.cameraQueue
      .catch(() => {})
      .then(async () => {
        if (!current()) throw new MiotCameraError("cancelled");
        if (!this.owner && this.connecting) {
          await this.connecting;
          if (!current()) throw new MiotCameraError("cancelled");
        }
        const capability = this.owner?.directMiot
          ?.listCameraCapabilities()
          .find((camera) => camera.did === did);
        if (!capability) throw new MiotCameraError("unsupported");
        if (!this.camera) throw new Error("camera_decoder_unavailable");
        const session = await this.camera.openPreview(did);
        this.cameraSession = session;
        try {
          if (!current()) {
            this.camera.closePreview(session);
            throw new MiotCameraError("cancelled");
          }
          return { sessionId: session, protocol: "native" as const };
        } catch (error) {
          if (this.cameraSession === session) this.cameraSession = undefined;
          throw error;
        }
      });
    this.cameraQueue = pending;
    return pending;
  }

  attachCamera(camera: NativeCamera) { this.camera = camera; }

  async panTiltCamera(
    did: string,
    direction: "left" | "right" | "up" | "down",
  ): Promise<void> {
    this.assertOpen();
    if (!this.owner && this.connecting) {
      await this.connecting;
      this.assertOpen();
    }
    const owner = this.owner;
    if (
      !owner ||
      !owner.directMiot
        ?.listCameraCapabilities()
        .some((camera) => camera.did === did)
    ) {
      throw new Error("camera_device_not_in_connection");
    }
    if (!this.camera) throw new Error("camera_decoder_unavailable");
    await this.camera.panTilt(did, direction);
  }

  async captureCamera(did: string, connectionId: string, signal?: AbortSignal) {
    this.assertOpen();
    const owner = this.owner;
    if (!owner || owner.id !== connectionId || !owner.directMiot?.listCameraCapabilities().some(camera => camera.did === did))
      throw new Error("camera_device_not_in_connection");
    if (signal?.aborted) throw new Error("camera_request_cancelled");
    const appliance = this.cachedDashboard()?.allAppliances.find(item => item.source === "direct_miot" && item.deviceId === did);
    const powerId = appliance?.capabilities.power?.entityId;
    const power = powerId ? owner.lastKnownSnapshots.get(powerId) : undefined;
    if (power?.state === "off" && Date.now() - Date.parse(power.last_updated) < 15_000) {
      throw new MiotCameraError("off");
    }
    if (!this.camera) throw new Error("camera_decoder_unavailable");
    const camera=this.camera;
    const requestId=camera.beginCapture(did);
    const cancel=() => camera.cancelCapture(requestId);
    signal?.addEventListener("abort",cancel,{once:true});
    let frame;
    try { frame=await camera.captureDevice(requestId); } finally { signal?.removeEventListener("abort",cancel); }
    if (signal?.aborted || owner !== this.owner) throw new Error("camera_request_cancelled");
    return frame;
  }

  private network(generation: number): typeof fetch {
    return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
      this.assertCurrent(generation);
      const controller = new AbortController(),
        upstream = init?.signal;
      const release = () => {
        this.controllers.delete(controller);
        upstream?.removeEventListener("abort", abort);
      };
      const abort = () => {
        controller.abort();
        release();
      };
      if (upstream?.aborted) abort();
      else upstream?.addEventListener("abort", abort, { once: true });
      this.controllers.add(controller);
      try {
        const fetchImpl = this.options.fetch ?? fetch;
        const response = await fetchImpl(input as Parameters<typeof fetch>[0], {
          ...init,
          signal: controller.signal,
        });
        this.assertCurrent(generation);
        if (!response.ok) {
          release();
          return response;
        }
        // Keep the abort relay until the body has settled. Dropping it at the
        // headers would disable both configuration cancellation and HA's timeout.
        return new Proxy(response, {
          get: (target, key) => {
            if (key === "json")
              return async () => {
                try {
                  this.assertCurrent(generation);
                  const value = await target.json();
                  this.assertCurrent(generation);
                  return value;
                } finally {
                  release();
                }
              };
            const value = Reflect.get(target, key, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
      } catch (error) {
        release();
        throw error;
      }
    }) as typeof fetch;
  }
  private credentialStore(generation: number): CredentialStore {
    return {
      get: async (key) => {
        this.assertCurrent(generation);
        return this.saved.credentials[key] ?? null;
      },
      set: async (key, value) => {
        this.assertCurrent(generation);
        const next = copy(this.saved);
        next.credentials[key] = value;
        this.commit(next);
      },
      delete: async (key) => {
        this.assertCurrent(generation);
        const next = copy(this.saved);
        delete next.credentials[key];
        this.commit(next);
      },
      restoreIfUnchanged: async (key, attempted, previous) => {
        // Cancellation invalidates normal writes; rollback is a narrow CAS over
        // the current envelope and never restores an old configuration snapshot.
        let current: SavedHome;
        try {
          const raw = this.options.vault.get("home");
          if (!raw) return false;
          current = JSON.parse(raw);
          validateSaved(current);
        } catch { throw new Error("home_credential_store_failed"); }
        this.saved = current;
        if (current.credentials[key] !== attempted) return false;
        const next = copy(current);
        if (previous === null) delete next.credentials[key];
        else next.credentials[key] = previous;
        this.commit(next);
        return true;
      },
    };
  }
  private auth(allowMultiSource = false): MiotOAuthClient {
    this.assertOpen();
    const enabled = resolveEnabledSources(this.saved.config);
    if (this.saved.config.mode !== "direct_miot" && !(allowMultiSource && enabled.direct_miot))
      throw new Error("miot_mode_required");
    return (this.oauth ??= new MiotOAuthClient({
      region: this.saved.config.region,
      redirectUri: `http://homeassistant.local:8123/api/webhook/${this.saved.config.callbackId}`,
      store: this.credentialStore(this.generation),
      crypto: this.crypto,
      fetch: this.network(this.generation),
    }));
  }
  async beginMiotLogin(
    region: MiotRegion = this.saved.config.region,
  ): Promise<MiotAuthSession> {
    const prevSources = resolveEnabledSources(this.saved.config);
    const hasOtherSources = Boolean(this.saved.config.enabledSources && (prevSources.external_ha || prevSources.simulation));
    const configured = this.configure({
      mode: "direct_miot",
      region,
      ...(hasOtherSources ? { enabledSources: { ...prevSources, direct_miot: true } } : {}),
    });
    const generation = this.generation;
    await configured;
    this.assertCurrent(generation);
    return this.auth(true).beginAuthSession();
  }
  interceptMiotCallback(url: string): MiotCallbackResult {
    return this.auth(true).tryInterceptCallbackUrl(url);
  }
  async finishMiotLogin(code: string, isCurrent: () => boolean = () => true): Promise<HomeConnection> {
    const generation = this.generation;
    await this.auth(true).completeAuthWithCode(code, () =>
      !this.closed && generation === this.generation &&
      this.saved.config.mode === "direct_miot" && isCurrent());
    this.assertCurrent(generation);
    return this.connect();
  }
  cancelMiotLogin() {
    this.oauth?.cancelAuthSession();
  }
  async logoutMiot(): Promise<void> {
    const auth = this.auth(true);
    const generation = this.generation;
    await auth.logout();
    this.assertCurrent(generation);
    this.invalidate();
  }

  private registrySocket(url: string, generation: number): HomeRegistrySocket {
    this.assertCurrent(generation);
    const socket: HomeRegistrySocket = (
      this.options.createWebSocket ?? ((address) => new WebSocket(address) as unknown as HomeRegistrySocket)
    )(url);
    this.sockets.add(socket);
    return {
      send: (data) => {
        this.assertCurrent(generation);
        socket.send(data);
      },
      close: () => {
        this.sockets.delete(socket);
        socket.close();
      },
      addEventListener: socket.addEventListener.bind(socket),
      removeEventListener: socket.removeEventListener.bind(socket),
    } as HomeRegistrySocket;
  }
  private guardTransport(
    transport: HaTransportAdapter,
    generation: number,
  ): HaTransportAdapter {
    const run = async <T>(operation: () => Promise<T>): Promise<T> => {
      this.assertCurrent(generation);
      const result = await operation();
      this.assertCurrent(generation);
      return result;
    };
    return {
      fetchState: (id, requiredAttributes) => run(() => transport.fetchState(id, requiredAttributes)),
      callService: (domain, service, data) =>
        run(() => transport.callService(domain, service, data)),
      ...(transport.listStates
        ? { listStates: () => run(() => transport.listStates!()) }
        : {}),
      ...(transport.fetchStates
        ? { fetchStates: (entityIds) => run(() => transport.fetchStates!(entityIds)) }
        : {}),
      ...(transport.normalizeServiceData
        ? {
            normalizeServiceData: (
              id: string,
              data: Record<string, unknown>,
            ) => {
              this.assertCurrent(generation);
              return transport.normalizeServiceData!(id, data);
            },
          }
        : {}),
      isHealthy: () =>
        generation === this.generation && !this.closed && transport.isHealthy(),
      getLastVerifiedAt: () => transport.getLastVerifiedAt(),
    };
  }
  private specResolver(generation: number): MiotSpecResolver {
    const cache = this.options.cache;
    return new MiotSpecResolver({
      fetch: this.network(generation),
      ...(cache ? { cache: {
        get: async (key: string) => cache.get(key),
        set: async (key: string, value: string) => { cache.set(key, value); },
      } } : {}),
    });
  }
  /** A fresh connection has a new opaque identity; callers cannot replay an old
   * task's command against a different account, reconnect or app session. */
  connect(): Promise<HomeConnection> {
    this.assertOpen();
    if (this.connecting) return this.connecting;
    this.invalidate();
    const generation = this.generation;
    const promise = this.openConnection(generation);
    this.connecting = promise;
    void promise.then(
      () => {
        if (this.connecting === promise) this.connecting = undefined;
      },
      () => {
        if (this.connecting === promise) this.connecting = undefined;
      },
    );
    return promise;
  }
  private async openConnection(generation: number): Promise<HomeConnection> {
    const { mode, haUrl, region, enabledSources: rawMulti } = this.saved.config;
    const enabled = resolveEnabledSources(this.saved.config);
    const activeSources = (["direct_miot", "external_ha", "simulation"] as HomeSourceId[]).filter((s) => enabled[s]);

    try {
      if (mode === "disabled" || activeSources.length === 0) {
        this.lastError = "home_disabled";
        return this.connection();
      }

      // Single-source classic path (preserves exact error semantics for existing tests)
      if (!rawMulti && activeSources.length === 1) {
        let transport: HaTransportAdapter;
        let definitions: HomeEntityDefinition[];
        let dashboardEntities: Array<HomeEntityDefinition & { source: HomeSourceId; device_model?: string; original_name?: string }> = [];

        if (mode === "simulation") {
          const now = new Date().toISOString();
          const richCatalog = createRichSimulationCatalog(now);
          // Start study_ceiling off so existing simulation control tests verify off -> on transition
          richCatalog.states["light.study_ceiling"] = {
            entity_id: "light.study_ceiling",
            state: "off",
            attributes: { friendly_name: "演示书房吸顶灯", brightness: 128, color_temp_kelvin: 4000 },
            last_changed: now,
            last_updated: now,
          };
          transport = new InMemoryHaTransportAdapter(richCatalog.states);
          definitions = [
            {
              entity_id: "light.study_ceiling",
              friendly_name: "演示书房吸顶灯",
              domain: "light",
              room: "演示书房",
              supported_features: [
                "turn_on",
                "turn_off",
                "brightness",
                "color_temp",
              ],
              allowed_range: {
                brightness: [1, 255],
                color_temp_kelvin: [2200, 6500],
              },
              is_whitelisted: true,
              max_state_age_ms: 15000,
            },
          ];
          dashboardEntities = richCatalog.entities.map((e) => ({ ...e, source: "simulation" as const }));
          this.sourceStatuses.simulation = {
            enabled: true,
            configured: true,
            healthy: true,
            entityCount: dashboardEntities.length,
            error: null,
          };
        } else if (mode === "external_ha") {
          const token = this.saved.credentials[credentialKey(haUrl)];
          if (!haUrl || !token) throw new Error("home_not_configured");
          const rest = new HomeAssistantRestTransport({
            url: haUrl,
            token,
            fetch: this.network(generation),
          });
          const states = await rest.listStates();
          this.assertCurrent(generation);
          let metadata = new Map<string, HomeEntityMetadata>();
          try {
            metadata = await (this.options.registry ?? readHomeRegistry)(
              haUrl,
              token,
              "",
              { createWebSocket: (url) => this.registrySocket(url, generation) },
            );
          } catch {
            this.assertCurrent(generation);
            this.lastError = "ha_registry_unavailable";
          }
          this.assertCurrent(generation);
          definitions = states.map((state) =>
            defineHaEntity(state, metadata.get(state.entity_id)),
          );
          dashboardEntities = definitions.map((d) => ({ ...d, source: "external_ha" as const }));
          transport = rest;
          this.sourceStatuses.external_ha = {
            enabled: true,
            configured: true,
            healthy: true,
            entityCount: definitions.length,
            error: this.lastError,
          };
        } else {
          const auth = this.auth(true);
          await auth.tokens.getAccessToken();
          this.assertCurrent(generation);
          const direct = new DirectMiotTransportAdapter({
            client: new MiotHttpClient({
              region,
              fetch: this.network(generation),
              getAccessToken: () => auth.tokens.getAccessToken(),
            }),
            specs: this.specResolver(generation),
            allowedEntities: ["*"],
          });
          definitions = await direct.discover();
          dashboardEntities = definitions.map((d) => ({ ...d, source: "direct_miot" as const }));
          transport = direct;
          this.sourceStatuses.direct_miot = {
            enabled: true,
            configured: true,
            healthy: true,
            entityCount: definitions.length,
            error: null,
          };
        }
        this.assertCurrent(generation);
        const guarded = this.guardTransport(transport, generation);
        this.owner = {
          generation,
          id: `${this.sessionId}:${generation}`,
          transport: guarded,
          gateway: new HomeAssistantGateway({
            transport: guarded,
            initialEntities: definitions,
          }),
          uiGateway: new HomeAssistantGateway({
            transport: guarded,
            initialEntities: dashboardEntities,
          }),
          dashboardEntities,
          lastKnownSnapshots: this.cachedStates(),
          ...(transport instanceof DirectMiotTransportAdapter
            ? { directMiot: transport }
            : {}),
        };
        this.entityCount = definitions.length;
        this.rebuildSemanticIndexFromOwner(this.owner);
        return this.connection();
      }

      // Multi-source concurrent aggregation path
      type ConnectedSourceResult = {
        source: HomeSourceId;
        transport: HaTransportAdapter;
        definitions: HomeEntityDefinition[];
      };

      const connectSource = async (src: HomeSourceId): Promise<ConnectedSourceResult | null> => {
        try {
          if (src === "simulation") {
            const now = new Date().toISOString();
            const rich = createRichSimulationCatalog(now);
            const simTransport = new InMemoryHaTransportAdapter(rich.states);
            this.sourceStatuses.simulation = {
              enabled: true,
              configured: true,
              healthy: true,
              entityCount: rich.entities.length,
              error: null,
            };
            return {
              source: "simulation",
              transport: simTransport,
              definitions: rich.entities,
            };
          } else if (src === "external_ha") {
            const token = this.saved.credentials[credentialKey(haUrl)];
            if (!haUrl || !token) throw new Error("home_not_configured");
            const rest = new HomeAssistantRestTransport({
              url: haUrl,
              token,
              fetch: this.network(generation),
            });
            const states = await rest.listStates();
            this.assertCurrent(generation);
            let metadata = new Map<string, HomeEntityMetadata>();
            try {
              metadata = await (this.options.registry ?? readHomeRegistry)(
                haUrl,
                token,
                "",
                { createWebSocket: (url) => this.registrySocket(url, generation) },
              );
            } catch {
              this.assertCurrent(generation);
            }
            this.assertCurrent(generation);
            const defs = states.map((state) => defineHaEntity(state, metadata.get(state.entity_id)));
            this.sourceStatuses.external_ha = {
              enabled: true,
              configured: true,
              healthy: true,
              entityCount: defs.length,
              error: null,
            };
            return {
              source: "external_ha",
              transport: rest,
              definitions: defs,
            };
          } else {
            const auth = this.auth(true);
            await auth.tokens.getAccessToken();
            this.assertCurrent(generation);
            const direct = new DirectMiotTransportAdapter({
              client: new MiotHttpClient({
                region,
                fetch: this.network(generation),
                getAccessToken: () => auth.tokens.getAccessToken(),
              }),
              specs: this.specResolver(generation),
              allowedEntities: ["*"],
            });
            const defs = await direct.discover();
            this.sourceStatuses.direct_miot = {
              enabled: true,
              configured: true,
              healthy: true,
              entityCount: defs.length,
              error: null,
            };
            return {
              source: "direct_miot",
              transport: direct,
              definitions: defs,
            };
          }
        } catch (err) {
          this.assertCurrent(generation);
          const diagnostics = transportErrorDetails(err, "home_connection_failed");
          const normErr = String(diagnostics.code);
          this.sourceStatuses[src] = {
            enabled: true,
            configured: src === "simulation",
            healthy: false,
            entityCount: 0,
            error: normErr,
            diagnostics,
          };
          return null;
        }
      };

      const connectedSources = await Promise.all(activeSources.map(connectSource));
      this.assertCurrent(generation);

      const subTransports = new Map<HomeSourceId, HaTransportAdapter>();
      const entityOwnerMap = new Map<string, HomeSourceId>();
      const allDefinitions: HomeEntityDefinition[] = [];
      const allDashboardEntities: Array<HomeEntityDefinition & { source: HomeSourceId; device_model?: string; original_name?: string }> = [];

      for (const connected of connectedSources) {
        if (!connected) continue;
        subTransports.set(connected.source, connected.transport);
        for (const d of connected.definitions) {
          if (!entityOwnerMap.has(d.entity_id)) {
            entityOwnerMap.set(d.entity_id, connected.source);
            allDefinitions.push(d);
          }
          allDashboardEntities.push({ ...d, source: connected.source });
        }
      }

      if (subTransports.size === 0) {
        for (const src of activeSources) {
          const status = this.sourceStatuses[src];
          if (status.error) {
            this.lastError = status.error;
            this.connectionError = status.diagnostics;
            break;
          }
        }
        if (!this.lastError) this.lastError = "home_connection_failed";
        this.owner = undefined;
        this.entityCount = 0;
        return this.connection();
      }

      const fetchSourceStates = async (
        source: HomeSourceId,
        t: HaTransportAdapter,
        targetIds: readonly string[],
      ): Promise<HomeStateSnapshot[]> => {
        if (!targetIds.length) return [];
        try {
          let states: HomeStateSnapshot[];
          if (t.fetchStates) {
            states = await t.fetchStates(targetIds);
          } else if (t.listStates) {
            const targetSet = new Set(targetIds);
            states = (await t.listStates()).filter((s) => targetSet.has(s.entity_id));
          } else {
            const fetched = await Promise.all(targetIds.map((id) => t.fetchState(id)));
            states = fetched.filter((s): s is HomeStateSnapshot => s !== null);
          }
          this.assertCurrent(generation);
          this.sourceStatuses[source] = {
            ...this.sourceStatuses[source],
            healthy: t.isHealthy(),
            error: null,
            diagnostics: undefined,
          };
          return states;
        } catch (error) {
          this.assertCurrent(generation);
          const diagnostics = transportErrorDetails(error, "home_state_read_failed");
          this.sourceStatuses[source] = {
            ...this.sourceStatuses[source],
            healthy: false,
            error: String(diagnostics.code),
            diagnostics,
          };
          const now = new Date().toISOString();
          return targetIds.map((entity_id) => ({
            entity_id,
            state: "unavailable",
            attributes: { read_error: diagnostics },
            last_changed: now,
            last_updated: now,
          }));
        }
      };

      const compositeTransport: HaTransportAdapter = {
        fetchState: async (entityId, requiredAttributes) => {
          const ownerSrc = entityOwnerMap.get(entityId);
          const t = ownerSrc ? subTransports.get(ownerSrc) : subTransports.values().next().value;
          return t ? t.fetchState(entityId, requiredAttributes) : null;
        },
        callService: async (domain, service, serviceData) => {
          const entityId = String(serviceData.entity_id ?? "");
          const ownerSrc = entityOwnerMap.get(entityId);
          const t = ownerSrc ? subTransports.get(ownerSrc) : subTransports.values().next().value;
          if (!t) return { success: false, error: "No transport for entity" };
          return t.callService(domain, service, serviceData);
        },
        fetchStates: async (entityIds) => {
          if (!entityIds.length) return [];
          const partitioned = new Map<HomeSourceId, string[]>();
          const unknownIds: string[] = [];
          const seen = new Set<string>();
          for (const entityId of entityIds) {
            if (seen.has(entityId)) continue;
            seen.add(entityId);
            const ownerSrc = entityOwnerMap.get(entityId);
            if (ownerSrc && subTransports.has(ownerSrc)) {
              const bucket = partitioned.get(ownerSrc) ?? [];
              bucket.push(entityId);
              partitioned.set(ownerSrc, bucket);
            } else {
              unknownIds.push(entityId);
            }
          }
          const tasks: Array<Promise<HomeStateSnapshot[]>> = [];
          for (const [source, ids] of partitioned) {
            const t = subTransports.get(source);
            if (t) tasks.push(fetchSourceStates(source, t, ids));
          }
          if (unknownIds.length > 0) {
            for (const [_source, t] of subTransports) {
              tasks.push(
                (async () => {
                  try {
                    if (t.fetchStates) return await t.fetchStates(unknownIds);
                    if (t.listStates) {
                      const unknownSet = new Set(unknownIds);
                      return (await t.listStates()).filter((s) => unknownSet.has(s.entity_id));
                    }
                    const fetched = await Promise.all(unknownIds.map((id) => t.fetchState(id)));
                    return fetched.filter((s): s is HomeStateSnapshot => s !== null);
                  } catch {
                    return [];
                  }
                })(),
              );
            }
          }
          const batches = await Promise.all(tasks);
          this.assertCurrent(generation);
          return batches.flat();
        },
        listStates: async () => {
          const entries = Array.from(subTransports.entries());
          const batches = await Promise.all(
            entries.map(async ([source, t]) => {
              if (!t.listStates) return [];
              try {
                const states = await t.listStates();
                this.assertCurrent(generation);
                this.sourceStatuses[source] = {
                  ...this.sourceStatuses[source],
                  healthy: t.isHealthy(),
                  error: null,
                  diagnostics: undefined,
                };
                return states;
              } catch (error) {
                this.assertCurrent(generation);
                const diagnostics = transportErrorDetails(error, "home_state_read_failed");
                this.sourceStatuses[source] = {
                  ...this.sourceStatuses[source],
                  healthy: false,
                  error: String(diagnostics.code),
                  diagnostics,
                };
                const now = new Date().toISOString();
                return allDefinitions
                  .filter((entity) => entityOwnerMap.get(entity.entity_id) === source)
                  .map((entity) => ({
                    entity_id: entity.entity_id,
                    state: "unavailable",
                    attributes: { read_error: diagnostics },
                    last_changed: now,
                    last_updated: now,
                  }));
              }
            }),
          );
          return batches.flat();
        },
        normalizeServiceData: (entityId, data) => {
          const ownerSrc = entityOwnerMap.get(entityId);
          const t = ownerSrc ? subTransports.get(ownerSrc) : undefined;
          return t?.normalizeServiceData ? t.normalizeServiceData(entityId, data) : data;
        },
        isHealthy: () => Array.from(subTransports.values()).some((t) => t.isHealthy()),
        getLastVerifiedAt: () => {
          for (const t of subTransports.values()) {
            const v = t.getLastVerifiedAt();
            if (v) return v;
          }
          return null;
        },
      };

      const guarded = this.guardTransport(compositeTransport, generation);
      this.owner = {
        generation,
        id: `${this.sessionId}:${generation}`,
        transport: guarded,
        gateway: new HomeAssistantGateway({
          transport: guarded,
          initialEntities: allDefinitions,
        }),
        uiGateway: new HomeAssistantGateway({
          transport: guarded,
          initialEntities: allDashboardEntities,
        }),
        dashboardEntities: allDashboardEntities,
        lastKnownSnapshots: this.cachedStates(),
        directMiot: subTransports.get("direct_miot") as
          | DirectMiotTransportAdapter
          | undefined,
      };
      this.entityCount = allDashboardEntities.length;
      if (subTransports.size > 0) { this.lastError = null; this.connectionError = undefined; }
      this.rebuildSemanticIndexFromOwner(this.owner);
      return this.connection();
    } catch (error) {
      this.assertCurrent(generation);
      this.connectionError = transportErrorDetails(error, "home_connection_failed");
      this.lastError = String(this.connectionError.code);
      this.owner = undefined;
      this.entityCount = 0;
      return this.connection();
    }
  }

  private rebuildSemanticIndexFromOwner(owner: ConnectionOwner): void {
    const rawRecords: RawHomeEntityRecord[] = owner.dashboardEntities.map((ent) => ({
      ...ent,
      snapshot: owner.lastKnownSnapshots.get(ent.entity_id) ?? null,
    }));
    const seen = new Set(rawRecords.map((r) => r.entity_id));
    if (this.dashboardSnapshot) {
      for (const record of this.dashboardSnapshot.records) {
        const status = record.source && this.sourceStatuses[record.source];
        if (status && status.enabled && !status.healthy && !seen.has(record.entity_id)) {
          rawRecords.push(record);
        }
      }
    }
    const cameraDeviceIds = owner.directMiot?.listCameraCapabilities().map((c) => c.did)
      ?? this.dashboardSnapshot?.cameraDeviceIds
      ?? [];
    const model = this.buildDashboard(rawRecords, cameraDeviceIds, "zh-CN");
    this.semanticIndex = compileHomeSemanticIndex(model.allAppliances);
  }

  getSemanticIndex(): HomeSemanticIndex {
    this.assertOpen();
    return this.semanticIndex;
  }

  warmUp(): Promise<void> {
    if (this.closed || this.saved.config.mode === "disabled") {
      return Promise.resolve();
    }
    if (this.warmingUp) return this.warmingUp;
    const promise = (async () => {
      try {
        if (!this.owner) {
          await (this.connecting ?? this.connect());
        }
        if (this.closed || !this.owner) return;
        const lastVerified = this.owner.transport.getLastVerifiedAt();
        const lastVerifiedMs = lastVerified ? Date.parse(lastVerified) : NaN;
        const isStale = !Number.isFinite(lastVerifiedMs) || Date.now() - lastVerifiedMs >= WARMUP_STALE_AGE_MS;
        if (!this.owner.transport.isHealthy() || isStale || !this.dashboardSnapshot) {
          await this.dashboard("zh-CN");
        } else {
          this.rebuildSemanticIndexFromOwner(this.owner);
        }
      } catch (error) {
        if (!this.closed && !(error instanceof Error && error.message === "home_connection_changed")) {
          const diagnostics = transportErrorDetails(error, "home_warmup_failed");
          this.connectionError = diagnostics;
          this.lastError = String(diagnostics.code);
        }
      }
    })().finally(() => {
      if (this.warmingUp === promise) {
        this.warmingUp = null;
      }
    });
    this.warmingUp = promise;
    return promise;
  }

  async dashboard(
    lang: "zh-CN" | "en-US" = "zh-CN",
  ): Promise<HomeDashboardModel> {
    this.assertOpen();
    if (!this.owner && this.saved.config.mode !== "disabled") {
      await (this.connecting ?? this.connect());
    }
    const owner = this.owner;
    if (!owner) {
      const cached = this.cachedDashboard(lang) ?? buildHomeDashboardModel([], this.saved.config.layout, lang);
      this.semanticIndex = compileHomeSemanticIndex(cached.allAppliances);
      return cached;
    }
    if (
      this.dashboarding &&
      this.dashboarding.generation === owner.generation &&
      this.dashboarding.lang === lang
    ) {
      return this.dashboarding.promise;
    }
    const promise = (async () => {
      const states = await owner.uiGateway.getStates();
      this.assertCurrent(owner.generation);
      const sourceErrors = new Map<HomeSourceId, JsonObject>();
      const entitySources = new Map(owner.dashboardEntities.map(entity => [entity.entity_id, entity.source]));
      for (const s of states) {
        const source = entitySources.get(s.entity_id);
        if (s.read_error && source) sourceErrors.set(source, s.read_error);
        if (s.snapshot && !s.read_error) {
          owner.lastKnownSnapshots.set(s.entity_id, s.snapshot);
        }
      }
      for (const source of new Set(entitySources.values())) {
        const error = sourceErrors.get(source);
        if (error) this.sourceStatuses[source] = { ...this.sourceStatuses[source], healthy: false, error: String(error.code), diagnostics: error };
        else if (this.sourceStatuses[source].diagnostics) this.sourceStatuses[source] = { ...this.sourceStatuses[source], healthy: true, error: null, diagnostics: undefined };
      }
      const snapshotMap = new Map(
        states.map((s) => {
          const snapshot = s.read_error
            ? owner.lastKnownSnapshots.get(s.entity_id) ?? s.snapshot
            : s.snapshot ?? owner.lastKnownSnapshots.get(s.entity_id) ?? null;
          return [s.entity_id, snapshot && s.read_error
            ? { ...snapshot, attributes: { ...snapshot.attributes, read_error: s.read_error } }
            : snapshot] as const;
        }),
      );
      const rawRecords: RawHomeEntityRecord[] = owner.dashboardEntities.map((ent) => ({
        ...ent,
        snapshot: snapshotMap.get(ent.entity_id) ?? null,
      }));
      // An unavailable source has no fresh directory; keep its previous cards.
      // These display records never become gateway entities or control bindings.
      rawRecords.push(...(this.dashboardSnapshot?.records.filter((record) => {
        const status = record.source && this.sourceStatuses[record.source];
        return status && status.enabled && !status.healthy && !snapshotMap.has(record.entity_id);
      }) ?? []));
      const cameraDeviceIds = this.sourceStatuses.direct_miot.enabled && !this.sourceStatuses.direct_miot.healthy
        ? this.dashboardSnapshot?.cameraDeviceIds ?? []
        : owner.directMiot?.listCameraCapabilities().map((camera) => camera.did) ?? [];
      this.dashboardSnapshot = { scope: this.cacheScope(), records: rawRecords, cameraDeviceIds };
      try {
        this.options.cache?.set(dashboardCacheKey, JSON.stringify(this.dashboardSnapshot));
      } catch { /* Keep the live dashboard when the cache cannot be written. */ }
      const model = this.buildDashboard(rawRecords, cameraDeviceIds, lang);
      this.semanticIndex = compileHomeSemanticIndex(model.allAppliances);
      return model;
    })();
    this.dashboarding = { generation: owner.generation, lang, promise };
    try {
      return await promise;
    } finally {
      if (this.dashboarding?.promise === promise) {
        this.dashboarding = undefined;
      }
    }
  }

  private buildDashboard(
    rawRecords: RawHomeEntityRecord[],
    cameraDeviceIds: string[],
    lang: "zh-CN" | "en-US",
  ): HomeDashboardModel {
    const dashboard = buildHomeDashboardModel(
      rawRecords,
      this.saved.config.layout,
      lang,
    );
    for (const appliance of dashboard.allAppliances) {
      if (
        appliance.source !== "direct_miot" ||
        !appliance.capabilities.visionStream
      )
        continue;
      const vision = appliance.capabilities.visionStream;
      vision.playbackKind =
        cameraDeviceIds.includes(appliance.deviceId) ? "native" : "unsupported";
      const powerState = rawRecords.find(
        (record) => record.entity_id === appliance.capabilities.power?.entityId,
      )?.snapshot?.state;
      if (powerState === "on" || powerState === "off")
        vision.cameraOn = powerState === "on";
      vision.streamActive = false;
      delete vision.resolutionBadge;
      vision.statusText =
        vision.playbackKind === "native"
          ? lang === "en-US"
            ? "Open to view"
            : "打开详情查看画面"
          : lang === "en-US"
            ? "Video not connected"
            : "实时视频暂未接通";
    }
    return dashboard;
  }

  private toApplianceControlSummary(
    ctrl: HomeSemanticIndex["entries"][number]["controls"][number],
  ): HomeApplianceControlSummary {
    const p = ctrl.primitive;
    if (p.kind === "toggle") {
      return {
        id: ctrl.controlId,
        entityId: ctrl.entityId,
        domain: ctrl.domain,
        kind: ctrl.kind,
        label: ctrl.label,
        tier: ctrl.tier,
        riskTier: ctrl.riskTier,
        controllable: p.controllable,
        value: p.isOn,
      };
    }
    if (p.kind === "range") {
      return {
        id: ctrl.controlId,
        entityId: ctrl.entityId,
        domain: ctrl.domain,
        kind: ctrl.kind,
        label: ctrl.label,
        tier: ctrl.tier,
        riskTier: ctrl.riskTier,
        controllable: p.controllable,
        value: p.value,
        ...(p.unit ? { unit: p.unit } : {}),
        min: p.min,
        max: p.max,
        step: p.step,
      };
    }
    if (p.kind === "choice") {
      return {
        id: ctrl.controlId,
        entityId: ctrl.entityId,
        domain: ctrl.domain,
        kind: ctrl.kind,
        label: ctrl.label,
        tier: ctrl.tier,
        riskTier: ctrl.riskTier,
        controllable: p.controllable,
        value: p.currentValue,
        options: p.options,
      };
    }
    if (p.kind === "action") {
      return {
        id: ctrl.controlId,
        entityId: ctrl.entityId,
        domain: ctrl.domain,
        kind: ctrl.kind,
        label: ctrl.label,
        tier: ctrl.tier,
        riskTier: ctrl.riskTier,
        controllable: true,
      };
    }
    return {
      id: ctrl.controlId,
      entityId: ctrl.entityId,
      domain: ctrl.domain,
      kind: ctrl.kind,
      label: ctrl.label,
      tier: ctrl.tier,
      riskTier: ctrl.riskTier,
      controllable: false,
      value: p.numericValue ?? p.value,
      ...(p.unit ? { unit: p.unit } : {}),
    };
  }

  private getCurrentAppliancesSnapshot(): HomeAppliance[] {
    const cached = this.cachedDashboard("zh-CN");
    if (cached && cached.allAppliances.length > 0) {
      return cached.allAppliances;
    }
    if (this.owner) {
      const rawRecords: RawHomeEntityRecord[] = this.owner.dashboardEntities.map((ent) => ({
        ...ent,
        snapshot: this.owner!.lastKnownSnapshots.get(ent.entity_id) ?? null,
      }));
      const cameraDeviceIds = this.owner.directMiot?.listCameraCapabilities().map((c) => c.did) ?? [];
      return this.buildDashboard(rawRecords, cameraDeviceIds, "zh-CN").allAppliances;
    }
    return [];
  }

  async listAppliances(query = "", offset = 0): Promise<HomeAppliancesPage> {
    this.assertOpen();
    if (!this.owner && this.saved.config.mode !== "disabled") {
      await (this.connecting ?? this.connect());
    }
    const owner = this.owner;
    if (!owner) {
      return {
        appliances: [],
        total: 0,
        offset: 0,
        limit: APPLIANCE_PAGE_LIMIT,
        next_offset: null,
        connectionId: null,
        simulation: false,
        instruction: "家居未连接，不能声称读取或控制了真实设备。",
      };
    }
    const dashboard = await this.dashboard("zh-CN");
    this.assertCurrent(owner.generation);
    const index = this.semanticIndex;
    const byId = new Map(dashboard.allAppliances.map((app) => [app.id, app]));
    const trimmedQuery = query.trim();

    let orderedEntries: readonly HomeSemanticIndex["entries"][number][];
    if (!trimmedQuery) {
      orderedEntries = index.entries;
    } else {
      const qLower = normalizeHomeName(trimmedQuery);
      const qSyns = new Set(getRoomSynonyms(trimmedQuery).map((r) => r.toLowerCase()));
      const semanticRes = resolveHomeSemanticQuery(index, trimmedQuery, {
        maxCandidates: index.entries.length,
      });
      const scoreMap = new Map<string, number>();
      for (const candidate of semanticRes.candidates) {
        scoreMap.set(candidate.entry.applianceId, candidate.score);
      }
      for (const entry of index.entries) {
        let bonus = 0;
        const roomMatched = entry.roomAliases.some((ra) => {
          const rl = ra.toLowerCase();
          return rl === qLower || qSyns.has(rl) || qLower.includes(rl);
        });
        if (roomMatched) bonus += 80;
        if (entry.aliases.some((a) => a.toLowerCase().includes(qLower))) bonus += 60;
        if (entry.semanticCategory.toLowerCase().includes(qLower)) bonus += 40;
        if (entry.applianceId.toLowerCase().includes(qLower)) bonus += 40;
        const app = byId.get(entry.applianceId);
        if (app?.entityIds.some((eid) => eid.toLowerCase().includes(qLower))) bonus += 50;
        if (bonus > 0) {
          scoreMap.set(entry.applianceId, Math.max(scoreMap.get(entry.applianceId) ?? 0, bonus));
        }
      }
      orderedEntries = index.entries
        .filter((e) => scoreMap.has(e.applianceId))
        .sort((a, b) => (scoreMap.get(b.applianceId) ?? 0) - (scoreMap.get(a.applianceId) ?? 0));
    }

    const safeOffset = Math.max(0, Number.isInteger(offset) ? offset : 0);
    const pageEntries = orderedEntries.slice(safeOffset, safeOffset + APPLIANCE_PAGE_LIMIT);
    const summaries: HomeApplianceSummary[] = pageEntries.map((entry) => {
      const app = byId.get(entry.applianceId);
      return {
        applianceId: entry.applianceId,
        name: entry.name,
        room: entry.assignedRoom,
        ...(entry.inferredRoom ? { inferredRoom: entry.inferredRoom } : {}),
        roomAliases: entry.roomAliases,
        source: app?.source ?? "simulation",
        online: entry.online,
        riskTier: entry.riskTier,
        semanticCategory: entry.semanticCategory,
        controls: entry.controls.map((c) => this.toApplianceControlSummary(c)),
      };
    });
    const next_offset =
      safeOffset + summaries.length < orderedEntries.length
        ? safeOffset + summaries.length
        : null;
    const { simulation } = this.connection();
    return {
      appliances: summaries,
      total: orderedEntries.length,
      offset: safeOffset,
      limit: APPLIANCE_PAGE_LIMIT,
      next_offset,
      connectionId: owner.id,
      simulation,
      instruction: simulation
        ? "离线演示数据，未读取或控制真实设备。"
        : "已返回全部匹配设备能力摘要与实时状态。",
    };
  }

  async controlPrimitive(
    target: string,
    controlId: string,
    value: unknown,
    action: HomeAction,
  ): Promise<HomeControlPrimitiveResult> {
    this.assertOpen();
    const owner = this.owner;
    if (!owner || action.connectionId !== owner.id) {
      throw homeTargetError("home_connection_changed", "home_connection_changed");
    }
    if (this.semanticIndex.entries.length === 0 && owner.dashboardEntities.length > 0) {
      this.rebuildSemanticIndexFromOwner(owner);
    }
    const index = this.semanticIndex;
    const trimmedTarget = target.trim();
    if (!trimmedTarget) {
      throw homeTargetError("home_target_name_required", "请提供设备名称或标识");
    }

    let entry =
      index.byApplianceId.get(trimmedTarget) ??
      index.byEntityId.get(trimmedTarget);

    if (!entry) {
      const resolved = resolveHomeSemanticQuery(index, trimmedTarget, {
        controlId: controlId || undefined,
        validationMode: "strict",
      });
      if (resolved.status === "ambiguous") {
        throw homeTargetError(
          "home_target_ambiguous",
          resolved.clarificationPrompt ?? "找到多个匹配设备，请进一步说明",
          {
            candidates: resolved.candidates.map((c) => ({
              applianceId: c.entry.applianceId,
              name: c.entry.name,
              room: c.entry.inferredRoom ?? c.entry.assignedRoom,
            })),
          },
        );
      }
      if (resolved.status === "none" || !resolved.appliance) {
        throw homeTargetError("home_target_not_found", `未找到设备 ${trimmedTarget}`);
      }
      entry = resolved.appliance;
    }

    if (entry.riskTier === "forbidden") {
      throw Object.assign(new Error("home_control_forbidden"), {
        code: "home_control_forbidden",
        stage: "home.risk_guard",
        riskTier: entry.riskTier,
        riskReasons: entry.riskReasons,
      });
    }

    const control =
      entry.controls.find((c) => c.controlId === controlId) ??
      entry.controls.find((c) => c.entityId === controlId) ??
      entry.controls.find((c) => c.label === controlId) ??
      (controlId === "power"
        ? entry.controls.find(
            (c) => c.kind === "toggle" && c.primitive.kind === "toggle" && c.primitive.role === "primary_power",
          )
        : undefined) ??
      entry.controls.find((c) => c.controlId.endsWith(`:${controlId}`));

    if (!control) {
      throw homeTargetError(
        "home_control_not_found",
        `设备 ${entry.name} 不包含控制项 ${controlId}`,
      );
    }

    const coercedValue = coercePrimitiveTargetValue(control.primitive.kind, value);
    const appliance = this.getCurrentAppliancesSnapshot().find((a) => a.id === entry.applianceId);
    const risk = appliance
      ? classifyControlRisk(appliance, control.primitive, coercedValue)
      : { riskTier: control.riskTier, reasons: control.riskReasons };

    if (risk.riskTier === "forbidden") {
      throw Object.assign(new Error("home_control_forbidden"), {
        code: "home_control_forbidden",
        stage: "home.risk_guard",
        riskTier: risk.riskTier,
        riskReasons: risk.reasons,
      });
    }
    if (risk.riskTier === "guard_cloud" && action.confirmGuarded !== true) {
      throw Object.assign(new Error("home_control_requires_confirmation"), {
        code: "home_control_requires_confirmation",
        stage: "home.risk_guard",
        riskTier: risk.riskTier,
        riskReasons: risk.reasons,
      });
    }

    const converted = primitiveToHomeCommand(control.primitive, coercedValue, { mode: "strict" });
    const result = await this.control(converted.command, action);
    return {
      ...result,
      actualTargetValue: converted.actualTargetValue,
      applianceId: entry.applianceId,
      controlId: control.controlId,
    };
  }

  async controlRoomBatch(
    room: string,
    options: RoomBatchControlOptions,
    actionFactory: (entityId: string, index: number) => HomeAction,
  ): Promise<RoomBatchControlResult> {
    this.assertOpen();
    if (!this.owner && this.saved.config.mode !== "disabled") {
      await (this.connecting ?? this.connect());
    }
    const owner = this.owner;
    if (!owner) {
      throw homeTargetError("home_not_connected", "当前没有可用的家居连接");
    }
    if (!this.dashboardSnapshot && this.semanticIndex.entries.length === 0) {
      await this.dashboard("zh-CN");
      this.assertCurrent(owner.generation);
    } else if (this.semanticIndex.entries.length === 0 && owner.dashboardEntities.length > 0) {
      this.rebuildSemanticIndexFromOwner(owner);
    }

    const targetRoom = room.trim();
    if (!targetRoom) {
      throw homeTargetError("home_room_required", "请提供房间名称");
    }
    const category = options.category ?? "all";
    const targetValue = options.value ?? false;
    const service = targetValue ? "turn_on" : "turn_off";
    const targetSynonyms = new Set(getRoomSynonyms(targetRoom).map((r) => normalizeHomeName(r)));
    targetSynonyms.add(controlRoomName(targetRoom));

    const appliances = this.getCurrentAppliancesSnapshot();
    const index = this.semanticIndex;

    const results: RoomBatchDeviceReceipt[] = [];
    const dispatchTargets: Array<{
      applianceId: string;
      applianceName: string;
      entityId: string;
      domain: string;
    }> = [];

    for (const appliance of appliances) {
      const entry = index.byApplianceId.get(appliance.id);
      const assignedRoom = entry?.assignedRoom ?? appliance.room;
      const inferredRoom = entry?.inferredRoom ?? extractInferredRoom(appliance.name, assignedRoom);
      const roomMatches =
        getRoomSynonyms(assignedRoom).some((r) => targetSynonyms.has(normalizeHomeName(r))) ||
        targetSynonyms.has(controlRoomName(assignedRoom)) ||
        (inferredRoom !== undefined &&
          (getRoomSynonyms(inferredRoom).some((r) => targetSynonyms.has(normalizeHomeName(r))) ||
            targetSynonyms.has(controlRoomName(inferredRoom))));
      if (!roomMatches) continue;

      const semanticCategory = entry?.semanticCategory ?? appliance.icon;
      const isLight =
        semanticCategory === "light" ||
        appliance.icon === "light" ||
        appliance.icon === "desk_lamp";
      const isHighRiskCategory =
        semanticCategory === "fridge" ||
        semanticCategory === "router" ||
        semanticCategory === "computer" ||
        semanticCategory === "valve" ||
        semanticCategory === "lock";
      const isSwitch =
        (appliance.archetype === "lighting_power" && !isLight) ||
        isHighRiskCategory ||
        appliance.icon === "switch_gang" ||
        appliance.icon === "plug";

      if (category === "light" && !isLight) continue;
      if (category === "switch" && !isSwitch) continue;
      if (
        category === "all" &&
        appliance.archetype !== "lighting_power" &&
        !isHighRiskCategory &&
        entry?.riskTier !== "forbidden" &&
        entry?.riskTier !== "guard_cloud"
      ) {
        continue;
      }

      const risk = entry
        ? { riskTier: entry.riskTier, reasons: entry.riskReasons }
        : classifyControlRisk(appliance);

      if (!isSafeForRoomBatchPower(appliance)) {
        if (
          risk.riskTier !== "safe_fast" ||
          appliance.archetype === "lighting_power" ||
          isHighRiskCategory
        ) {
          const fallbackEntityId =
            appliance.capabilities.power?.entityId ??
            appliance.capabilities.multiGang?.channels[0]?.entityId ??
            appliance.entityIds[0] ??
            appliance.id;
          results.push({
            applianceId: appliance.id,
            applianceName: appliance.name,
            entityId: fallbackEntityId,
            status: "skipped_high_risk",
            reason: risk.reasons.join(",") || "unsafe_for_room_batch_power",
            riskReasons: risk.reasons,
          });
        }
        continue;
      }

      const powerTargets = appliance.capabilities.multiGang
        ? appliance.capabilities.multiGang.channels.filter((ch) => ch.controllable)
        : appliance.capabilities.power?.controllable
          ? [appliance.capabilities.power]
          : [];

      for (const targetPower of powerTargets) {
        dispatchTargets.push({
          applianceId: appliance.id,
          applianceName: appliance.name,
          entityId: targetPower.entityId,
          domain: targetPower.domain,
        });
      }
    }

    const executedReceipts = await Promise.all(
      dispatchTargets.map(async (target, idx): Promise<RoomBatchDeviceReceipt> => {
        try {
          const outcome = await this.control(
            {
              entity_id: target.entityId,
              domain: target.domain,
              service,
              service_data: {},
            },
            actionFactory(target.entityId, idx),
          );
          if (outcome.receipt.status === "verified") {
            return {
              applianceId: target.applianceId,
              applianceName: target.applianceName,
              entityId: target.entityId,
              status: outcome.receipt.outcome === "noop" ? "noop" : "applied",
              receipt: outcome.receipt,
            };
          }
          const diag = outcome.receipt.diagnostics as
            | { stage?: unknown; error?: { code?: unknown } }
            | undefined;
          const receiptStage = typeof diag?.stage === "string" ? diag.stage : undefined;
          const receiptCode =
            outcome.receipt.reason_code ??
            (typeof diag?.error?.code === "string" ? diag.error.code : undefined);
          return {
            applianceId: target.applianceId,
            applianceName: target.applianceName,
            entityId: target.entityId,
            status: "failed",
            receipt: outcome.receipt,
            reason: outcome.receipt.reason_code ?? outcome.receipt.status,
            ...(receiptStage ? { stage: receiptStage } : {}),
            ...(receiptCode ? { code: receiptCode } : {}),
          };
        } catch (error) {
          const details = transportErrorDetails(error, "home_execution_failed");
          const errObj = error instanceof Error ? (error as { code?: unknown; stage?: unknown }) : undefined;
          const code = typeof errObj?.code === "string" ? errObj.code : String(details.code);
          const stage =
            typeof errObj?.stage === "string"
              ? errObj.stage
              : typeof details.stage === "string"
                ? details.stage
                : "home.execution";
          return {
            applianceId: target.applianceId,
            applianceName: target.applianceName,
            entityId: target.entityId,
            status: "failed",
            reason: code,
            stage,
            code,
          };
        }
      }),
    );

    const allResults = [...results, ...executedReceipts];
    return {
      room: targetRoom,
      value: targetValue,
      totalMatched: allResults.length,
      executedCount: executedReceipts.length,
      skippedCount: results.length,
      results: allResults,
    };
  }

  async list(query = "", offset = 0) {
    this.assertOpen();
    if (!this.owner) await (this.connecting ?? this.connect());
    const owner = this.owner;
    if (!owner)
      return {
        devices: [],
        total: 0,
        next_offset: null,
        ...this.connection(),
        instruction: "家居未连接，不能声称读取或控制了真实设备。",
      };
    const result = await listHomeDevices(query, Math.max(0, Number.isInteger(offset) ? offset : 0), owner.gateway);
    this.assertCurrent(owner.generation);
    const { simulation } = this.connection();
    return {
      ...result,
      devices: result.devices.map(device => ({
        ...device,
        simulation: this.isSimulatedEntity(owner, device.entity_id),
      })),
      simulation,
      connectionId: owner.id,
      instruction:
        simulation
          ? "离线演示数据，未读取或控制真实设备。"
          : result.instruction,
    };
  }

  private checkNamedControlRisk(
    owner: ConnectionOwner,
    entity: HomeEntityDefinition,
    operation: HomeOperation,
    confirmGuarded?: boolean,
  ): void {
    if (this.semanticIndex.entries.length === 0 && owner.dashboardEntities.length > 0) {
      this.rebuildSemanticIndexFromOwner(owner);
    }
    const indexEntry = this.semanticIndex.byEntityId.get(entity.entity_id);
    const appliance = indexEntry
      ? this.getCurrentAppliancesSnapshot().find((a) => a.id === indexEntry.applianceId)
      : undefined;
    const matchedControl = indexEntry?.controls.find(
      (c) => c.entityId === entity.entity_id && c.kind !== "metric",
    );
    const targetValue =
      operation.service === "turn_on"
        ? true
        : operation.service === "turn_off"
          ? false
          : undefined;
    const primitive: ApplianceControlPrimitive | undefined =
      matchedControl?.primitive ??
      (operation.service === "turn_on" || operation.service === "turn_off"
        ? {
            kind: "toggle",
            id: `${entity.entity_id}:power`,
            label: entity.friendly_name || entity.device_name || entity.entity_id,
            entityId: entity.entity_id,
            domain: entity.domain,
            serviceOn: "turn_on",
            serviceOff: "turn_off",
            isOn: false,
            controllable: true,
            role: "primary_power",
          }
        : undefined);
    const syntheticAppliance: HomeAppliance = appliance ?? {
      id: entity.entity_id,
      deviceId: entity.device_id ?? entity.entity_id,
      source: this.isSimulatedEntity(owner, entity.entity_id) ? "simulation" : "external_ha",
      sourceLabel: "",
      name: entity.device_name || entity.friendly_name || entity.entity_id,
      displayName: entity.friendly_name,
      room: entity.room ?? "",
      archetype: entity.domain === "lock" ? "vision_security" : "lighting_power",
      icon: entity.domain === "lock" ? "lock" : entity.domain === "camera" ? "camera" : "plug",
      defaultSpan: "1x1",
      span: "1x1",
      order: 0,
      online: true,
      isActive: false,
      statusBadge: "",
      conciseSubtitle: "",
      capabilities: { telemetry: [] },
      entityIds: [entity.entity_id],
    };
    const risk = classifyControlRisk(syntheticAppliance, primitive, targetValue);
    if (risk.riskTier === "forbidden") {
      throw Object.assign(new Error("home_control_forbidden"), {
        code: "home_control_forbidden",
        stage: "home.risk_guard",
        riskTier: risk.riskTier,
        riskReasons: risk.reasons,
      });
    }
    if (risk.riskTier === "guard_cloud" && confirmGuarded !== true) {
      throw Object.assign(new Error("home_control_requires_confirmation"), {
        code: "home_control_requires_confirmation",
        stage: "home.risk_guard",
        riskTier: risk.riskTier,
        riskReasons: risk.reasons,
      });
    }
  }

  async controlByName(
    target: HomeTargetName,
    operation: HomeOperation,
    requestId: string,
    actionOptions?: Pick<HomeAction, "canDispatch" | "confirmGuarded">,
  ): Promise<HomeControlResult | HomeTargetChoices> {
    this.assertOpen();
    if (!this.owner) await (this.connecting ?? this.connect());
    const owner = this.owner;
    if (!owner) {
      const connection = this.connection();
      throw homeTargetError(
        connection.error ?? "home_not_connected",
        "当前没有可用的家居连接",
        connection.diagnostics,
      );
    }

    const name = normalizeHomeName(target.name);
    const room = normalizeHomeName(target.room);
    if (!name) throw homeTargetError("home_target_name_required", "请提供设备名称");
    const entities = await owner.gateway.listEntities();
    if (owner !== this.owner)
      throw homeTargetError("home_connection_changed", "home_connection_changed");
    // Strict whole-word room canonicalization:
    // - Physically distinct rooms are NEVER merged (e.g. 主卧 ≠ 次卧, 厨房 ≠ 餐厅, 储物间 ≠ 衣帽间, 玄关 ≠ 走廊).
    // - Floor-qualified / custom registered rooms (e.g. 一楼客厅 ≠ 二楼客厅) are preserved verbatim and NEVER collapsed by substring.
    const EXACT_ROOM_ALIASES = new Map<string, string>([
      ["主卧", "主卧"],
      ["主卧室", "主卧"],
      ["master bedroom", "主卧"],
      ["次卧", "次卧"],
      ["次卧室", "次卧"],
      ["客卧", "次卧"],
      ["guest bedroom", "次卧"],
      ["second bedroom", "次卧"],
      ["secondary bedroom", "次卧"],
      ["儿童房", "儿童房"],
      ["小孩房", "儿童房"],
      ["kids room", "儿童房"],
      ["kid room", "儿童房"],
      ["children room", "儿童房"],
      ["childrens room", "儿童房"],
      ["卧室", "卧室"],
      ["睡房", "卧室"],
      ["bedroom", "卧室"],
      ["客厅", "客厅"],
      ["起居室", "客厅"],
      ["living room", "客厅"],
      ["living", "客厅"],
      ["lounge", "客厅"],
      ["书房", "书房"],
      ["study room", "书房"],
      ["study", "书房"],
      ["office", "书房"],
      ["den", "书房"],
      ["厨房", "厨房"],
      ["kitchen", "厨房"],
      ["餐厅", "餐厅"],
      ["饭厅", "餐厅"],
      ["dining room", "餐厅"],
      ["dining", "餐厅"],
      ["主卫", "主卫"],
      ["master bathroom", "主卫"],
      ["master bath", "主卫"],
      ["客卫", "客卫"],
      ["guest bathroom", "客卫"],
      ["guest bath", "客卫"],
      ["卫生间", "卫生间"],
      ["浴室", "卫生间"],
      ["洗手间", "卫生间"],
      ["厕所", "卫生间"],
      ["bathroom", "卫生间"],
      ["restroom", "卫生间"],
      ["washroom", "卫生间"],
      ["toilet", "卫生间"],
      ["阳台", "阳台"],
      ["露台", "阳台"],
      ["balcony", "阳台"],
      ["terrace", "阳台"],
      ["patio", "阳台"],
      ["玄关", "玄关"],
      ["entryway", "玄关"],
      ["foyer", "玄关"],
      ["走廊", "走廊"],
      ["过道", "走廊"],
      ["hallway", "走廊"],
      ["corridor", "走廊"],
      ["储物间", "储物间"],
      ["杂物间", "储物间"],
      ["storage", "储物间"],
      ["storage room", "储物间"],
      ["utility room", "储物间"],
      ["衣帽间", "衣帽间"],
      ["walk in closet", "衣帽间"],
      ["closet", "衣帽间"],
      ["dressing room", "衣帽间"],
    ]);
    const canonicalExplicitRoom = (raw?: string): string | undefined => {
      const cleaned = controlRoomName(raw);
      if (!cleaned) return undefined;
      const norm = normalizeHomeName(cleaned);
      if (!norm) return undefined;
      return EXACT_ROOM_ALIASES.get(norm) ?? norm;
    };

    // Known room tokens (longest first): registered entity rooms + exact bilingual room keys.
    const registeredRoomTokens = new Set<string>();
    for (const e of entities) {
      const cr = canonicalExplicitRoom(e.room);
      if (cr) registeredRoomTokens.add(cr);
      const rawNorm = normalizeHomeName(controlRoomName(e.room));
      if (rawNorm) registeredRoomTokens.add(rawNorm);
    }
    const allRoomLookupTokens = [...new Set([...registeredRoomTokens, ...EXACT_ROOM_ALIASES.keys()])]
      .filter(Boolean)
      .sort((a, b) => b.length - a.length);
    const FLOOR_QUALIFIER_RE =
      /^(一楼|二楼|三楼|四楼|五楼|地下室|负一楼|顶楼|阁楼|1楼|2楼|3楼|1f|2f|3f|first\s+floor|second\s+floor|third\s+floor|upstairs|downstairs)\s*/i;
    const isAsciiToken = (token: string): boolean => /^[a-z0-9\s]+$/i.test(token);
    const splitRoomAndRemainder = (
      rawText: string,
    ): { readonly room?: string; readonly remainder: string } => {
      const norm = normalizeHomeName(rawText);
      if (!norm) return { remainder: "" };
      // 1. Check explicit floor-qualified room prefix first (e.g. "一楼客厅台灯" -> room="一楼客厅", remainder="台灯").
      const floorMatch = FLOOR_QUALIFIER_RE.exec(norm);
      if (floorMatch) {
        const floorPrefix = floorMatch[1]!.trim();
        const afterFloor = norm.slice(floorMatch[0].length).trim();
        for (const token of allRoomLookupTokens) {
          if (isAsciiToken(token)) {
            if (afterFloor === token) {
              return { room: `${floorPrefix} ${token}`.trim(), remainder: "" };
            }
            if (afterFloor.startsWith(`${token} `)) {
              return {
                room: `${floorPrefix} ${token}`.trim(),
                remainder: afterFloor.slice(token.length).trim(),
              };
            }
          } else if (afterFloor.startsWith(token)) {
            const rest = afterFloor.slice(token.length).replace(/^(?:的|\s)+/, "").trim();
            return { room: `${floorPrefix}${token}`, remainder: rest };
          }
        }
      }
      // 2. Whole-word / prefix match against registered rooms and exact bilingual room tokens (longest first).
      for (const token of allRoomLookupTokens) {
        const canonical = EXACT_ROOM_ALIASES.get(token) ?? token;
        if (isAsciiToken(token)) {
          if (norm === token) {
            return { room: canonical, remainder: "" };
          }
          if (norm.startsWith(`${token} `)) {
            return { room: canonical, remainder: norm.slice(token.length).trim() };
          }
        } else {
          if (norm === token) {
            return { room: canonical, remainder: "" };
          }
          if (norm.startsWith(token)) {
            const rest = norm.slice(token.length).replace(/^(?:的|\s)+/, "").trim();
            return { room: canonical, remainder: rest };
          }
        }
      }
      // 3. Parenthesized trailing room suffix (e.g. "台灯（书房）").
      const suffix = /[（(]([^）)]+)[）)]$/.exec(rawText.trim());
      if (suffix?.[1]) {
        const suffixRoom = canonicalExplicitRoom(suffix[1]);
        if (suffixRoom && (EXACT_ROOM_ALIASES.has(normalizeHomeName(suffix[1])) || registeredRoomTokens.has(suffixRoom))) {
          const rest = normalizeHomeName(rawText.trim().slice(0, suffix.index));
          return { room: suffixRoom, remainder: rest };
        }
      }
      return { remainder: norm };
    };

    const parsedName = splitRoomAndRemainder(target.name);
    const explicitTargetRoom = canonicalExplicitRoom(target.room);
    const requestedRoom = explicitTargetRoom ?? parsedName.room;
    // Remainder after stripping the matched room prefix (used by pure generic-category whitelist fallback).
    const requestedRemainder = explicitTargetRoom
      ? (parsedName.room === explicitTargetRoom ? parsedName.remainder : name)
      : parsedName.remainder;

    // Pure generic category whitelist: same-room single-device fallback is ONLY allowed when the
    // room-stripped device name is an exact generic category word (zero extra unmatched modifiers).
    const GENERIC_DOMAIN_WHITELIST: Readonly<Record<string, ReadonlySet<string>>> = {
      light: new Set(["灯", "电灯", "灯光", "照明", "light", "lights", "lamp", "lamps"]),
      climate: new Set(["空调", "冷气", "暖气", "ac", "a/c", "air conditioner", "aircon", "hvac"]),
      fan: new Set(["风扇", "电风扇", "电扇", "fan", "fans"]),
      cover: new Set(["窗帘", "curtain", "curtains", "blinds", "shade", "shades"]),
      curtain: new Set(["窗帘", "curtain", "curtains", "blinds", "shade", "shades"]),
      switch: new Set(["开关", "switch"]),
      plug: new Set(["插座", "插头", "plug", "socket", "outlet"]),
    };

    const entitySlugOf = (entity: HomeEntityDefinition): string =>
      normalizeHomeName(
        entity.entity_id.includes(".")
          ? entity.entity_id.slice(entity.entity_id.indexOf(".") + 1).replaceAll("_", " ")
          : entity.entity_id,
      );
    const entityMatchesRequestedRoom = (
      entity: HomeEntityDefinition,
      appliance?: HomeSemanticIndex["entries"][number],
    ): boolean => {
      if (!requestedRoom) return true;
      // Hard rule: an explicitly registered area/room is authoritative and MUST NOT be overridden
      // by stale room words in `entity_id`, `device_name`, or `friendly_name`.
      const registeredRoom =
        canonicalExplicitRoom(entity.room) ??
        canonicalExplicitRoom(appliance?.assignedRoom);
      if (registeredRoom) {
        return registeredRoom === requestedRoom;
      }
      // Only when the entity has no registered area/room do we fall back to whole-word prefix inference.
      const inferredRooms = new Set<string>();
      for (const candidate of [
        splitRoomAndRemainder(entity.device_name ?? "").room,
        splitRoomAndRemainder(entity.friendly_name ?? "").room,
        splitRoomAndRemainder(entitySlugOf(entity)).room,
        canonicalExplicitRoom(appliance?.inferredRoom),
      ]) {
        if (candidate) inferredRooms.add(candidate);
      }
      return inferredRooms.has(requestedRoom);
    };

    // Enforce the hard room filter across ALL paths (`exact`, semantic fallback, and candidates).
    const inRoom = requestedRoom
      ? entities.filter((entity) => entityMatchesRequestedRoom(entity))
      : entities;
    const exact = inRoom.filter(entity => {
      const entityRoom = controlRoomName(entity.room);
      const withRoom = (value: string) =>
        [`${entityRoom}${value}`, `${entityRoom}的${value}`, `${entityRoom} ${value}`];
      const entitySlug = entitySlugOf(entity);
      return [entity.device_name, entity.friendly_name, entitySlug].some(label => {
        const normalized = normalizeHomeName(label);
        if (!normalized) return false;
        return normalized === name || Boolean(entityRoom && (
          (room && withRoom(name).includes(normalized)) || withRoom(normalized).includes(name)
        ));
      });
    });
    const supportsOperation = (entity: HomeEntityDefinition) =>
      entity.supported_features.includes(operation.service) &&
      Object.keys(operation.service_data).every(key =>
        entity.domain === "light" && operation.service === "turn_on" &&
        entity.supported_features.includes(key === "color_temp_kelvin" ? "color_temp" : key));
    const matches = exact.filter(supportsOperation);
    if (matches.length === 1) {
      const entity = matches[0]!;
      this.checkNamedControlRisk(owner, entity, operation, actionOptions?.confirmGuarded);
      return this.control(
        { ...operation, entity_id: entity.entity_id, domain: entity.domain },
        { connectionId: owner.id, requestId, ...actionOptions },
      );
    }
    if (exact.length === 1) {
      this.checkNamedControlRisk(owner, exact[0]!, operation, actionOptions?.confirmGuarded);
    }
    if (exact.length && !matches.length)
      throw homeTargetError("unsupported_home_command", `设备不支持请求的动作 ${operation.service}`);

    // Fallback to strict semantic resolution with hard room, pure-generic whitelist & alias guards.
    if (!exact.length) {
      if (this.semanticIndex.entries.length === 0 && owner.dashboardEntities.length > 0) {
        this.rebuildSemanticIndexFromOwner(owner);
      }
      const queryText = [target.room, target.name].filter(Boolean).join(" ").trim();
      const semantic = resolveHomeSemanticQuery(this.semanticIndex, queryText, {
        ...(requestedRoom ? { roomHint: requestedRoom } : {}),
        validationMode: "strict",
      });
      if (semantic.status === "resolved" && semantic.appliance) {
        const matchedApp = semantic.appliance;
        const bestEntityIds = new Set(matchedApp.controls.map((c) => c.entityId));
        const semanticMatches = inRoom.filter(
          (entity) =>
            bestEntityIds.has(entity.entity_id) &&
            supportsOperation(entity) &&
            entityMatchesRequestedRoom(entity, matchedApp),
        );
        if (semanticMatches.length === 1) {
          const entity = semanticMatches[0]!;
          const normalizedQuery = normalizeHomeName(queryText);
          const knownAliases = new Set(
            [
              entity.device_name,
              entity.friendly_name,
              entitySlugOf(entity),
              matchedApp.name,
              matchedApp.coreName,
              ...matchedApp.aliases,
            ]
              .map(normalizeHomeName)
              .filter(Boolean),
          );
          const genericWhitelist = GENERIC_DOMAIN_WHITELIST[entity.domain];
          const categoryMatchedWithRoom = Boolean(
            requestedRoom &&
              genericWhitelist &&
              requestedRemainder &&
              genericWhitelist.has(requestedRemainder),
          );
          const sameRoomCategoryCount = categoryMatchedWithRoom
            ? inRoom.filter(
                (candidate) =>
                  candidate.domain === entity.domain &&
                  supportsOperation(candidate) &&
                  entityMatchesRequestedRoom(candidate),
              ).length
            : 0;
          const aliasConfirmed =
            knownAliases.has(normalizedQuery) ||
            knownAliases.has(name) ||
            (categoryMatchedWithRoom && sameRoomCategoryCount === 1);
          if (aliasConfirmed) {
            this.checkNamedControlRisk(owner, entity, operation, actionOptions?.confirmGuarded);
            return this.control(
              { ...operation, entity_id: entity.entity_id, domain: entity.domain },
              { connectionId: owner.id, requestId, ...actionOptions },
            );
          }
        }
      }
    }
    const candidatePool = requestedRoom
      ? inRoom.filter((entity) => supportsOperation(entity) && entityMatchesRequestedRoom(entity))
      : inRoom.filter(supportsOperation);
    const candidates = matches.length
      ? searchHomeEntities("", matches)
      : searchHomeEntities(name, candidatePool);
    if (!candidates.length)
      throw homeTargetError("home_target_not_found", `未找到设备 ${[target.room, target.name].filter(Boolean).join(" ")}`);
    return {
      status: "needs_selection",
      candidates: candidates.slice(0, 30).map(entity => ({
        ...entity,
        simulation: this.isSimulatedEntity(owner, entity.entity_id),
      })),
      total: candidates.length,
      simulation: this.connection().simulation,
      connectionId: owner.id,
    };
  }

  private isCameraPowerEntity(owner: ConnectionOwner, entityId: string): boolean {
    const entry = owner.dashboardEntities.find((e) => e.entity_id === entityId);
    if (!entry || entry.source !== "direct_miot") return false;
    const cameraDids = owner.directMiot?.listCameraCapabilities().map((c) => c.did);
    if (cameraDids?.length && entry.device_id && cameraDids.includes(entry.device_id)) {
      return true;
    }
    return entry.domain === "camera" || this.semanticIndex.byEntityId.get(entityId)?.semanticCategory === "camera";
  }

  private isSimulatedEntity(owner: ConnectionOwner, entityId: string): boolean {
    const source = owner.dashboardEntities.find(entity => entity.entity_id === entityId)?.source;
    return source ? source === "simulation" : this.connection().simulation;
  }
  /** requestId is an authenticated UI event/tool-call identity, not model text.
   * Consume it before queueing. Failures and unknown outcomes are never replayed. */
  control(
    command: HomeControlCommand,
    action: HomeAction,
  ): Promise<HomeControlResult> {
    this.assertOpen();
    if (action.signal?.aborted)
      return Promise.reject(new Error("home_action_cancelled"));
    const owner = this.owner;
    if (!owner || action.connectionId !== owner.id)
      return Promise.reject(homeTargetError("home_connection_changed", "home_connection_changed"));
    if (!/^[a-zA-Z0-9_.:-]{1,160}$/.test(action.requestId))
      return Promise.reject(new Error("home_invalid_request_id"));
    if (this.actions.has(action.requestId))
      return Promise.reject(new Error("home_action_already_consumed"));
    this.actions.add(action.requestId);
    while (this.actions.size > MAX_DEDUP_ACTIONS) {
      const oldest = this.actions.values().next().value;
      if (oldest === undefined) break;
      this.actions.delete(oldest);
    }
    const requestId = action.requestId;
    const captured = copy(command);
    const simulation = this.isSimulatedEntity(owner, captured.entity_id);
    const queueKey =
      owner.dashboardEntities.find((e) => e.entity_id === captured.entity_id)?.device_id ||
      captured.entity_id;
    const abort = () => {
      if (owner.generation === this.generation) this.invalidate();
    };
    action.signal?.addEventListener("abort", abort, { once: true });
    const prev = this.deviceQueues.get(queueKey) ?? Promise.resolve();
    const pending = prev.then(
      async (): Promise<HomeControlResult> => {
        try {
          if (action.signal?.aborted) throw new Error("home_action_cancelled");
          this.assertCurrent(owner.generation);
          if (action.canDispatch && !action.canDispatch()) {
            throw Object.assign(new Error("home_action_cancelled"), {
              code: "home_action_cancelled",
              stage: "home.dispatch",
            });
          }
          if (captured.service === "turn_off" && this.isCameraPowerEntity(owner, captured.entity_id)) {
            void this.stopCamera().catch(() => {});
          }
          const targetGateway = owner.dashboardEntities.some((e) => e.entity_id === captured.entity_id)
            ? owner.uiGateway
            : owner.gateway;
          const cachedSnapshot = owner.lastKnownSnapshots.get(captured.entity_id);
          const skipPreRead =
            (captured.service === "press" || captured.service === "send_message") &&
            cachedSnapshot?.attributes?.has_status_criterion === false;
          const executeOptions: ExecuteCommandOptions = {
            pollIntervalsMs: simulation ? SIMULATION_POLL_INTERVALS_MS : NETWORK_POLL_INTERVALS_MS,
            ...(skipPreRead ? { skipPreRead: true } : {}),
          };
          const receipt = await targetGateway.executeCommand(captured, executeOptions);
          this.assertCurrent(owner.generation);
          if (
            receipt.status === "verified" &&
            (receipt.outcome === "applied" || receipt.outcome === "noop") &&
            receipt.readbacks[0]?.value &&
            typeof receipt.readbacks[0].value === "object" &&
            !Array.isArray(receipt.readbacks[0].value)
          ) {
            const rb = receipt.readbacks[0];
            const val = rb.value as { state?: unknown; attributes?: unknown };
            if (typeof val.state === "string") {
              const prevSnap = owner.lastKnownSnapshots.get(captured.entity_id);
              owner.lastKnownSnapshots.set(captured.entity_id, {
                entity_id: captured.entity_id,
                state: val.state,
                attributes:
                  val.attributes && typeof val.attributes === "object" && !Array.isArray(val.attributes)
                    ? (val.attributes as HomeStateSnapshot["attributes"])
                    : {},
                last_changed: prevSnap?.last_changed ?? rb.observed_at,
                last_updated: rb.observed_at,
              });
            }
          }
          return {
            receipt,
            simulation,
            connectionId: owner.id,
            instruction: simulation
              ? "仅离线演示，未控制真实设备。"
              : homeControlInstruction(receipt),
          };
        } catch (error) {
          if (
            error instanceof Error &&
            (error as { code?: unknown; stage?: unknown }).code === "home_action_cancelled" &&
            (error as { stage?: unknown }).stage === "home.dispatch"
          ) {
            throw error;
          }
          const diagnostics = transportErrorDetails(error, "home_execution_failed");
          return {
            simulation,
            connectionId: owner.id,
            receipt: {
              schema_version: "0.2",
              receipt_id: `home_${randomUUID()}`,
              action_id: requestId,
              task_id: null,
              receipt_seq: 1,
              executor_id: "nsh_home_runtime",
              recorded_at: new Date().toISOString(),
              status: "unknown",
              reason_code:
                this.closed || owner.generation !== this.generation
                  ? "connection_changed_requires_verification"
                  : String(diagnostics.code),
              readbacks: [],
              diagnostics: { stage: "execution", error: diagnostics },
            },
            instruction:
              "操作结果未知。依据 diagnostics.error 说明实际失败原因；不得自动重试或声称已完成。",
          };
        } finally {
          action.signal?.removeEventListener("abort", abort);
        }
      },
    );
    const tail = pending.catch(() => {}).finally(() => {
      if (this.deviceQueues.get(queueKey) === tail) {
        this.deviceQueues.delete(queueKey);
      }
    });
    this.deviceQueues.set(queueKey, tail);
    return pending;
  }
  suspend(): void {
    if (!this.closed) this.invalidate();
  }
  close(): void {
    if (!this.closed) {
      this.closed = true;
      this.invalidate();
    }
  }
}
