import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from "orca/host";
import type { EmbodiedStreamHub } from "./embodied-stream.js";
import type {
  MobileBodyPulseResult,
  MobileBodyServoDriveResult,
  MobileBodyStopResult,
  MobileCameraFrameResult,
  MobileCameraStreamState,
  MobileCancelTaskResult,
  MobileEmbodiedStatus,
  MobileMemoryListResult,
  MobileMemoryReadResult,
  MobileMemorySearchResult,
  MobileMotionHeadingResult,
  MobileOverviewSnapshot,
  MobileScheduleCreateResult,
  MobileScheduleDeleteResult,
  MobileScheduleRunNowResult,
  MobileScheduleRunsListResult,
  MobileScheduleSetEnabledResult,
  MobileSchedulesSnapshot,
  MobileScheduleSyncResult,
  MobileScheduleUpdateResult,
  MobileTaskDetail,
  MobileTasksPage,
  MobileTaskTraceExport,
  MobileWorkspaceChunkResult,
  MobileWorkspaceListResult,
  MobileWorkspaceReadResult,
} from "./generated/protocol.js";

const MAX_RENDER_TEXT_CHARS = 1_048_576;
const MAX_EDITOR_TEXT_CHARS = 4_194_304;

export function resolveReadTextLimit(surface?: string): number {
  return surface === "editor" ? MAX_EDITOR_TEXT_CHARS : MAX_RENDER_TEXT_CHARS;
}

function clampString(raw: string, maxChars = MAX_RENDER_TEXT_CHARS): { text: string; truncated: boolean } {
  if (raw.length <= maxChars) return { text: raw, truncated: false };
  return { text: raw.slice(0, maxChars), truncated: true };
}

export type RegisterRpcFn = <K extends keyof PluginRequests>(
  name: K,
  handler: (
    input: PluginRequestInput<K>,
    surface?: string,
  ) => PluginRequestOutput<K> | Promise<PluginRequestOutput<K>>,
) => void;

export type CallMobileFn = <T>(
  method: string,
  params?: Record<string, unknown>,
  timeoutMs?: number,
) => Promise<T>;

function asRecord(input: unknown): Record<string, unknown> {
  return input && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {};
}

export function registerMobileManagementRpcs(
  registerRpc: RegisterRpcFn,
  callMobile: CallMobileFn,
  streamHub?: EmbodiedStreamHub,
): void {
  registerRpc("mobile.overview.get", () =>
    callMobile<MobileOverviewSnapshot>("mobile.overview.get"),
  );
  registerRpc("mobile.tasks.list", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileTasksPage>("mobile.tasks.list", {
      offset: rec.offset ?? 0,
      limit: rec.limit ?? 20,
    });
  });
  registerRpc("mobile.tasks.get", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileTaskDetail>("mobile.tasks.get", { taskId: rec.taskId });
  });
  registerRpc("mobile.tasks.exportTrace", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileTaskTraceExport>("mobile.tasks.exportTrace", { taskId: rec.taskId });
  });
  registerRpc("mobile.tasks.cancel", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileCancelTaskResult>("mobile.tasks.cancel", { taskId: rec.taskId });
  });
  registerRpc("mobile.memory.list", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileMemoryListResult>("mobile.memory.list", { dir: rec.dir ?? "." });
  });
  registerRpc("mobile.memory.read", async (input, surface) => {
    const rec = asRecord(input);
    const res = await callMobile<MobileMemoryReadResult>("mobile.memory.read", { path: rec.path });
    const clamped = clampString(res.content, resolveReadTextLimit(surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
  registerRpc("mobile.memory.search", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileMemorySearchResult>("mobile.memory.search", {
      query: rec.query,
      limit: rec.limit ?? 20,
    });
  });
  registerRpc("mobile.workspace.list", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileWorkspaceListResult>("mobile.workspace.list", {
      dir: rec.dir ?? ".",
      maxEntries: rec.maxEntries ?? 500,
    });
  });
  registerRpc("mobile.workspace.read", async (input, surface) => {
    const rec = asRecord(input);
    const res = await callMobile<MobileWorkspaceReadResult>("mobile.workspace.read", {
      path: rec.path,
    });
    const clamped = clampString(res.content, resolveReadTextLimit(surface));
    return {
      ...res,
      content: clamped.text,
      truncated: res.truncated || clamped.truncated,
    };
  });
  registerRpc("mobile.workspace.readChunk", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileWorkspaceChunkResult>(
      "mobile.workspace.readChunk",
      {
        path: rec.path,
        offset: rec.offset ?? 0,
        length: rec.length ?? 1_048_576,
      },
      60_000,
    );
  });
  registerRpc("mobile.schedules.snapshot", () =>
    callMobile<MobileSchedulesSnapshot>("mobile.schedules.snapshot"),
  );
  registerRpc("mobile.schedules.runs.list", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileScheduleRunsListResult>("mobile.schedules.runs.list", {
      ...(rec.ruleId !== undefined ? { ruleId: rec.ruleId } : {}),
      limit: rec.limit ?? 40,
    });
  });
  registerRpc("mobile.schedules.create", (input) =>
    callMobile<MobileScheduleCreateResult>("mobile.schedules.create", asRecord(input)),
  );
  registerRpc("mobile.schedules.update", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileScheduleUpdateResult>("mobile.schedules.update", {
      ruleId: rec.ruleId,
      patch: rec.patch,
    });
  });
  registerRpc("mobile.schedules.setEnabled", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileScheduleSetEnabledResult>("mobile.schedules.setEnabled", {
      ruleId: rec.ruleId,
      enabled: rec.enabled,
    });
  });
  registerRpc("mobile.schedules.runNow", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileScheduleRunNowResult>(
      "mobile.schedules.runNow",
      { ruleId: rec.ruleId },
      60_000,
    );
  });
  registerRpc("mobile.schedules.delete", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileScheduleDeleteResult>("mobile.schedules.delete", {
      ruleId: rec.ruleId,
    });
  });
  registerRpc("mobile.schedules.sync", () =>
    callMobile<MobileScheduleSyncResult>("mobile.schedules.sync"),
  );

  registerRpc("mobile.embodied.status", () =>
    callMobile<MobileEmbodiedStatus>("mobile.embodied.status"),
  );
  registerRpc("mobile.camera.capture", async (input) => {
    const rec = asRecord(input);
    const frame = await callMobile<MobileCameraFrameResult>(
      "mobile.camera.capture",
      {
        ...(rec.facing !== undefined ? { facing: rec.facing } : {}),
        ...(rec.maxDimension !== undefined ? { maxDimension: rec.maxDimension } : {}),
      },
      20_000,
    );
    streamHub?.ingestFrame(frame);
    return frame;
  });
  registerRpc("mobile.camera.latest", async (input) => {
    const rec = asRecord(input);
    if (rec.facing !== undefined && rec.facing !== "front" && rec.facing !== "back") {
      const err = new Error(
        `[stage=mobile.camera.latest code=ERR_INVALID_PARAMS] Parameter "facing" must be "front" or "back", got ${String(rec.facing)}`,
      );
      (err as unknown as { code: string }).code = "invalid_params";
      throw err;
    }
    if (
      rec.maxDimension !== undefined &&
      rec.maxDimension !== 320 &&
      rec.maxDimension !== 640 &&
      rec.maxDimension !== 1280
    ) {
      const err = new Error(
        `[stage=mobile.camera.latest code=ERR_INVALID_PARAMS] Parameter "maxDimension" must be 320, 640, or 1280, got ${String(rec.maxDimension)}`,
      );
      (err as unknown as { code: string }).code = "invalid_params";
      throw err;
    }
    const fresh = rec.fresh === true;
    const requestedFacing = rec.facing as "front" | "back" | undefined;
    const requestedDim = rec.maxDimension as 320 | 640 | 1280 | undefined;
    const maxAgeMs =
      typeof rec.maxAgeMs === "number" && Number.isFinite(rec.maxAgeMs)
        ? Math.max(50, rec.maxAgeMs)
        : 2_500;
    const cached = !fresh ? (streamHub?.getLatestFrame() ?? null) : null;
    if (
      cached &&
      Date.now() - cached.receivedAtMs <= maxAgeMs &&
      (!requestedFacing || cached.facing === requestedFacing) &&
      (requestedDim === undefined || Math.max(cached.width, cached.height) === requestedDim)
    ) {
      return {
        seq: cached.seq,
        facing: cached.facing,
        width: cached.width,
        height: cached.height,
        capturedAtMs: cached.capturedAtMs,
        ...(cached.hfovDeg !== undefined ? { hfovDeg: cached.hfovDeg } : {}),
        jpegBase64: cached.jpegBase64,
        byteLength: cached.byteLength,
        faces: cached.faces,
        fromCache: true,
      };
    }
    const frame = await callMobile<MobileCameraFrameResult>(
      "mobile.camera.capture",
      {
        ...(requestedFacing !== undefined ? { facing: requestedFacing } : {}),
        ...(requestedDim !== undefined ? { maxDimension: requestedDim } : {}),
      },
      20_000,
    );
    streamHub?.ingestFrame(frame);
    return { ...frame, fromCache: false };
  });
  registerRpc("mobile.camera.stream.start", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileCameraStreamState>(
      "mobile.camera.stream.start",
      {
        ...(rec.facing !== undefined ? { facing: rec.facing } : {}),
        ...(rec.maxDimension !== undefined ? { maxDimension: rec.maxDimension } : {}),
        ...(rec.maxFps !== undefined ? { maxFps: rec.maxFps } : {}),
      },
      20_000,
    );
  });
  registerRpc("mobile.camera.stream.stop", () =>
    callMobile<MobileCameraStreamState>("mobile.camera.stream.stop"),
  );
  registerRpc("mobile.body.pulse", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileBodyPulseResult>("mobile.body.pulse", rec, 20_000);
  });
  registerRpc("mobile.body.servo.drive", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileBodyServoDriveResult>("mobile.body.servo.drive", rec, 10_000);
  });
  registerRpc("mobile.body.stop", () =>
    callMobile<MobileBodyStopResult>("mobile.body.stop", {}, 10_000),
  );
  registerRpc("mobile.motion.heading", (input) => {
    const rec = asRecord(input);
    return callMobile<MobileMotionHeadingResult>("mobile.motion.heading", rec, 10_000);
  });
}
