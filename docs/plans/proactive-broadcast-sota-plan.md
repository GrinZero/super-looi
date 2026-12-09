# Proactive Broadcast SOTA Architecture Plan

## 1. Goal & Scope

Build a unified, embodied, precision-gated **Proactive Announcement & Attention Arbitration** subsystem (`ProactiveAnnouncer`) that connects **all** background event sources in `super-looi` to foreground voice, face expression, Toast, voice `contextLedger`, and background OS notifications.

### Covered Sources (Full Platform)
1. **Scheduled Rules (`ScheduleRuntime`)**: user reminders, interval/cron checks, `precheck`-matched runs, `agent_inferred` follow-ups.
2. **Voice-Delegated Background Tasks (`VoiceTaskCoordinator`)**: long tasks that finish or fail after the voice session has already gone to standby/idle, plus interaction requests.
3. **Background Interaction Requests (`ScheduleInteraction`)**: background/scheduled tasks blocked on user `approval` or `question`.
4. **Work Items (`WorkItemsFacade`)**: state transitions to `done` / `needs_user` (when driven by background/cloud refreshes).
5. **Background Agent Tool (`propose_announcement`)**: lets any background Agent task explicitly propose a foreground spoken announcement with structured urgency and oral summary.
6. **Plugins (`ai.proactive` -> `proposeAnnouncement`)**: `feishu` (inbound voice alert), `github` (webhook trigger), `gitlab` (webhook trigger), `calendar` (upcoming event reminder). Real-time foreground stage plugins (`werewolf-judge`) keep direct `ai.speak()` untouched.

### Explicit Non-Goals (Current Phase)
- Vision-based presence deferral (`vision-person-tracker` desk-absence queueing) is intentionally deferred per product decision.
- Feishu `lark-cli` personal user OAuth profile sync is tracked separately.

---

## 2. Deep-Module Design

### 2.1 Core Package: `@super-looi/runtime/proactive` (`packages/looi-runtime/src/proactive/`)
All files kept well under 500 lines:
- `types.ts`: `ProactiveEvent`, `ProactiveContract`, `ProactiveDecisionAction`, `ProactiveDecisionRecord`, `ProactiveHostState`, `ProactiveDeliveryPort`, `ProactiveJudgePort`, `ProactiveAuditRecord`.
- `hard-gate.ts`: Layer 0 deterministic hard gates (0ms, 0 LLM cost):
  - Silent / TTL expiry filtering
  - Background lifecycle routing (OS notification + `contextLedger`, never foreground speech)
  - Quiet hours suppression (except explicit `critical` override)
  - Exclusive foreground plugin stage protection (`PluginStageManager.activePluginId()` — e.g. Werewolf mid-game downgrades non-critical to `visual_only`)
  - Dedupe cooldown (`dedupeKey`) & global/per-source rate limit
  - Explicit user contract fast-track (`user_explicit` / `user_delegated` bypass semantic worthiness filtering)
- `salience-judge.ts`: Layer 1 hybrid semantic salience judge for `rule_watch`, `external_push`, `agent_inferred`:
  - **Tier 1 (Fast Decision)**: `DecisionModels.decide()` (`choice` for action: `speak_now` | `speak_coalesced` | `visual_only` | `silent_record`, plus `noul` for `followUpExpected`) when configured.
  - **Tier 2 (Oral Synthesis / Full Judge)**: `completeSidecarSmallLlm()` with personal memory excerpt (`memory.md`), recent 10-minute announcement history (cross-source dedupe), and optional source custom prompt (e.g. Feishu user alert prompt) -> returns strict JSON `{ action, spokenText, followUpExpected, expression, reason }`.
  - **Tier 3 (Offline Deterministic Fallback)**: Never swallows `high`/`critical` silently; converts cleanly to plain spoken text.
- `coalescer.ts`: Burst coalescing window (default 2.5s for bursty `external_push` / `speak_coalesced` events; immediate for `critical` / `user_explicit` / `approval_needed`) that groups concurrent events by `threadKey` or global burst bucket and synthesizes a single concise announcement.
- `announcer.ts`: Cohesive `ProactiveAnnouncer` facade owning the 3-stage pipeline (`HardGate` -> `Coalescer` -> `SalienceJudge` -> `DeliveryPort`), bounded in-memory + SQLite audit log, Langfuse spans, and transparent failure `stage` / `code` / `reason` preservation.
- `index.ts`: Subpath export (`@super-looi/runtime/proactive`).

### 2.2 VoiceRuntime Standby Broadcast & Direct Realtime Follow-Up (`apps/nsh/runtime/voice/runtime.ts`)
Add `announceProactive(options)` on `VoiceRuntime` supporting three execution modes seamlessly:
1. **Active Conversation Session (`listening` / `speaking`)**:
   - Inject into active session via `session.enqueueNotice(...)` (`when_idle`, or `interrupt` for `critical`). Zero extra connection, naturally enters conversation history.
2. **Standby / Idle + `followUpExpected: true` (Direct Realtime / Cascaded Follow-Up Window)**:
   - Immediately open the configured conversation session (`start({ initialMuted: false })` — full Realtime or Cascaded duplex with AEC so the user can barge-in or reply naturally right after the announcement without wake word!).
   - Deliver the announcement verbatim (`enqueueNotice`), then arm a short post-announcement follow-up idle window (`followUpWindowMs`, default `8_000` ms) — if the user speaks, `onUserSpeechStarted` / `onConversationActivity` promotes it into a normal conversation; if silent for 8s, cleanly closes back to KWS standby!
3. **Standby / Idle + `followUpExpected: false` (One-Way Fast-Path)**:
   - **Direct Standby TTS** when a standalone TTS backend is ready for the active voice provider (`cascaded` -> `TtsBackend`; `moss` -> `synthesizeMossTtsStream` `/v1/audio/speech`; `openai` -> OpenAI `/audio/speech` via `TtsBackend` with same API key & voice ID):
     - Pause KWS cleanly -> play subtle ready/soft earcon -> stream 24kHz PCM directly to `VoiceAudioPort` (with screen-tap/abort cancellation & audio level updates) -> record `[Recent Proactive Announcement]` in `contextLedger` -> immediately return to KWS standby!
   - **Fallback (`muted_broadcast`)** when the active provider has no standalone TTS endpoint (e.g. Doubao realtime-only):
     - Use `speak({ capturePolicy: "muted_broadcast", verbatim: true, closeToStandbyOnComplete: true, respectQuietHours: true })`.

### 2.3 Schedule & Agent Integration
- Extend `schedule_report` tool input (`ScheduleReportInput` & `ScheduleRunRecord`) with optional `spokenSummary?: string` and `followUpExpected?: boolean` (backward-compatible).
- Add `propose_announcement` Agent tool (`apps/nsh/runtime/tools/proactive-tools.ts`), available to background/scheduled tasks (excluded from `check_only` side-effect restrictions or explicitly allowlisted when non-mutating? Keep `check_only` using `schedule_report` and allow `propose_announcement` in `authorized_action` & general background tasks).
- Wire `ScheduleRuntime`, `VoiceTaskCoordinator`, `ScheduleInteraction`, and `WorkItems` into `MobileRuntime.proactive` (`ProactiveAnnouncer`) in `apps/nsh/runtime/application.ts` and `apps/nsh/store.ts`.

### 2.4 Plugin Unification (`ai.proactive`)
- Add `proposeAnnouncement(event)` to `PluginAiCapability` and `DualLoopAiBus` (guarded by existing `ai.proactive` permission — no manifest permission breaking change!).
- Route `feishu` (`voice-alert.ts`), `github` (`webhook-handler.ts`), `gitlab` (`webhook-handler.ts`), and `calendar` (`reminder.ts`) through `ctx.ai.proposeAnnouncement(...)` (with backward-compatible fallback to `ctx.ai.speak(...)` only if a test harness doesn't provide `proposeAnnouncement`), fixing the `github`/`gitlab`/`calendar` open-mic duplex leak bug in standby!

### 2.5 Audit Storage & Architecture Docs
- Persist bounded audit records in SQLite (`proactive_announcements` table in `packages/looi-runtime/src/storage/sqlite.ts`, keeping latest 200 entries).
- Update `apps/nsh/scripts/build-runtime.ts` type declarations.
- Update `docs/arch/index.html` and `docs/arch/architecture.js`.

---

## 3. Verification Plan
1. Unit tests in `packages/looi-runtime/test/proactive-announcer.test.ts`:
   - Layer 0 hard gates (silent, TTL, background OS routing, quiet hours + critical override, stage exclusivity, dedupe cooldown, rate limiting, explicit contract fast-track).
   - Layer 1 salience judge (DecisionModels path, SmallLLM JSON path, memory preference + recent history injection, offline fallback, transparent error retention).
   - Layer 2 burst coalescing (grouping & merging multiple rapid events).
2. Voice standby broadcast tests in `apps/nsh/tests/proactive-broadcast.node.ts`:
   - Active session injection vs standby Direct TTS vs standby `followUpExpected: true` Realtime/Cascaded 8s follow-up window (silent timeout back to standby AND user reply promotion to full conversation).
   - Schedule `run_settled` and `VoiceTaskCoordinator` completion driving standby broadcast.
3. Existing plugin & schedule test suites (`schedule-runtime.node.ts`, `feishu-plugin.node.ts`, `github-plugin.node.ts`, `gitlab-plugin.node.ts`, `calendar-plugin.node.ts`, `plugin-host-v2.node.ts`).
4. Repo gates: `pnpm lint`, `pnpm typecheck`, `pnpm check:arch`, `pnpm check:guards`.
5. Independent read-only review subagent (`research`) auditing interfaces, edge cases, error transparency, and file size limits.
