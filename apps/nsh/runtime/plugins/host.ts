import type { DatabaseSync } from "node:sqlite";
import type { LangfuseTracer, TraceContext } from "@super-looi/runtime/telemetry";
import {
  DualLoopAiBus,
  type DualLoopAiBusBridge,
  type RegisteredFastPathDomainPack,
} from "./ai-bus.js";
import type { ModelProviderCatalogRegistry } from "@super-looi/runtime/agent/llm-providers";
import { HostModelProviderBroker } from "./model-provider-registry.js";
import { extractGuestCommandAuthError, parseGuestCommandInvocations } from "./guest-command.js";
import type {
  CliReceipt,
  EffectScope,
  PluginAuthSnapshot,
  PluginBodyAttentionCapability,
  PluginBodyCapability,
  PluginContext,
  PluginDefinition,
  PluginEvent,
  PluginFaceCapability,
  PluginFailure,
  PluginLanRoomCapability,
  PluginLifecycleState,
  PluginManagementCapability,
  PluginManifest,
  PluginNetworkCapability,
  PluginPaths,
  PluginRuntime,
  PluginSecretCapability,
  PluginSnapshot,
  PluginStorage,
  PluginMediaWebPlayerCapability,
  PluginSystemCalendarCapability,
  PluginTaskContext,
  PluginVisionCapability,
  PluginEmbodiedWebRtcCapability,
  PluginMotionCapability,
  PluginWebSocketConnection,
  PluginWebSocketOptions,
  ResumableStageView,
} from "./contracts.js";
import type { Vault } from "../vault.js";
import { createEffectScope } from "./effect-scope.js";
import { extractPluginFailure, PluginKernelError } from "./errors.js";
import {
  verifyNshPackage,
  type NshPackageEnvelope,
  type VerifiedNshPackage,
  type VerifyNshPackageOptions,
} from "./package-loader.js";
import {
  PluginServiceBroker,
  validateAndSortPluginTopology,
  type ValidatedTopology,
} from "./service-registry.js";
import { PluginStageManager } from "./stage-manager.js";
import { createPluginTelemetryCapability } from "./telemetry.js";

export type PluginWebSocketConnector = (
  url: string,
  options?: PluginWebSocketOptions,
) => Promise<PluginWebSocketConnection>;

export interface PluginHostHardwareDrivers {
  createFaceCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginFaceCapability | undefined;
  createBodyCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginBodyCapability | undefined;
  createBodyAttentionCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginBodyAttentionCapability | undefined;
  createVisionCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginVisionCapability | undefined;
  createWebRtcCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginEmbodiedWebRtcCapability | undefined;
  createMotionCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginMotionCapability | undefined;
  createMediaWebPlayerCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginMediaWebPlayerCapability | undefined;
  createSystemCalendarCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginSystemCalendarCapability | undefined;
  createLanCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginLanRoomCapability | undefined;
  createSecretCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginSecretCapability | undefined;
  createNetworkCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginNetworkCapability | undefined;
  createManagementCapability?: (manifest: PluginManifest, scope: EffectScope) => PluginManagementCapability | undefined;
  resolvePluginPaths?: (pluginId: string) => PluginPaths;
  vault?: Vault;
  connectWebSocket?: PluginWebSocketConnector;
  onSecretValuesChanged?: (pluginId: string, values: readonly string[]) => void;
  aiBridge?: DualLoopAiBusBridge;
  tracer?: LangfuseTracer;
  modelProviderCatalog?: ModelProviderCatalogRegistry;
  activeTraceContext?: () => TraceContext | undefined;
}

interface ManagedPluginEntry {
  definition: PluginDefinition<any, any>;
  readonly storage: PluginStorage;
  source: "builtin" | "marketplace";
  enabled: boolean;
  installedVersion: string;
  migrated: boolean;
  lifecycle: PluginLifecycleState;
  state: Record<string, unknown>;
  auth?: PluginAuthSnapshot;
  permissions?: Map<string, Extract<PluginEvent, { type: "permission_changed" }>>;
  lastExecution?: CliReceipt;
  lastError?: PluginFailure;
  scope?: EffectScope;
  runtime?: PluginRuntime<any, any>;
  mounting: boolean;
  generation: number;
  startingGeneration?: number;
  startingPromise?: Promise<void>;
  transitionQueue: Promise<void>;
}

function toStringRecord(entries: Record<string, unknown>, state: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, val] of Object.entries(entries)) {
    if (typeof val === "string") out[key] = val;
    else if (typeof val === "number" || typeof val === "boolean") out[key] = String(val);
  }
  if (state && typeof state === "object") {
    for (const [key, val] of Object.entries(state as Record<string, unknown>)) {
      if (key === "cliVersion") continue;
      if (typeof val === "string") out[key] = val;
    }
  }
  return out;
}

/**
 * Plugin Microkernel Host v2:
 * Owns package catalog, SQLite installation & namespaced KV storage, SemVer migrations,
 * DAG cross-plugin service topology, EffectScope lifecycle unwinding, Stage arbitration, and Dual-Loop AI bus.
 */
export class PluginHost {
  private topology: ValidatedTopology;
  private readonly entries = new Map<string, ManagedPluginEntry>();
  private readonly listeners = new Set<(event: PluginEvent) => void>();
  private readonly foregroundListeners = new Map<string, Set<(active: boolean) => void>>();
  private readonly pluginSecretsByPluginId = new Map<string, readonly string[]>();
  private foregroundActive = true;
  readonly services: PluginServiceBroker;
  readonly stage: PluginStageManager;
  readonly ai: DualLoopAiBus;
  readonly modelProviders: HostModelProviderBroker;
  readonly modelProviderCatalog: ModelProviderCatalogRegistry;
  private closing = false;

  constructor(
    private readonly database: DatabaseSync,
    definitions: readonly PluginDefinition<any, any>[],
    private readonly drivers: PluginHostHardwareDrivers = {},
  ) {
    this.topology = validateAndSortPluginTopology(definitions.map((d) => d.manifest));
    this.ensureSchemaAndMigrateLegacySettings();

    this.stage = new PluginStageManager(
      (pluginId, presentation, revision) => {
        this.emit({
          type: "stage_changed",
          pluginId,
          ...(revision !== undefined ? { revision } : {}),
          presentation,
        });
        this.ai?.notifyStageChanged();
        for (const entry of this.entries.values()) {
          if (entry.definition.manifest.permissions.includes("stage.ui")) {
            this.publishSnapshot(entry);
          }
        }
      },
      (resumable) => {
        this.emit({
          type: "resumable_changed",
          resumable,
        });
      },
    );

    this.ai = new DualLoopAiBus(() => this.stage.activePluginId(), drivers.aiBridge);
    this.modelProviders = new HostModelProviderBroker(drivers.modelProviderCatalog);
    this.modelProviderCatalog = this.modelProviders.catalog;

    this.services = new PluginServiceBroker(
      this.topology,
      async (event) => {
        if (this.closing) return;
        await this.suspendHardDependents(event.providerPluginId);
      },
      ({ consumerPluginId, serviceId, error }) => {
        if (this.closing) return;
        const entry = this.entries.get(consumerPluginId);
        if (!entry) return;
        entry.lastError = extractPluginFailure(
          error,
          `${consumerPluginId}.whenAvailable(${serviceId})`,
          "ERR_PLUGIN_DEPENDENCY_BIND_FAILED",
        );
        this.publishSnapshot(entry);
      },
    );

    const defsById = new Map(definitions.map((d) => [d.manifest.id, d]));

    for (const pluginId of this.topology.bootOrder) {
      const definition = defsById.get(pluginId)!;
      const manifest = definition.manifest;
      const storage = this.createStorageForPlugin(manifest.id);

      const savedRow = this.database
        .prepare("SELECT enabled, installed_version, source FROM plugin_installations WHERE id = ?")
        .get(manifest.id) as
        | { enabled: number; installed_version: string; source: string }
        | undefined;

      const enabled = manifest.builtinCore ? true : (savedRow ? Boolean(savedRow.enabled) : true);
      const installedVersion = savedRow ? savedRow.installed_version : manifest.version;
      const source: "builtin" | "marketplace" =
        savedRow?.source === "marketplace" ? "marketplace" : "builtin";

      if (!savedRow || (manifest.builtinCore && !savedRow.enabled)) {
        this.saveInstallationRow(manifest.id, enabled, installedVersion, source);
      }

      const initialState = (definition.initialState(storage) ?? {}) as Record<string, unknown>;
      const hasHardDeps = (manifest.dependencies ?? []).some((d) => !d.optional);

      const entry: ManagedPluginEntry = {
        definition,
        storage,
        source,
        enabled,
        installedVersion,
        migrated: installedVersion === manifest.version || !definition.migrate,
        lifecycle: !enabled ? "stopped" : hasHardDeps ? "waiting_dependency" : "registered",
        state: structuredClone(initialState),
        mounting: false,
        generation: 0,
        transitionQueue: Promise.resolve(),
      };
      this.entries.set(manifest.id, entry);

      // Mount synchronous runtime shell when enabled, migrated, and free of unsatisfied hard dependencies.
      if (enabled && entry.migrated && this.services.areHardDependenciesSatisfied(manifest)) {
        try {
          this.mountEntrySync(entry);
        } catch {
          // Recorded on entry.lastError & entry.lifecycle = "failed".
        }
      } else if (enabled && !entry.migrated) {
        void this.enqueue(entry, () => this.migrateAndMountIfReady(entry)).catch(() => {});
      }
    }
  }

  private ensureSchemaAndMigrateLegacySettings(): void {
    this.database.exec(`
      CREATE TABLE IF NOT EXISTS plugin_installations (
        id TEXT PRIMARY KEY,
        enabled INTEGER NOT NULL,
        installed_version TEXT NOT NULL,
        source TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS plugin_kv_storage (
        plugin_id TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        PRIMARY KEY (plugin_id, key)
      );
    `);

    const hasLegacy = this.database
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'plugin_settings'")
      .get() as { name: string } | undefined;

    if (!hasLegacy) return;

    const legacyRows = this.database
      .prepare("SELECT id, enabled, configuration FROM plugin_settings")
      .all() as Array<{ id: string; enabled: number; configuration: string }>;

    for (const row of legacyRows) {
      const existing = this.database
        .prepare("SELECT id FROM plugin_installations WHERE id = ?")
        .get(row.id);
      if (existing) continue;

      const manifest = this.topology.manifestsById.get(row.id);
      const version = manifest?.version ?? "1.0.0";
      this.saveInstallationRow(row.id, Boolean(row.enabled), version, "builtin");

      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(row.configuration) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const upsertKv = this.database.prepare(
        "INSERT INTO plugin_kv_storage (plugin_id, key, value) VALUES (?, ?, ?) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value",
      );
      for (const [k, v] of Object.entries(parsed)) {
        upsertKv.run(row.id, k, JSON.stringify(v));
      }
    }
  }

  private saveInstallationRow(
    id: string,
    enabled: boolean,
    installedVersion: string,
    source: "builtin" | "marketplace" = "builtin",
  ): void {
    this.database
      .prepare(
        `INSERT INTO plugin_installations (id, enabled, installed_version, source, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           enabled = excluded.enabled,
           installed_version = excluded.installed_version,
           source = excluded.source,
           updated_at = excluded.updated_at`,
      )
      .run(id, Number(enabled), installedVersion, source, new Date().toISOString());
  }

  private createStorageForPlugin(pluginId: string): PluginStorage {
    const getStmt = this.database.prepare(
      "SELECT value FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?",
    );
    const setStmt = this.database.prepare(
      "INSERT INTO plugin_kv_storage (plugin_id, key, value) VALUES (?, ?, ?) ON CONFLICT(plugin_id, key) DO UPDATE SET value = excluded.value",
    );
    const delStmt = this.database.prepare(
      "DELETE FROM plugin_kv_storage WHERE plugin_id = ? AND key = ?",
    );
    const allStmt = this.database.prepare(
      "SELECT key, value FROM plugin_kv_storage WHERE plugin_id = ?",
    );

    return {
      get: <T = unknown>(key: string): T | undefined => {
        const row = getStmt.get(pluginId, key) as { value: string } | undefined;
        if (!row) return undefined;
        return JSON.parse(row.value) as T;
      },
      set: <T = unknown>(key: string, value: T): void => {
        setStmt.run(pluginId, key, JSON.stringify(value));
      },
      delete: (key: string): void => {
        delStmt.run(pluginId, key);
      },
      entries: (): Record<string, unknown> => {
        const rows = allStmt.all(pluginId) as Array<{ key: string; value: string }>;
        const out: Record<string, unknown> = {};
        for (const row of rows) {
          out[row.key] = JSON.parse(row.value);
        }
        return out;
      },
    };
  }

  private createBuiltinSecretCapability(manifest: PluginManifest): PluginSecretCapability | undefined {
    const vault = this.drivers.vault;
    if (!vault || !manifest.permissions.includes("storage.secrets")) {
      return undefined;
    }
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(manifest.id)) {
      throw new PluginKernelError({
        stage: `plugin:${manifest.id}:secrets.init`,
        code: "ERR_PLUGIN_INVALID_SECRET_SLOT",
        pluginId: manifest.id,
        reason: `Plugin ID "${manifest.id}" cannot map to a credential vault slot`,
      });
    }
    const slot = `plugin.${manifest.id}`;
    const validateInnerKey = (key: string, stage: string): string => {
      if (typeof key !== "string" || !/^[a-zA-Z0-9._-]{1,128}$/.test(key)) {
        throw new PluginKernelError({
          stage,
          code: "ERR_PLUGIN_INVALID_SECRET_KEY",
          pluginId: manifest.id,
          reason: `Invalid secret key "${String(key)}"`,
        });
      }
      return key;
    };
    const syncSecrets = (map: Record<string, string>, notify: boolean): void => {
      const values = Object.values(map).filter((val) => val.length >= 4);
      this.pluginSecretsByPluginId.set(manifest.id, values);
      if (notify) {
        this.drivers.onSecretValuesChanged?.(manifest.id, values);
      }
    };
    const readMap = (stage: string, notify = false): Record<string, string> => {
      const raw = vault.get(slot);
      if (!raw || !raw.trim()) {
        syncSecrets({}, notify);
        return {};
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch (error) {
        throw new PluginKernelError({
          stage,
          code: "ERR_PLUGIN_SECRETS_CORRUPT",
          pluginId: manifest.id,
          reason: `Secret storage for plugin "${manifest.id}" is corrupted`,
          cause: error,
        });
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new PluginKernelError({
          stage,
          code: "ERR_PLUGIN_SECRETS_CORRUPT",
          pluginId: manifest.id,
          reason: `Secret storage for plugin "${manifest.id}" must be a key-value map`,
        });
      }
      const out: Record<string, string> = {};
      for (const [k, v] of Object.entries(parsed as Record<string, unknown>)) {
        if (typeof v === "string") {
          out[k] = v;
        }
      }
      syncSecrets(out, notify);
      return out;
    };
    const writeMap = (map: Record<string, string>): void => {
      const entries = Object.entries(map);
      if (entries.length === 0) {
        vault.remove(slot);
      } else {
        vault.set(slot, JSON.stringify(map));
      }
      syncSecrets(map, true);
    };

    // Hydrate existing secrets at mount time so tracer & redactSecrets protect them from startup.
    readMap(`plugin:${manifest.id}:secrets.init`, true);

    return {
      get: (key: string) => {
        const normalizedKey = validateInnerKey(key, `plugin:${manifest.id}:secrets.get`);
        return readMap(`plugin:${manifest.id}:secrets.get`)[normalizedKey];
      },
      set: (key: string, value: string) => {
        const stage = `plugin:${manifest.id}:secrets.set`;
        const normalizedKey = validateInnerKey(key, stage);
        if (typeof value !== "string" || value.length === 0 || value.length > 16_384) {
          throw new PluginKernelError({
            stage,
            code: "ERR_PLUGIN_INVALID_SECRET_VALUE",
            pluginId: manifest.id,
            reason: `Secret value for "${normalizedKey}" must be a non-empty string within 16384 chars`,
          });
        }
        const map = readMap(stage);
        map[normalizedKey] = value;
        writeMap(map);
      },
      delete: (key: string) => {
        const stage = `plugin:${manifest.id}:secrets.delete`;
        const normalizedKey = validateInnerKey(key, stage);
        const map = readMap(stage);
        if (normalizedKey in map) {
          delete map[normalizedKey];
          writeMap(map);
        }
      },
      keys: () => Object.keys(readMap(`plugin:${manifest.id}:secrets.keys`)),
    };
  }

  private createBuiltinNetworkCapability(
    manifest: PluginManifest,
    defaultScope: EffectScope,
  ): PluginNetworkCapability | undefined {
    const connector = this.drivers.connectWebSocket;
    if (!connector || !manifest.permissions.includes("network.websocket")) {
      return undefined;
    }
    return {
      connectWebSocket: async (url, options, targetScope = defaultScope) => {
        const stage = `plugin:${manifest.id}:network.connectWebSocket`;
        if (this.closing || !targetScope.active) {
          throw new PluginKernelError({
            stage,
            code: "ERR_PLUGIN_SCOPE_DISPOSED",
            pluginId: manifest.id,
            reason: `Cannot open WebSocket on disposed scope for "${manifest.id}"`,
          });
        }
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(url);
        } catch (error) {
          throw new PluginKernelError({
            stage,
            code: "ERR_PLUGIN_INVALID_URL",
            pluginId: manifest.id,
            reason: `Invalid WebSocket URL "${url}"`,
            cause: error,
          });
        }
        if (parsedUrl.protocol !== "wss:" && parsedUrl.protocol !== "ws:") {
          throw new PluginKernelError({
            stage,
            code: "ERR_PLUGIN_INVALID_URL",
            pluginId: manifest.id,
            reason: `WebSocket URL must use ws: or wss:, got "${parsedUrl.protocol}"`,
          });
        }

        const raw = await connector(url, options);
        if (this.closing || !targetScope.active) {
          await raw.close(1000, "plugin_scope_disposed").catch(() => {});
          throw new PluginKernelError({
            stage,
            code: "ERR_PLUGIN_SCOPE_DISPOSED",
            pluginId: manifest.id,
            reason: `Plugin scope disposed while establishing WebSocket for "${manifest.id}"`,
          });
        }

        let closed = false;
        let detachDispose = () => {};
        const closeSafely = async (code?: number | null, reason?: string | null) => {
          if (closed) return;
          closed = true;
          detachDispose();
          await raw.close(code ?? 1000, reason ?? "normal_closure").catch(() => {});
        };
        detachDispose = targetScope.onDispose(() => closeSafely(1000, "plugin_scope_disposed"));

        return {
          write: (data) => raw.write(data),
          read: () => raw.read(),
          close: (code, reason) => closeSafely(code, reason),
          get closeCode() {
            return raw.closeCode ?? null;
          },
          get closeReason() {
            return raw.closeReason ?? null;
          },
          get tlsPeerSha256() {
            return raw.tlsPeerSha256 ?? null;
          },
          get droppedDataFrames() {
            return raw.droppedDataFrames ?? 0;
          },
          dispose: () => {
            detachDispose();
            raw.dispose?.();
          },
        };
      },
    };
  }

  secretValues(): string[] {
    const out: string[] = [];
    for (const values of this.pluginSecretsByPluginId.values()) {
      for (const secret of values) {
        out.push(secret);
      }
    }
    return out;
  }

  private mountEntrySync(entry: ManagedPluginEntry): void {
    if ((entry.runtime && entry.scope?.active) || entry.mounting) return;
    const manifest = entry.definition.manifest;
    const scope = createEffectScope(`plugin:${manifest.id}`, manifest.id);
    entry.scope = scope;
    entry.mounting = true;

    const paths: PluginPaths = this.drivers.resolvePluginPaths?.(manifest.id) ?? {
      dataDir: `/home/agent/plugins/${manifest.id}`,
      cacheDir: `/home/agent/plugins/${manifest.id}/cache`,
    };

    const secrets =
      this.drivers.createSecretCapability?.(manifest, scope) ??
      this.createBuiltinSecretCapability(manifest);
    const network =
      this.drivers.createNetworkCapability?.(manifest, scope) ??
      this.createBuiltinNetworkCapability(manifest, scope);

    const context: PluginContext<any> = {
      manifest,
      scope,
      forkScope: (label) => scope.fork(label),
      services: this.services.createScopedRegistry(manifest, scope),
      storage: entry.storage,
      paths,
      enabled: () => entry.enabled && !this.closing,
      lifecycle: () => entry.lifecycle,
      ensureStarted: async () => {
        if (entry.lifecycle === "active" && entry.runtime && entry.scope?.active) {
          return;
        }
        if (entry.startingPromise && entry.startingGeneration === entry.generation) {
          await entry.startingPromise;
          return;
        }
        await this.enqueue(entry, () => this.activateInternal(entry));
        if ((entry.lifecycle as PluginLifecycleState) === "active") {
          await this.reconcileWaitingPlugins();
        }
      },
      onAppForegroundChange: (listener, targetScope = scope) => {
        if (!targetScope.active) {
          throw new PluginKernelError({
            stage: "plugin.lifecycle.onAppForegroundChange",
            code: "ERR_PLUGIN_SCOPE_DISPOSED",
            pluginId: manifest.id,
            reason: `Cannot register foreground listener on disposed scope for "${manifest.id}"`,
          });
        }
        let bucket = this.foregroundListeners.get(manifest.id);
        if (!bucket) {
          bucket = new Set();
          this.foregroundListeners.set(manifest.id, bucket);
        }
        bucket.add(listener);
        let removed = false;
        const remove = () => {
          if (removed) return;
          removed = true;
          const current = this.foregroundListeners.get(manifest.id);
          if (current) {
            current.delete(listener);
            if (current.size === 0) {
              this.foregroundListeners.delete(manifest.id);
            }
          }
        };
        const detach = targetScope.onDispose(remove);
        return () => {
          detach();
          remove();
        };
      },
      getState: () => structuredClone(entry.state),
      setState: (updater) => {
        const next =
          typeof updater === "function"
            ? (updater as (prev: Record<string, unknown>) => Record<string, unknown>)(
                structuredClone(entry.state),
              )
            : updater;
        entry.state = structuredClone(next);
        this.publishSnapshot(entry);
      },
      getAuth: () => (entry.auth ? structuredClone(entry.auth) : undefined),
      setAuth: (auth) => {
        entry.auth = auth ? structuredClone(auth) : undefined;
        this.publishSnapshot(entry);
      },
      getLastError: () => (entry.lastError ? structuredClone(entry.lastError) : undefined),
      setLastExecution: (receipt) => {
        entry.lastExecution = receipt ? structuredClone(receipt) : undefined;
        this.publishSnapshot(entry);
      },
      setLastError: (failure) => {
        entry.lastError = failure ? structuredClone(failure) : undefined;
        this.publishSnapshot(entry);
      },
      markFailed: (failure) => {
        entry.lifecycle = "failed";
        entry.lastError = structuredClone(failure);
        this.publishSnapshot(entry);
      },
      publish: (event) => {
        if (!scope.active) return;
        if (event.type === "permission_changed") {
          const update = { ...event, pluginId: manifest.id };
          if (update.request) (entry.permissions ??= new Map()).set(update.operation, structuredClone(update));
          else entry.permissions?.delete(update.operation);
          this.emit(update);
          return;
        }
        this.emit(event);
      },
      face: this.drivers.createFaceCapability?.(manifest, scope),
      body: this.drivers.createBodyCapability?.(manifest, scope),
      bodyAttention: this.drivers.createBodyAttentionCapability?.(manifest, scope),
      vision: this.drivers.createVisionCapability?.(manifest, scope),
      webrtc: this.drivers.createWebRtcCapability?.(manifest, scope),
      motion: this.drivers.createMotionCapability?.(manifest, scope),
      mediaWebPlayer: this.drivers.createMediaWebPlayerCapability?.(manifest, scope),
      calendar: this.drivers.createSystemCalendarCapability?.(manifest, scope),
      lan: this.drivers.createLanCapability?.(manifest, scope),
      secrets,
      network,
      ai: this.ai.createScopedCapability(manifest, scope),
      modelProviders: this.modelProviders.createScopedCapability(manifest, scope),
      stage: this.stage.createScopedCapability(manifest, scope),
      management: this.drivers.createManagementCapability?.(manifest, scope),
      telemetry: createPluginTelemetryCapability({
        pluginId: manifest.id,
        tracer: this.drivers.tracer,
        activeTraceContext: this.drivers.activeTraceContext,
      }),
    };

    scope.onDispose(() => {
      for (const operation of entry.permissions?.keys() ?? []) {
        this.emit({ type: "permission_changed", pluginId: manifest.id, operation });
      }
      entry.permissions = undefined;
    });

    try {
      entry.runtime = entry.definition.create(context);
    } catch (error) {
      entry.runtime = undefined;
      entry.scope = undefined;
      void scope.dispose().catch(() => {});
      entry.lifecycle = "failed";
      entry.lastError = extractPluginFailure(
        error,
        `${manifest.id}.create`,
        "ERR_PLUGIN_CREATE_FAILED",
      );
      this.publishSnapshot(entry);
      throw error;
    } finally {
      entry.mounting = false;
    }
  }

  private buildSnapshot(entry: ManagedPluginEntry): PluginSnapshot<any> {
    const manifest = entry.definition.manifest;
    return structuredClone({
      id: manifest.id,
      manifest,
      name: manifest.name["zh-CN"],
      description: manifest.summary["zh-CN"],
      category: manifest.category,
      version: manifest.version,
      installed: true,
      enabled: entry.enabled,
      lifecycle: entry.lifecycle,
      state: entry.state,
      configuration: toStringRecord(entry.storage.entries(), entry.state),
      dependencies: this.services.inspectDependencies(manifest),
      ...(entry.auth ? { auth: entry.auth } : {}),
      ...(entry.lastExecution ? { lastExecution: entry.lastExecution } : {}),
      ...(entry.lastError ? { lastError: entry.lastError } : {}),
      ...(this.stage.presentationForPlugin(manifest.id)
        ? { stagePresentation: this.stage.presentationForPlugin(manifest.id) }
        : {}),
    });
  }

  private publishSnapshot(entry: ManagedPluginEntry): void {
    this.emit({
      type: "state_changed",
      pluginId: entry.definition.manifest.id,
      snapshot: this.buildSnapshot(entry),
    });
  }

  private emit(event: PluginEvent): void {
    for (const listener of this.listeners) {
      listener(event);
    }
  }

  private enqueue(entry: ManagedPluginEntry, work: () => Promise<void>): Promise<void> {
    const next = entry.transitionQueue.then(work, work);
    entry.transitionQueue = next.catch(() => {});
    return next;
  }

  private requireEntry(id: string): ManagedPluginEntry {
    const entry = this.entries.get(id);
    if (!entry) {
      throw new PluginKernelError({
        stage: "plugin.host.lookup",
        code: "ERR_PLUGIN_NOT_FOUND",
        pluginId: id,
        reason: `Plugin not found: ${id}`,
      });
    }
    if (this.closing) {
      throw new PluginKernelError({
        stage: "plugin.host.closed",
        code: "ERR_PLUGIN_HOST_CLOSED",
        pluginId: id,
        reason: "Plugin host is closed",
      });
    }
    return entry;
  }

  snapshots(): PluginSnapshot<any>[] {
    return this.topology.bootOrder.map((id) => this.buildSnapshot(this.entries.get(id)!));
  }

  snapshot(id: string): PluginSnapshot<any> {
    return this.buildSnapshot(this.requireEntry(id));
  }

  permissionEvents(): Extract<PluginEvent, { type: "permission_changed" }>[] {
    const events: Extract<PluginEvent, { type: "permission_changed" }>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.enabled && entry.scope?.active) {
        for (const update of entry.permissions?.values() ?? []) {
          events.push(structuredClone(update));
        }
      }
    }
    return events;
  }

  reportGuestCommand(command: string, exitCode: number | null, stderr: string): void {
    const activeByExecutable = new Map<string, NonNullable<PluginRuntime<any, any>["guestCommand"]>[]>();
    for (const entry of this.entries.values()) {
      const cli = entry.runtime?.guestCommand;
      if (!entry.enabled || !entry.scope?.active || !cli) continue;
      let list = activeByExecutable.get(cli.executable);
      if (!list) {
        list = [];
        activeByExecutable.set(cli.executable, list);
      }
      list.push(cli);
    }
    if (activeByExecutable.size === 0) return;

    const invocations = parseGuestCommandInvocations(command, new Set(activeByExecutable.keys()));
    if (invocations.length === 0) return;

    const authError = extractGuestCommandAuthError(stderr);
    if (authError) {
      // In compound commands (e.g. `cd /w && lark-cli ...`), the last matched invocation
      // is the one most likely to have produced the failing stderr envelope.
      const target = invocations[invocations.length - 1]!;
      const handlers = activeByExecutable.get(target.executable);
      if (handlers?.length) {
        handlers[0]!.onResult(target.operation, authError);
        return;
      }
    }

    if (exitCode === 0) {
      for (const invocation of invocations) {
        if (!invocation.canClearOnZeroExit) continue;
        for (const cli of activeByExecutable.get(invocation.executable) ?? []) {
          cli.onResult(invocation.operation);
        }
      }
    }
  }

  subscribe(listener: (event: PluginEvent) => void): () => void {
    this.listeners.add(listener);
    for (const entry of this.entries.values()) {
      if (entry.enabled && entry.scope?.active) {
        for (const update of entry.permissions?.values() ?? []) listener(structuredClone(update));
      }
    }
    return () => {
      this.listeners.delete(listener);
    };
  }

  get(id: string): PluginRuntime<any, any> {
    const entry = this.requireEntry(id);
    if (!entry.runtime) {
      if (!entry.enabled) {
        throw new PluginKernelError({
          stage: "plugin.host.get",
          code: "ERR_PLUGIN_DISABLED",
          pluginId: id,
          reason: `Plugin "${id}" is disabled`,
        });
      }
      if (!entry.migrated) {
        throw new PluginKernelError({
          stage: "plugin.host.get",
          code: "ERR_PLUGIN_MIGRATION_PENDING",
          pluginId: id,
          reason: `Plugin "${id}" version migration (${entry.installedVersion} -> ${entry.definition.manifest.version}) has not completed yet`,
        });
      }
      if (!this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
        throw new PluginKernelError({
          stage: "plugin.host.get",
          code: "ERR_PLUGIN_WAITING_DEPENDENCY",
          pluginId: id,
          reason: `Plugin "${id}" is waiting for required service dependencies`,
        });
      }
      this.mountEntrySync(entry);
    }
    return entry.runtime!;
  }

  private async runMigrationIfNeeded(entry: ManagedPluginEntry): Promise<void> {
    if (entry.migrated) return;
    const manifest = entry.definition.manifest;
    if (entry.definition.migrate) {
      try {
        await entry.definition.migrate(entry.installedVersion, manifest.version, entry.storage);
        entry.installedVersion = manifest.version;
        entry.migrated = true;
        entry.state = structuredClone(
          (entry.definition.initialState(entry.storage) ?? {}) as Record<string, unknown>,
        );
        this.saveInstallationRow(manifest.id, entry.enabled, entry.installedVersion, entry.source);
      } catch (error) {
        entry.lifecycle = "failed";
        entry.lastError = extractPluginFailure(error, "plugin.migrate", "ERR_PLUGIN_MIGRATION_FAILED");
        this.publishSnapshot(entry);
        throw error;
      }
    } else {
      entry.installedVersion = manifest.version;
      entry.migrated = true;
      this.saveInstallationRow(manifest.id, entry.enabled, entry.installedVersion, entry.source);
    }
  }

  private async migrateAndMountIfReady(entry: ManagedPluginEntry): Promise<void> {
    if (!entry.enabled || this.closing) return;
    await this.runMigrationIfNeeded(entry);
    if (!entry.enabled || this.closing) return;
    if (this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
      this.mountEntrySync(entry);
      this.publishSnapshot(entry);
    }
  }

  /** Starts all enabled plugins in DAG topological order. */
  async startAll(): Promise<void> {
    for (const id of this.topology.bootOrder) {
      const entry = this.entries.get(id)!;
      if (entry.enabled) {
        await this.startPlugin(id);
      }
    }
  }

  /**
   * Starts all enabled plugins whose `manifest.activation` is `"startup"` (the default),
   * leaving `"on_demand"` plugins (such as `codex`) mounted and lazy-ready without booting heavy guests.
   */
  async startStartupPlugins(): Promise<void> {
    for (const id of this.topology.bootOrder) {
      if (this.closing) return;
      const entry = this.entries.get(id);
      if (!entry || !entry.enabled) continue;
      if (entry.definition.manifest.activation === "on_demand") continue;
      try {
        await this.startPlugin(id);
      } catch {
        // Individual start failures are recorded on entry.lifecycle = "failed" and entry.lastError.
      }
    }
  }

  async startPlugin(id: string): Promise<PluginSnapshot<any>> {
    const entry = this.requireEntry(id);
    await this.enqueue(entry, () => this.activateInternal(entry));
    await this.reconcileWaitingPlugins();
    return this.buildSnapshot(entry);
  }

  private activateInternal(entry: ManagedPluginEntry): Promise<void> {
    if (entry.startingPromise && entry.startingGeneration === entry.generation) {
      return entry.startingPromise;
    }
    const gen = entry.generation;
    entry.startingGeneration = gen;
    const promise = this.runActivateInternal(entry, gen).finally(() => {
      if (entry.startingPromise === promise) {
        entry.startingPromise = undefined;
        entry.startingGeneration = undefined;
      }
    });
    entry.startingPromise = promise;
    return promise;
  }

  private async runActivateInternal(entry: ManagedPluginEntry, expectedGen: number): Promise<void> {
    const manifest = entry.definition.manifest;
    if (!entry.enabled || this.closing || entry.generation !== expectedGen) return;
    if (entry.lifecycle === "active" && entry.runtime && entry.scope?.active) return;

    if (!this.services.areHardDependenciesSatisfied(manifest)) {
      entry.lifecycle = "waiting_dependency";
      this.publishSnapshot(entry);
      return;
    }

    await this.runMigrationIfNeeded(entry);
    if (!entry.enabled || this.closing || entry.generation !== expectedGen) return;

    this.mountEntrySync(entry);
    const activeRuntime = entry.runtime!;
    const activeScope = entry.scope!;
    entry.lifecycle = "starting";
    entry.lastError = undefined;
    this.publishSnapshot(entry);

    try {
      await this.runLifecycleBounded(
        () => activeRuntime.start(),
        15_000,
        `${manifest.id}.start`,
        manifest.id,
        `Plugin "${manifest.id}" start timed out after 15000ms`,
      );
      if (
        !entry.enabled ||
        this.closing ||
        entry.generation !== expectedGen ||
        entry.runtime !== activeRuntime ||
        entry.scope !== activeScope ||
        !activeScope.active
      ) {
        return;
      }
      // A plugin (e.g., CLI probe failure) may explicitly mark failed/lastError without throwing.
      if ((entry.lifecycle as PluginLifecycleState) === "failed" || entry.lastError) {
        entry.lifecycle = "failed";
        this.publishSnapshot(entry);
        return;
      }
      entry.lifecycle = "active";
      this.publishSnapshot(entry);
    } catch (error) {
      if (entry.generation !== expectedGen) {
        await activeScope.dispose().catch(() => {});
        throw error;
      }
      entry.lifecycle = "failed";
      entry.lastError = entry.lastError ?? extractPluginFailure(error, `${manifest.id}.start`, "ERR_PLUGIN_START_FAILED");
      if (entry.scope === activeScope) {
        await activeScope.dispose().catch(() => {});
        entry.scope = undefined;
        entry.runtime = undefined;
      }
      this.publishSnapshot(entry);
      throw error;
    }
  }

  private async deactivateInternal(
    entry: ManagedPluginEntry,
    reason: "disabled" | "dependency_lost" | "app_shutdown",
  ): Promise<void> {
    ++entry.generation;
    entry.startingPromise = undefined;
    entry.startingGeneration = undefined;

    const manifest = entry.definition.manifest;
    const runtime = entry.runtime;
    const scope = entry.scope;
    this.stage.clearPluginResumable(manifest.id);
    this.foregroundListeners.delete(manifest.id);

    if (!runtime && !scope) {
      entry.lifecycle = reason === "dependency_lost" ? "waiting_dependency" : "stopped";
      this.publishSnapshot(entry);
      return;
    }

    // Restoring a package mounts it before start() has loaded its saved state.
    // Disposing its scope is sufficient. stop() could checkpoint an empty session.
    const registeredOnly = entry.lifecycle === "registered";
    entry.lifecycle = "stopping";
    this.publishSnapshot(entry);

    let stopError: unknown;
    try {
      if (!registeredOnly && runtime?.stop) {
        await this.runLifecycleBounded(
          () => runtime.stop!(reason),
          10_000,
          `${manifest.id}.stop`,
          manifest.id,
          `Plugin "${manifest.id}" stop timed out after 10000ms`,
        );
      }
    } catch (error) {
      stopError = error;
    }

    try {
      if (scope) {
        await this.runLifecycleBounded(
          () => scope.dispose(),
          10_000,
          `${manifest.id}.dispose`,
          manifest.id,
          `Plugin "${manifest.id}" scope dispose timed out after 10000ms`,
        );
      }
    } catch (error) {
      if (!stopError) stopError = error;
    }

    entry.scope = undefined;
    entry.runtime = undefined;

    if (stopError) {
      entry.lifecycle = "failed";
      entry.lastError =
        entry.lastError ??
        extractPluginFailure(stopError, `${manifest.id}.stop`, "ERR_PLUGIN_STOP_FAILED");
      this.publishSnapshot(entry);
      throw stopError;
    }

    entry.lifecycle = reason === "dependency_lost" ? "waiting_dependency" : "stopped";
    this.publishSnapshot(entry);
  }

  private async runLifecycleBounded(
    work: () => Promise<void> | void,
    timeoutMs: number,
    stage: string,
    pluginId: string,
    reason: string,
  ): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const promise = Promise.resolve().then(work);
    promise.catch(() => {});
    try {
      await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(
              new PluginKernelError({
                stage,
                code: "ERR_PLUGIN_LIFECYCLE_TIMEOUT",
                pluginId,
                reason,
              }),
            );
          }, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private async suspendHardDependents(providerPluginId: string): Promise<void> {
    const consumers = this.topology.hardConsumersByProvider.get(providerPluginId) ?? [];
    // Suspend in reverse topological order so upper consumers unwind before intermediate ones.
    const reverseOrder = [...this.topology.bootOrder].reverse();
    for (const consumerId of reverseOrder) {
      if (!consumers.includes(consumerId)) continue;
      const entry = this.entries.get(consumerId);
      if (!entry || !entry.enabled) continue;
      if (!this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
        await this.enqueue(entry, () => this.deactivateInternal(entry, "dependency_lost")).catch(() => {});
      }
    }
  }

  private async reconcileWaitingPlugins(): Promise<void> {
    if (this.closing) return;
    let progressed = true;
    while (progressed && !this.closing) {
      progressed = false;
      for (const pluginId of this.topology.bootOrder) {
        const entry = this.entries.get(pluginId)!;
        if (!entry.enabled || entry.lifecycle !== "waiting_dependency") continue;
        if (this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
          await this.enqueue(entry, () => this.activateInternal(entry)).catch(() => {});
          if ((entry.lifecycle as PluginLifecycleState) === "active") {
            progressed = true;
          }
        }
      }
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginSnapshot<any>> {
    const entry = this.requireEntry(id);
    if (!enabled && entry.definition.manifest.builtinCore) {
      throw new PluginKernelError({
        stage: "plugin_host.set_enabled",
        code: "ERR_PLUGIN_CORE_CANNOT_DISABLE",
        pluginId: id,
        reason: `Built-in core plugin "${id}" cannot be disabled`,
      });
    }
    await this.enqueue(entry, async () => {
      entry.enabled = enabled;
      this.saveInstallationRow(id, enabled, entry.installedVersion, entry.source);
      if (enabled) {
        await this.activateInternal(entry);
      } else {
        await this.deactivateInternal(entry, "disabled");
      }
    });
    if (enabled) {
      await this.reconcileWaitingPlugins();
    }
    return this.buildSnapshot(entry);
  }

  async configure(
    id: string,
    enabled: boolean,
    values: Record<string, string>,
  ): Promise<PluginSnapshot<any>> {
    const entry = this.requireEntry(id);
    if (!enabled && entry.definition.manifest.builtinCore) {
      throw new PluginKernelError({
        stage: "plugin_host.configure",
        code: "ERR_PLUGIN_CORE_CANNOT_DISABLE",
        pluginId: id,
        reason: `Built-in core plugin "${id}" cannot be disabled`,
      });
    }
    await this.enqueue(entry, async () => {
      const wasEnabled = entry.enabled;
      entry.enabled = enabled;
      for (const [k, v] of Object.entries(values)) {
        entry.storage.set(k, v);
      }
      this.saveInstallationRow(id, enabled, entry.installedVersion, entry.source);

      if (enabled) {
        if (this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
          await this.runMigrationIfNeeded(entry);
          this.mountEntrySync(entry);
          await entry.runtime?.configure?.(values);
          if (!wasEnabled || entry.lifecycle === "waiting_dependency") {
            await this.activateInternal(entry);
          } else {
            this.publishSnapshot(entry);
          }
        } else {
          entry.lifecycle = "waiting_dependency";
          entry.state = structuredClone(
            (entry.definition.initialState(entry.storage) ?? {}) as Record<string, unknown>,
          );
          this.publishSnapshot(entry);
        }
      } else {
        if (entry.runtime?.configure) {
          await entry.runtime.configure(values);
        } else {
          entry.state = structuredClone(
            (entry.definition.initialState(entry.storage) ?? {}) as Record<string, unknown>,
          );
        }
        await this.deactivateInternal(entry, "disabled");
      }
    });
    if (enabled) {
      await this.reconcileWaitingPlugins();
    }
    return this.buildSnapshot(entry);
  }

  setForegroundActive(active: boolean): void {
    if (this.closing || this.foregroundActive === active) return;
    this.foregroundActive = active;
    for (const [pluginId, bucket] of Array.from(this.foregroundListeners.entries())) {
      for (const listener of Array.from(bucket)) {
        try {
          listener(active);
        } catch (error) {
          const entry = this.entries.get(pluginId);
          if (entry) {
            entry.lastError = extractPluginFailure(
              error,
              `${pluginId}.onAppForegroundChange`,
              "ERR_PLUGIN_FOREGROUND_SYNC_FAILED",
            );
            this.publishSnapshot(entry);
          }
        }
      }
    }
  }

  resumableStage(): ResumableStageView | null {
    return this.stage.activeResumable();
  }

  async resumePluginStage(id?: string): Promise<void> {
    if (this.closing) return;
    const targetId = id ?? this.stage.activeResumable()?.pluginId;
    if (targetId) {
      const entry = this.entries.get(targetId);
      if (entry && entry.enabled && (entry.lifecycle === "registered" || entry.lifecycle === "starting")) {
        await this.enqueue(entry, () => this.activateInternal(entry));
        if ((entry.lifecycle as PluginLifecycleState) === "active") {
          await this.reconcileWaitingPlugins();
        }
      }
    }
    try {
      await this.stage.resumeSession(targetId);
    } catch (error) {
      if (targetId) {
        const entry = this.entries.get(targetId);
        if (entry) {
          entry.lastError = extractPluginFailure(
            error,
            `${targetId}.stage.resume`,
            "ERR_PLUGIN_STAGE_RESUME_FAILED",
          );
          this.publishSnapshot(entry);
        }
      }
      throw error;
    }
  }

  async sendCommand<TCommand = unknown, TResult = unknown>(
    id: string,
    command: TCommand,
  ): Promise<TResult> {
    const entry = this.requireEntry(id);
    if (!entry.enabled) {
      throw new PluginKernelError({
        stage: "plugin.command.dispatch",
        code: "ERR_PLUGIN_DISABLED",
        pluginId: id,
        reason: `Plugin "${id}" is disabled`,
      });
    }
    if (entry.lifecycle === "registered" || entry.lifecycle === "starting") {
      await this.enqueue(entry, () => this.activateInternal(entry));
      if ((entry.lifecycle as PluginLifecycleState) === "active") {
        await this.reconcileWaitingPlugins();
      }
    }
    const runtime = this.get(id);
    if (!runtime.handleCommand) {
      throw new PluginKernelError({
        stage: "plugin.command.dispatch",
        code: "ERR_PLUGIN_COMMAND_UNSUPPORTED",
        pluginId: id,
        reason: `Plugin "${id}" does not implement handleCommand`,
      });
    }
    return runtime.handleCommand(command);
  }

  reportStageCrash(
    pluginId: string,
    slot: "StageCanvas" | "StageCompanion" | "StageCapsule" | "StageDrawer" | "FloatingBanner",
    error: unknown,
  ): PluginFailure {
    const failure = extractPluginFailure(
      error,
      `plugin:${pluginId}:ui.${slot}`,
      "ERR_PLUGIN_STAGE_CRASH",
    );
    const entry = this.entries.get(pluginId);
    if (entry) {
      entry.lastError = structuredClone(failure);
    }
    if (slot !== "FloatingBanner") {
      this.stage.exitPluginStage(pluginId);
    }
    if (entry) {
      this.publishSnapshot(entry);
    }
    return failure;
  }

  contribution(context: PluginTaskContext) {
    return this.ai.taskContribution(context);
  }

  fastPathDomainPacks(): readonly RegisteredFastPathDomainPack[] {
    return this.ai.fastPathDomainPacks();
  }

  /**
   * Verifies a signed `.nshpkg` archive (SHA-256 + RFC 8032 Ed25519 + Manifest + Host API version),
   * validates cross-plugin DAG topology, persists installation metadata (`source = "marketplace"`),
   * runs any SemVer migration, activates the plugin, and wakes waiting dependent plugins.
   */
  async installMarketplacePackage(
    rawArchive: string | Uint8Array | NshPackageEnvelope,
    verifyOptions: VerifyNshPackageOptions,
    createDefinition: (verified: VerifiedNshPackage) => PluginDefinition<any, any>,
  ): Promise<PluginSnapshot<any>> {
    if (this.closing) {
      throw new PluginKernelError({
        stage: "plugin.marketplace.install",
        code: "ERR_PLUGIN_HOST_CLOSED",
        reason: "Cannot install Marketplace package on a closed PluginHost",
      });
    }

    const verified = verifyNshPackage(rawArchive, verifyOptions);
    const definition = createDefinition(verified);
    if (
      definition.manifest.id !== verified.manifest.id ||
      definition.manifest.version !== verified.manifest.version
    ) {
      throw new PluginKernelError({
        stage: "plugin.marketplace.install",
        code: "ERR_NSHPKG_MANIFEST_INVALID",
        pluginId: verified.manifest.id,
        reason: `Loaded definition (${definition.manifest.id}@${definition.manifest.version}) does not match verified .nshpkg manifest (${verified.manifest.id}@${verified.manifest.version})`,
      });
    }

    return this.installDefinition(definition);
  }

  async uninstall(id: string, removed?: () => void): Promise<void> {
    const entry = this.requireEntry(id);
    if (entry.definition.manifest.builtinCore) throw new PluginKernelError({
      stage: "plugin.uninstall", code: "ERR_PLUGIN_CORE", reason: id,
    });
    const topology = validateAndSortPluginTopology(this.snapshots().filter(p => p.id !== id).map(p => p.manifest));
    await this.enqueue(entry, () => this.deactivateInternal(entry, "disabled"));
    await entry.definition.uninstall?.();
    this.database.exec("SAVEPOINT remove_plugin");
    try {
      this.database.prepare("DELETE FROM plugin_installations WHERE id = ?").run(id);
      removed?.();
      this.database.exec("RELEASE remove_plugin");
    } catch (error) {
      this.database.exec("ROLLBACK TO remove_plugin; RELEASE remove_plugin");
      throw error;
    }
    this.entries.delete(id);
    this.topology = topology;
    this.services.updateTopology(topology);
  }

  private restorePluginKv(pluginId: string, entries: Record<string, unknown>): void {
    this.database.prepare("DELETE FROM plugin_kv_storage WHERE plugin_id = ?").run(pluginId);
    const insertStmt = this.database.prepare(
      "INSERT INTO plugin_kv_storage (plugin_id, key, value) VALUES (?, ?, ?)",
    );
    for (const [key, value] of Object.entries(entries)) {
      insertStmt.run(pluginId, key, JSON.stringify(value));
    }
  }

  private async activateReplacement(entry: ManagedPluginEntry, restoring = false) {
    if (!restoring || entry.definition.manifest.activation !== "on_demand") {
      return this.activateInternal(entry);
    }
    await this.runMigrationIfNeeded(entry);
    entry.lifecycle = "registered";
    if (this.services.areHardDependenciesSatisfied(entry.definition.manifest)) {
      this.mountEntrySync(entry);
    }
  }

  private async replaceExistingDefinition(
    existingEntry: ManagedPluginEntry,
    definition: PluginDefinition<any, any>,
    nextTopology: ValidatedTopology,
    options: { restoring?: boolean; mounted?: () => void },
  ): Promise<void> {
    const pluginId = definition.manifest.id;
    const wasEnabled = existingEntry.enabled;
    const prevTopology = this.topology;
    const prevDefinition = existingEntry.definition;
    const prevSource = existingEntry.source;
    const prevInstalledVersion = existingEntry.installedVersion;
    const prevMigrated = existingEntry.migrated;
    const prevState = structuredClone(existingEntry.state);
    const prevAuth = existingEntry.auth ? structuredClone(existingEntry.auth) : undefined;
    const prevLastExecution = existingEntry.lastExecution
      ? structuredClone(existingEntry.lastExecution)
      : undefined;
    const prevLastError = existingEntry.lastError
      ? structuredClone(existingEntry.lastError)
      : undefined;
    const prevKv = existingEntry.storage.entries();

    await this.deactivateInternal(existingEntry, "disabled");
    try {
      this.topology = nextTopology;
      this.services.updateTopology(nextTopology);
      existingEntry.definition = definition;
      existingEntry.source = "marketplace";
      if (!definition.migrate) {
        existingEntry.installedVersion = definition.manifest.version;
        existingEntry.migrated = true;
      } else {
        existingEntry.migrated =
          existingEntry.installedVersion === definition.manifest.version;
      }
      this.saveInstallationRow(
        pluginId,
        wasEnabled,
        existingEntry.installedVersion,
        existingEntry.source,
      );
      existingEntry.state = structuredClone(
        (definition.initialState(existingEntry.storage) ?? {}) as Record<string, unknown>,
      );
      if (wasEnabled) {
        existingEntry.enabled = true;
        await this.activateReplacement(existingEntry, options.restoring);
        if ((existingEntry.lifecycle as PluginLifecycleState) === "failed") {
          const failure = existingEntry.lastError;
          throw new PluginKernelError({
            stage: failure?.stage ?? `plugin.${pluginId}.upgrade`,
            code: failure?.code ?? "ERR_PLUGIN_UPGRADE_FAILED",
            pluginId,
            reason: failure?.reason ?? `Plugin "${pluginId}" failed to start after upgrade`,
          });
        }
      }
      options.mounted?.();
      this.publishSnapshot(existingEntry);
    } catch (error) {
      await this.deactivateInternal(existingEntry, "disabled").catch(() => {});
      this.database.exec("SAVEPOINT rollback_plugin_upgrade");
      try {
        this.restorePluginKv(pluginId, prevKv);
        this.saveInstallationRow(pluginId, wasEnabled, prevInstalledVersion, prevSource);
        this.database.exec("RELEASE rollback_plugin_upgrade");
      } catch (rollbackErr) {
        this.database.exec("ROLLBACK TO rollback_plugin_upgrade; RELEASE rollback_plugin_upgrade");
        void rollbackErr;
      }
      this.topology = prevTopology;
      this.services.updateTopology(prevTopology);
      existingEntry.definition = prevDefinition;
      existingEntry.source = prevSource;
      existingEntry.installedVersion = prevInstalledVersion;
      existingEntry.migrated = prevMigrated;
      existingEntry.state = prevState;
      existingEntry.auth = prevAuth;
      existingEntry.lastExecution = prevLastExecution;
      existingEntry.lastError = prevLastError;
      existingEntry.enabled = wasEnabled;
      if (wasEnabled) {
        await this.activateReplacement(existingEntry, options.restoring).catch(() => {});
      }
      this.publishSnapshot(existingEntry);
      throw error;
    }
  }

  async installDefinition(definition: PluginDefinition<any, any>, options: { restoring?: boolean; mounted?: () => void } = {}): Promise<PluginSnapshot<any>> {
    const existingEntry = this.entries.get(definition.manifest.id);
    const nextManifests: PluginManifest[] = [];
    for (const id of this.topology.bootOrder) {
      if (id === definition.manifest.id) {
        nextManifests.push(definition.manifest);
      } else {
        nextManifests.push(this.entries.get(id)!.definition.manifest);
      }
    }
    if (!existingEntry) {
      nextManifests.push(definition.manifest);
    }

    const nextTopology = validateAndSortPluginTopology(nextManifests);

    if (existingEntry) {
      if (existingEntry.definition.manifest.builtinCore) {
        throw new PluginKernelError({
          stage: "plugin.install",
          code: "ERR_PLUGIN_CORE_CANNOT_REPLACE",
          pluginId: definition.manifest.id,
          reason: `Built-in core plugin "${definition.manifest.id}" cannot be replaced by a marketplace package`,
        });
      }
      try {
        await this.enqueue(existingEntry, () =>
          this.replaceExistingDefinition(existingEntry, definition, nextTopology, options),
        );
      } finally {
        await this.reconcileWaitingPlugins().catch(() => {});
      }
      return this.buildSnapshot(existingEntry);
    }

    const storage = this.createStorageForPlugin(definition.manifest.id);
    const initialState = structuredClone(
      (definition.initialState(storage) ?? {}) as Record<string, unknown>,
    );
    const savedRow = this.database
      .prepare("SELECT enabled, installed_version, source FROM plugin_installations WHERE id = ?")
      .get(definition.manifest.id) as
      | { enabled: number; installed_version: string; source: string }
      | undefined;

    const enabled = savedRow ? Boolean(savedRow.enabled) : true;
    const installedVersion = definition.migrate && savedRow ? savedRow.installed_version : definition.manifest.version;
    if (!savedRow || savedRow.source !== "marketplace" || installedVersion !== savedRow.installed_version) {
      this.saveInstallationRow(
        definition.manifest.id,
        enabled,
        installedVersion,
        "marketplace",
      );
    }

    const hasHardDeps = (definition.manifest.dependencies ?? []).some((d) => !d.optional);
    const entry: ManagedPluginEntry = {
      definition,
      storage,
      source: "marketplace",
      enabled,
      installedVersion,
      migrated: installedVersion === definition.manifest.version || !definition.migrate,
      lifecycle: !enabled ? "stopped" : hasHardDeps ? "waiting_dependency" : "registered",
      state: initialState,
      mounting: false,
      generation: 0,
      transitionQueue: Promise.resolve(),
    };
    this.entries.set(definition.manifest.id, entry);
    this.topology = nextTopology;
    this.services.updateTopology(nextTopology);

    options.mounted?.();
    if (enabled && options.restoring && entry.migrated && this.services.areHardDependenciesSatisfied(definition.manifest)) {
      this.mountEntrySync(entry);
    } else if (enabled && (!options.restoring || !entry.migrated)) {
      await this.enqueue(entry, () => this.activateInternal(entry));
      await this.reconcileWaitingPlugins();
    } else {
      this.publishSnapshot(entry);
    }
    return this.buildSnapshot(entry);
  }

  async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    const reverseOrder = [...this.topology.bootOrder].reverse();
    const errors: unknown[] = [];
    for (const id of reverseOrder) {
      const entry = this.entries.get(id)!;
      try {
        await this.enqueue(entry, () => this.deactivateInternal(entry, "app_shutdown"));
      } catch (error) {
        errors.push(error);
      }
    }
    this.listeners.clear();
    if (errors.length > 0) {
      throw errors[0];
    }
  }
}
