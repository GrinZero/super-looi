# Dual-VM Isolated Runtime Architecture Plan

## 1. Goals & Architectural Invariants

Super LOOI currently executes the entire mobile backend (`MobileRuntime`, `AgentRuntime`, `PiAgentExecutor`, `VoiceRuntime`, `PluginController`, `ScheduleEngine`, `SqliteRuntimeStore`) inside the same single-threaded QuickJS VM and NSH engine thread as the SolidJS UI tree and layout engine. Under heavy agent concurrency, synchronous `NodeCompat.request()` calls (`sqlite.*`, `fs.*`), per-step persistence, JSON/object cloning, and QuickJS cycle GC directly contend with UI updates, input handling, and `RobotFace` frame timers.

This refactor moves the entire backend runtime (including Voice orchestration) into a **dedicated, process-global singleton QuickJS VM (VM #2)** hosted on its own Rust OS thread, leaving the **NSH UI Engine thread (VM #1)** as an ultra-thin view and projection layer.

### Core Invariants

1. **Strict Two-VM Isolation**:
   - **UI Engine Thread (VM #1)**: SolidJS signals, layout (`nsh_core::Core`), `RuntimeClient` RPC proxy, on-demand plugin UI modules (`ui.mjs`), and native UI-only modals (`OAuthSafariBrowser`, `MiotLoginBrowser`). Zero SQLite, zero `pi-agent-core`, zero backend polling.
   - **Runtime Engine Thread (VM #2)**: Dedicated OS thread (8 MiB stack) running `rquickjs::AsyncRuntime` (`quickjs-jit 0.14.2`) + `tokio` runtime. Owns `MobileRuntime`, `VoiceRuntime`, `VoiceTaskCoordinator`, `VoiceMemoryObserver`, `PluginController` (`runtime.mjs`), `ScheduleEngine`, `ProactiveRuntime`, and **single-writer** `SqliteRuntimeStore`.
2. **Process-Global Singleton Lifecycle**:
   - `LooiRuntimeHost` coordinates process-global runtime instances keyed by canonical `data_dir` (singleton in production; isolated per temp dir in parallel tests).
   - UI Surface teardown, hot reload, or Android Activity recreation detaches the UI event subscriber without interrupting active Layer 3 tasks, scheduled checks, or background continuity; reattaching immediately hydrates the latest snapshot.
3. **Zero-Polling Backpressure-Safe Transport**:
   - **UI → Runtime**: Asynchronous typed RPC `LooiRuntimeHost.call(method, payloadJson)` over `tokio::sync::mpsc`.
   - **Runtime → UI**: Push-based `LooiRuntimeHost.onEvents(callback)` backed by NSH `Callback<String> + CallCx::start + Stop`, with **16–33ms frame-coalesced event batching** for streaming deltas (LLM steps, shell output, audio levels).
   - **Runtime → UI Modal Requests**: Dedicated reverse RPC (`onUiRequest` / `replyUiRequest`) exclusively for UI-bound operations (`openUrl`, `oauthSafari`, `miotLoginBrowser`).
4. **Native Capabilities Direct-Attached to VM #2**:
   - `NodeCompat` (`quickjs_node_compat::Bridge` + `LinuxShell`) and `VoiceAudio` are owned directly on the VM #2 thread.
   - `CredentialVault`, `LooiBle`, `XiaomiCameraHost`, `DeviceCameraHost`, `DeviceMotionHost`, `LanRoomHost`, `ScheduleHost`, `CalendarHost`, and `AppUpdateHost` expose thread-safe Rust services directly to VM #2 (no round-trip through UI VM #1).
   - Native video views (`looi.CameraVideo`, `looi.DeviceCameraPreview`) remain decoupled via process-global `SESSIONS` registry + `sessionId`.
5. **Dual-Entry Signed Plugin Packages (`.nshpkg`) & Native Ed25519**:
   - `package-plugin.ts` emits two clean signed assets inside each `.nshpkg`:
     - `runtime.mjs`: zero `nsh` / DOM imports, loaded directly inside Runtime VM #2 via native `nsh_package::TrustStore` verification.
     - `ui.mjs`: NSH TSX UI module, loaded on demand inside UI VM #1 via `signed-plugin-modules.patch` (`looi-plugin-ui-<id>-<hash>.js`).
   - Ed25519 verification is offloaded to native Rust (`ed25519-dalek`) via `NodeCompat` / VM #2 native bindings.
6. **SQLite WAL + Write-Behind Batching**:
   - Single-writer SQLite configured with `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 5000;`.
   - High-frequency task `step` and `observation` writes coalesce in a 100ms write-behind buffer, flushing immediately on lifecycle state transitions and shutdown.

## 2. Module & File Layout

### Rust Layer (`apps/nsh/src/` & `packages/quickjs-node-compat/rust/`)
- `packages/quickjs-node-compat/rust/src/sqlite_bridge.rs`: Enable WAL + NORMAL + busy_timeout on open.
- `packages/quickjs-node-compat/rust/src/ed25519_bridge.rs`: Native RFC 8032 Ed25519 signature verification exposed via `Bridge` (`ed25519.verify`).
- `apps/nsh/src/runtime_host/`:
  - `mod.rs`: `#[class] pub struct LooiRuntimeHost`, process-global registry keyed by canonical `data_dir`, NSH `Callback<String> + CallCx::start + Stop` event push, RPC dispatch, UI reverse-RPC bridge, watchdog & restart support.
  - `worker.rs`: Dedicated 8 MiB OS thread hosting `rquickjs::AsyncRuntime` + single-thread `tokio` runtime, loading bundled/bytecode `looi-runtime-worker.js`, event coalescer.
  - `net.rs`: Production streaming `fetch` (`reqwest` + `rustls`, full SSE streaming, `AbortSignal`, arbitrary headers/methods) and `WebSocket` (`tokio-tungstenite` + `rustls`, text/binary frames, custom headers).
  - `plugin_loader.rs`: Native `nsh_package::TrustStore` verification extracting `runtime.mjs` for VM #2 dynamic plugin loading.
  - `native_bindings.rs`: Direct JS bindings inside VM #2 to Rust native services (`CredentialVault`, `VoiceAudio`, `LooiBle`, `XiaomiCameraHost`, `DeviceCameraHost`, `DeviceMotionHost`, `LanRoomHost`, `ScheduleHost`, `CalendarHost`, `AppUpdateHost`, `NodeCompat` + `LinuxShell`).
- Shared Rust Service Refactoring in `apps/nsh/src/`:
  - Expose `pub(crate)` non-`System` constructors and direct async/sync Rust methods on the 9 `Send + Sync` host modules plus VM #2 thread-local construction for `VoiceAudio` and `NodeCompat`.

### TypeScript Runtime & Worker Layer (`apps/nsh/runtime/`)
- `apps/nsh/runtime/rpc/protocol.ts`: Shared strongly typed RPC commands, snapshot payload shapes, coalesced delta events, and UI reverse-RPC contracts.
- `apps/nsh/runtime/worker/server.ts`: Runs inside VM #2. Composes `MobileRuntime` + `VoiceRuntime` + `VoiceTaskCoordinator` + `VoiceMemoryObserver`, handles all RPC commands, runs event coalescing (16–33ms window), and pushes compact deltas + plugin UI lifecycle signals (`plugin_ui_load` / `plugin_ui_unload`).
- `apps/nsh/runtime/worker/native-adapters.ts`: Adapts VM #2 global native bindings to the existing `Vault`, `VoiceAudio`, `LooiBle`, `ScheduleHost`, `CalendarHost`, `DeviceCameraHost`, `DeviceMotionHost`, `LanRoomHost`, `XiaomiCameraHost`, `AppUpdateHost`, `connect` WebSocket, and `fetch` interfaces.
- `apps/nsh/runtime/worker/entry.ts`: Bundled to `apps/nsh/generated/looi-runtime-worker.js` (and `.dev.js`) for VM #2.
- `apps/nsh/runtime/client/runtime-client.ts`: Thin RPC client running inside UI VM #1 over `LooiRuntimeHost`, exposing typed `call(...)`, snapshot hydration, coalesced event dispatch, and UI modal reverse-RPC handling.

### UI & Shared Pure Modules (`apps/nsh/ui/` & `apps/nsh/store.ts`)
- `apps/nsh/ui/shared-pure.ts` (or generated `looi-ui-shared.js`): Pure UI helpers stripped of backend dependencies (`packBentoTiles`, `resolveApplianceCardView`, `isWithinQuietHours`, `parseCron`, `previewCronOccurrences`, `allowedWorkItemStates`, `RobotFaceController`, `FACE_EXPRESSION_IDS`, `getFaceExpressionBehavior`, `developmentHost`, `HOST_PLUGIN_API_VERSION`).
- `apps/nsh/ui/plugins/registry.ts`: On-demand `loadPluginUi(id, digest)` using UI VM #1 `__nsh_import("looi-plugin-ui-<id>-<digest>.js")` and `unregisterPluginUiModule(id)`.
- `apps/nsh/store.ts`: Slimmed down to pure SolidJS signal projections hydrated from `RuntimeClient` events and async RPC commands while preserving the external `createAppStore()` surface consumed by UI components.
- `apps/nsh/ui/RobotFace.tsx`: Align animation ticker with VSync / reduced contention.

### Plugin Packaging & Patches
- `apps/nsh/scripts/package-plugin.ts`: Emit separate `runtime.mjs` and `ui.mjs` into `.nshpkg`.
- `apps/nsh/scripts/nsh-patches/signed-plugin-modules.patch`: Load `ui.mjs` for `looi-plugin-ui-<id>-<hash>.js`.
- `apps/nsh/runtime/plugins/distribution.ts` & `controller.ts`: Load `runtime.mjs` in VM #2 via native loader; emit `{ pluginId, digest }` UI mount/unmount events instead of function callbacks.

## 3. Execution Phases & Verification

1. **Phase 1 — Rust Dual-VM Host & Network/Ed25519/WAL Foundation**:
   - Implement `ed25519_bridge`, SQLite WAL, `LooiRuntimeHost` (`runtime_host/{mod,worker,net,plugin_loader}.rs`).
   - Verify with Rust unit tests (`cargo test`): VM #2 startup, async `fetch` SSE, `WebSocket`, `Bridge` FS/SQLite/Shell, RPC round-trip, coalesced event push, and watchdog recovery.
2. **Phase 2 — Native Hardware Services Direct-Attached to VM #2**:
   - Refactor the 10 backend native hosts to expose direct Rust service constructors/methods and bind them in `runtime_host/native_bindings.rs`.
   - Verify `cargo check` and Rust unit tests across host services.
3. **Phase 3 — Dual-Entry Plugin Packaging & Native Ed25519**:
   - Update `package-plugin.ts`, `signed-plugin-modules.patch`, `package-loader.ts`, `distribution.ts`, `controller.ts`, and `ui/plugins/registry.ts`.
   - Verify `pnpm --filter @super-looi/nsh test:plugin-host` and `test:ecosystem`.
4. **Phase 4 — Worker Runtime + Voice Migration & `RuntimeClient` Cutover**:
   - Build `worker/entry.ts`, `worker/server.ts`, `rpc/protocol.ts`, `client/runtime-client.ts`, and `build-runtime.ts` dual-target output.
   - Refactor `store.ts` to delegate all backend operations to `RuntimeClient`, eliminating UI-thread `MobileRuntime`/`VoiceRuntime`/`NodeCompat` coupling.
   - Add Write-Behind batch persistence to `SqliteRuntimeStore` / `AgentTaskStore`.
5. **Phase 5 — Full Verification, Independent Review & Architecture Docs**:
   - Update `docs/arch/architecture.js` and `docs/arch/index.html`.
   - Run `pnpm lint`, `pnpm typecheck`, `pnpm check:arch`, `pnpm check:guards`, Node test suites, Rust integration tests (`apps/nsh/tests/app_ui.rs` etc.), and independent read-only subagent review.
