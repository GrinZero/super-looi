# Three-Layer Agent Lifecycle & Background Continuity

## Background

Previously, backgrounding the app (`lifecycle() === "background"`) executed `if (busy()) void stop()` in `apps/nsh/store.ts`, which stopped both the realtime voice I/O layer and cancelled all active foreground text tasks and voice-delegated `voice_task_*` agent tasks with a generic `"Task cancelled"` failure. Voice-delegated tasks were also placed into the `"foreground"` execution lane alongside interactive text turns.

## Three-Layer Lifecycle Contract

| Layer | Responsibility | Core Modules | On App Background (`lifecycle !== "active"`) |
| :--- | :--- | :--- | :--- |
| **Layer 1: Voice & Embodiment I/O** | Realtime mic/audio, ASR/TTS, wake standby, camera/IMU, body servos | `VoiceRuntime`, `BodyRuntime`, camera/motion/LAN brokers | Immediately stop/suspend hardware & audio sessions (`voice.stop()`, `stopBodyNow()`, `setForegroundActive(false)`). |
| **Layer 2: Voice Assistant Coordinator** | Intent delegation, queue/status tracking, steering, completion receipts, proactive announcements | `VoiceTaskCoordinator`, `manage_agent_task`, `ProactiveRuntime` | Preserve all running/queued task tracking and receipts; deliver completions/approvals via OS notifications when backgrounded and spoken announcements on return. |
| **Layer 3: Task Agent Execution** | Multi-step Pi execution (text turns, voice-delegated tasks, scheduled checks, plugin background tasks) | `PiAgentExecutor`, `PiTaskRunner`, `AgentRuntime` | Never auto-cancelled on app background. Continue running under Android `ScheduleKeepAliveService` / iOS `beginIosBackgroundGrace` until settled, then release keep-alive. Only cancelled by explicit user action, voice assistant `cancel` tool, remote management, executor rebuild, or runtime shutdown. |

## Interface Changes

1. **Execution Lanes (`packages/looi-runtime`, `apps/nsh/runtime/agent`)**:
   - Extend `AgentExecutionLane` to `"foreground" | "voice" | "plugin" | "schedule"`.
   - Route voice-delegated tasks (`mode === "voice"`) to `lane: "voice"` with dedicated lane limits (`foreground: 1`, `voice: 3`, `plugin: 1`, `schedule: 1`).
   - Treat both `"foreground"` and `"voice"` as user-initiated turns in `PostTurnObserver`.
2. **Transparent Cancellation Reason**:
   - Thread optional `reason?: string` through `PiTaskRunner.cancel`, `PiAgentExecutor.cancel`, `AgentRuntime.cancelForeground` / `cancelTask`, `MobileRuntime.cancelForeground`, `VoiceTaskCoordinator.cancel` / `cancelAll`, and `MobileManagementFacade.cancelTask`.
   - Preserve exact cancellation origin (`Cancelled by user in Tasks`, `Cancelled from interaction prompt`, `Cancelled by voice assistant tool`, `Cancelled via remote management (...)`, `Cancelled because model executor is rebuilding`, `Cancelled because runtime closed`).
3. **Background Keep-Alive & Notification Continuity**:
   - Add `hasExternalRunningTask?: () => boolean` and `syncKeepAlive()` to `ScheduleEngine` / `ScheduleRuntime`.
   - Wire `MobileRuntime` so active Layer 3 tasks (`foreground`, `voice`, `plugin`) participate in Android foreground keep-alive and iOS background grace while backgrounded, and release immediately upon settlement.
   - Remove auto-cancel of Layer 2/3 tasks on `lifecycle() === "background"` in `apps/nsh/store.ts`; submit background text task completions/approvals to `ProactiveRuntime` for OS notifications.

## Verification Plan

- Unit/integration tests covering:
  - `PiAgentExecutor` / `AgentRuntime`: `"voice"` lane admission & limits, explicit cancellation reason propagation across cancel/rebuild/close.
  - `ScheduleEngine` / `ScheduleRuntime`: external running task triggers Android keep-alive and iOS background grace when backgrounded, and releases via `syncKeepAlive()` once idle.
  - `VoiceTaskCoordinator`: cancellation reason propagation.
  - `task-live-model`: `"voice"` lane badge label.
- Static checks: `pnpm lint`, `pnpm typecheck`, `pnpm check:arch`, `pnpm check:guards`.
- Independent read-only subagent review.
