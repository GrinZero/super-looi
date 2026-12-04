import { defineCheck } from "orca/testing";
import { encodePairingCode, generateKeyB64, generatePairToken } from "./generated/protocol.js";
import type { BridgePanelSnapshot } from "./panel-contract.js";
import { renderQrPngDataUrl } from "./qr.js";

const now = Date.now();
const sampleCode = encodePairingCode({
  v: 1,
  host: "192.168.1.42",
  port: 39417,
  pairToken: generatePairToken(),
  initialKeyB64: generateKeyB64(),
  macId: "mac-demo",
  deviceName: "MacBook Pro",
  expiresAt: now + 300_000,
});

const samplePairedDevice = {
  mobileDeviceId: "ios-iphone-16",
  mobileDeviceName: "Looi iPhone 16",
  platform: "ios",
  pairedAt: now - 3_600_000,
  lastSeenAt: now - 5_000,
};

const connectedSnapshot: BridgePanelSnapshot = {
  status: "connected",
  listeningPort: 39417,
  bindHost: "0.0.0.0",
  advertisedHost: "192.168.1.42",
  allowRemoteControl: true,
  rttMs: 14,
  pairedDevice: samplePairedDevice,
  auditLogs: [
    {
      id: "aud-1",
      method: "mac.workspace.list",
      risk: "L1",
      ok: true,
      summary: "workspaces=3",
      timestamp: now - 45_000,
    },
    {
      id: "aud-2",
      method: "mac.cli.agent.send",
      risk: "L2",
      ok: true,
      summary: "mac.cli.agent.send ok",
      timestamp: now - 12_000,
    },
  ],
};

const connectedMobileRequests = {
  "bridge.state": () => connectedSnapshot,
  "mobile.overview.get": () => ({
    deviceName: "Looi iPhone 16",
    approvalMode: "ask" as const,
    activeConversationId: "session_mobile_01",
    lanes: {
      foregroundBusy: true,
      foregroundTaskId: "task_fg_91",
      activePluginTasks: 1,
    },
    tasksTotal: 14,
    memoryScopeNote: "当前仅作用于非语音前台任务",
    updatedAt: now,
  }),
  "mobile.tasks.list": () => ({
    total: 2,
    offset: 0,
    limit: 10,
    items: [
      {
        id: "task_fg_91",
        kind: "agent" as const,
        state: "running" as const,
        prompt: "检查 Orca 工作区构建日志并同步 PR 进度",
        updatedAt: now - 8_000,
        lane: "foreground" as const,
      },
      {
        id: "task_bg_40",
        kind: "agent" as const,
        state: "succeeded" as const,
        prompt: "生成今日自动化日报摘要",
        updatedAt: now - 120_000,
        lane: "plugin" as const,
      },
    ],
  }),
  "mobile.tasks.get": () => ({
    id: "task_fg_91",
    kind: "agent" as const,
    state: "running" as const,
    prompt: "检查 Orca 工作区构建日志并同步 PR 进度",
    updatedAt: now - 8_000,
    lane: "foreground" as const,
    sessionId: "session_mobile_01",
    stepsCount: 3,
    observationsCount: 5,
    recentSteps: [{ summary: "正在读取工作区测试状态", toolName: "orca_cli_status", status: "running" as const }],
  }),
  "mobile.memory.list": () => ({
    dir: ".",
    scopeNote: "当前仅作用于非语音前台任务",
    entries: [
      { path: "memory.md", name: "memory.md", kind: "file" as const, sizeBytes: 420 },
      { path: "preferences", name: "preferences", kind: "dir" as const },
    ],
  }),
  "mobile.memory.read": () => ({
    path: "memory.md",
    content: "# 个人记忆索引\n\n- [开发环境](preferences/dev.md) — iOS 仅真机横屏测试",
    truncated: false,
    sizeBytes: 76,
    updatedAtMs: now - 600_000,
    scopeNote: "当前仅作用于非语音前台任务",
  }),
  "mobile.workspace.list": () => ({
    dir: ".",
    truncated: false,
    protectionNotice: "/workspace/schedules/ 为系统托管自动化声明目录",
    entries: [
      {
        path: "schedules",
        name: "schedules",
        kind: "dir" as const,
        protectedSystemDir: true,
        protectionLabel: "系统托管自动化声明目录",
      },
      { path: "notes.md", name: "notes.md", kind: "file" as const, sizeBytes: 128 },
    ],
  }),
  "mobile.workspace.read": () => ({
    path: "schedules/morning-brief/rule.json",
    content: "{\n  \"id\": \"morning-brief\",\n  \"enabled\": true\n}\n",
    sizeBytes: 48,
    truncated: false,
    protectedSystemDir: true,
    protectionLabel: "系统托管自动化声明目录",
  }),
};

export default defineCheck({
  disconnected: {
    settings: { port: 0 },
  },
  pairing: {
    settings: { port: 0 },
    requests: {
      "bridge.state": () => ({
        status: "waiting",
        listeningPort: 39417,
        bindHost: "0.0.0.0",
        advertisedHost: "192.168.1.42",
        allowRemoteControl: true,
        rttMs: null,
        pairing: {
          code: sampleCode,
          qrDataUrl: renderQrPngDataUrl(sampleCode, 3, 2),
          host: "192.168.1.42",
          port: 39417,
          macId: "mac-demo",
          deviceName: "MacBook Pro",
          expiresAt: now + 300_000,
        },
        auditLogs: [],
      }),
    },
  },
  connected_overview: {
    settings: { port: 0 },
    requests: connectedMobileRequests,
  },
  connected_tasks: {
    settings: { port: 0 },
    persisted: { plugin: { superLooiTab: "tasks" } },
    requests: connectedMobileRequests,
  },
  connected_memory: {
    settings: { port: 0 },
    persisted: { plugin: { superLooiTab: "memory" } },
    requests: connectedMobileRequests,
  },
  connected_workspace: {
    settings: { port: 0 },
    persisted: { plugin: { superLooiTab: "workspace" } },
    requests: connectedMobileRequests,
  },
  error: {
    settings: { port: 0 },
    requests: {
      "bridge.state": () => ({
        status: "error",
        listeningPort: 0,
        bindHost: "0.0.0.0",
        advertisedHost: "192.168.1.42",
        allowRemoteControl: true,
        rttMs: null,
        lastError: {
          stage: "bridge.ws.listen",
          code: "EADDRINUSE",
          reason: "Port 39417 is already in use",
        },
        auditLogs: [],
      }),
    },
  },
});
