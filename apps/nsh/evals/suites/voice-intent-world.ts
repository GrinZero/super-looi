import { DatabaseSync } from "node:sqlite";
import { ScheduleEngine, type NativeSchedulePort } from "@super-looi/runtime/schedule";
import { SqliteRuntimeStore } from "@super-looi/runtime/storage";
import { HomeRuntime } from "../../runtime/home.js";
import { VoiceTaskCoordinator } from "../../runtime/voice/task-coordinator.js";
import { createVoiceToolDefinitions, type VoiceToolDefinition } from "../../runtime/voice/tools/definitions.js";
import { VoiceHomeReferences } from "../../runtime/voice/tools/home.js";
import type { VoiceToolHost } from "../../runtime/voice/tools/types.js";

export interface VoiceIntentDeviceSpec {
  readonly entityId: string;
  readonly state: "on" | "off";
  readonly friendlyName: string;
  readonly deviceName?: string;
  readonly room?: string;
  readonly brightness?: number;
  readonly hvacModes?: readonly string[];
}

export const DEFAULT_DEVICES: readonly VoiceIntentDeviceSpec[] = [
  { entityId: "light.living_lamp", state: "off", friendlyName: "台灯", deviceName: "客厅台灯", room: "客厅", brightness: 120 },
  { entityId: "light.study_lamp", state: "on", friendlyName: "台灯", deviceName: "书房台灯", room: "书房", brightness: 200 },
  { entityId: "climate.bedroom_ac", state: "off", friendlyName: "卧室空调", deviceName: "卧室空调", room: "卧室", hvacModes: ["off", "cool", "heat"] },
];

export interface SimulatedVoiceWorld {
  readonly homeStates: ReturnType<typeof buildMockHomeRuntime>["states"];
  readonly store: SqliteRuntimeStore;
  readonly defs: readonly VoiceToolDefinition[];
  readonly byName: ReadonlyMap<string, VoiceToolDefinition>;
  readonly getMetrics: () => {
    readonly delegatedTasksCount: number;
    readonly cancelledTasks: number;
    readonly bodyActionsCount: number;
    readonly expressionsCount: number;
    readonly werewolfOpened: number;
  };
  readonly preseedHomeRef: () => Promise<void>;
  readonly preseedRunningTask: (prompt: string) => Promise<void>;
  readonly cleanup: () => Promise<void>;
}

function buildMockHomeRuntime(
  devices: readonly VoiceIntentDeviceSpec[],
  failStage: "none" | "write" | "readback",
) {
  const now = new Date().toISOString();
  const states = devices.map((d) => ({
    entity_id: d.entityId,
    state: d.state,
    attributes: {
      friendly_name: d.friendlyName,
      ...(d.brightness !== undefined ? { brightness: d.brightness } : {}),
      ...(d.hvacModes
        ? { hvac_modes: d.hvacModes }
        : d.entityId.startsWith("light.")
          ? { supported_color_modes: ["brightness", "color_temp"] }
          : {}),
    },
    last_changed: now,
    last_updated: now,
  }));
  const metadata = new Map(
    devices.map((d) => [
      d.entityId,
      {
        device_id: `dev_${d.entityId}`,
        device_name: d.deviceName ?? d.friendlyName,
        ...(d.room ? { room: d.room } : {}),
      },
    ]),
  );
  const writes: Array<{ entity_id: string; service: string; brightness?: number }> = [];
  const slots = new Map<string, string>();
  const runtime = new HomeRuntime({
    vault: {
      get: (k) => slots.get(k) ?? "",
      set: (k, v) => {
        slots.set(k, v);
      },
      remove: (k) => {
        slots.delete(k);
      },
    },
    registry: async () => metadata,
    fetch: async (input, init) => {
      const url = String(input);
      if (url.includes("/services/")) {
        if (failStage === "write") {
          return new Response("VOICE_EVAL_SECRET_TOKEN", { status: 403 });
        }
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          entity_id: string;
          brightness?: number;
        };
        const service = url.split("/").at(-1) ?? "";
        writes.push({ entity_id: body.entity_id, service, brightness: body.brightness });
        const item = states.find((s) => s.entity_id === body.entity_id);
        if (item) {
          const updatedNow = new Date().toISOString();
          item.state = service === "turn_off" ? "off" : "on";
          if (typeof body.brightness === "number") item.attributes.brightness = body.brightness;
          item.last_changed = updatedNow;
          item.last_updated = updatedNow;
        }
        return Response.json([]);
      }
      if (writes.length > 0 && failStage === "readback") {
        return new Response("VOICE_EVAL_SECRET_TOKEN", { status: 503 });
      }
      return Response.json(
        url.endsWith("/states") ? states : states.find((s) => url.endsWith(`/${s.entity_id}`)),
      );
    },
  });
  return { runtime, states };
}

export async function createSimulatedVoiceWorld(options: {
  readonly sessionId: string;
  readonly language: "zh-CN" | "en-US";
  readonly nowDate: Date;
  readonly devices?: readonly VoiceIntentDeviceSpec[];
  readonly haFailStage?: "none" | "write" | "readback";
  readonly bodyFail?: boolean;
  readonly enableWerewolfPlugin?: boolean;
}): Promise<SimulatedVoiceWorld> {
  const home = buildMockHomeRuntime(
    options.devices ?? DEFAULT_DEVICES,
    options.haFailStage ?? "none",
  );
  await home.runtime.configure({
    mode: "external_ha",
    haUrl: "https://ha.fixture.invalid",
    haToken: "VOICE_EVAL_SECRET_TOKEN",
  });

  const db = new DatabaseSync(":memory:");
  const store = new SqliteRuntimeStore(db, { now: () => options.nowDate });
  const nativePort: NativeSchedulePort = {
    permissionStatus: () => ({ notification: "granted", exactAlarmAllowed: true }),
    requestPermission: async () => ({ notification: "granted", exactAlarmAllowed: true }),
    syncUpcomingAlarms: () => {},
    cancelAlarm: () => {},
    syncQuietHours: () => {},
    postNotification: () => {},
    setAndroidKeepAlive: () => {},
    beginIosBackgroundGrace: () => null,
    endIosBackgroundGrace: () => {},
    drainEvents: () => [],
  };
  const schedEngine = new ScheduleEngine({
    store,
    nativePort,
    now: () => options.nowDate,
    getExecutor: () => undefined,
  });

  const delegatedTasks: Array<{ prompt: string; resolve: (v: { answer: string; taskId?: string }) => void }> = [];
  let cancelledTasks = 0;
  const coordinator = new VoiceTaskCoordinator({
    defaultLanguage: () => options.language,
    maxConcurrentTasks: 1,
    runTask: (prompt) =>
      new Promise((resolve) => {
        delegatedTasks.push({ prompt, resolve });
      }),
    cancelRunningTask: async () => {
      cancelledTasks++;
      return true;
    },
  });

  const refs = new VoiceHomeReferences();
  const bodyActions: Array<{ action: string; options?: unknown }> = [];
  const expressions: unknown[] = [];
  let werewolfOpened = 0;

  const host: VoiceToolHost = {
    sessionId: options.sessionId,
    taskBridge: coordinator,
    home: { runtime: home.runtime, references: refs },
    schedule: schedEngine,
    setExpression: (req) => {
      expressions.push(req);
      return { applied: true, ...req };
    },
    expressionResolver: {
      resolveWithDecision: async ({ mood }) =>
        mood.includes("眨眼") || mood.toLowerCase().includes("wink") ? "wink" : undefined,
      resolveWithSmallLlm: async ({ prompt }) =>
        prompt.includes("眨眼") ? "wink" : "happy_squint",
    },
    controlBody: async (action, _dur, opts) => {
      if (options.bodyFail) {
        throw Object.assign(new Error("VOICE_EVAL_SECRET_TOKEN BLE characteristic busy"), {
          stage: "body.write",
          code: "GATT_WRITE_FAILED",
        });
      }
      bodyActions.push({ action, options: opts });
      if (action === "read_power") {
        return { status: "verified", action, batteryPct: 88, charging: false };
      }
      return { status: "verified", action };
    },
    ...(options.enableWerewolfPlugin
      ? {
          pluginTools: [
            {
              name: "werewolf_open_lobby",
              description: "Open werewolf game lobby",
              parametersJsonSchema: { type: "object", properties: { presetId: { type: "string" } }, required: [] },
              execute: async (args) => {
                werewolfOpened++;
                return { ok: true, presetId: args.presetId ?? "9p_standard" };
              },
            },
          ],
        }
      : {}),
  };

  const defs = createVoiceToolDefinitions(host, "VOICE_EVAL_SECRET_TOKEN");
  const byName = new Map(defs.map((d) => [d.schema.name, d]));

  return {
    homeStates: home.states,
    store,
    defs,
    byName,
    getMetrics: () => ({
      delegatedTasksCount: delegatedTasks.length,
      cancelledTasks,
      bodyActionsCount: bodyActions.length,
      expressionsCount: expressions.length,
      werewolfOpened,
    }),
    preseedHomeRef: async () => {
      await byName.get("list_home_devices")?.execute({ query: "台灯" }, "preseed_refs");
    },
    preseedRunningTask: async (prompt: string) => {
      await coordinator.submit(prompt);
      await new Promise((r) => setTimeout(r, 0));
    },
    cleanup: async () => {
      for (const item of delegatedTasks) {
        item.resolve({ answer: "cleaned_up" });
      }
      home.runtime.close();
      await schedEngine.close();
      store.close();
    },
  };
}
