import type { OrcaFrameApi } from "orca/frame";
import {
  buildCreateInputFromDraft,
  buildUpdatePatchFromDraft,
  createEditScheduleFormDraft,
  createEmptyScheduleFormDraft,
  type ScheduleFormDraft,
  type ScheduleRuleFilterId,
  type ScheduleRunFilterId,
  type ScheduleViewMode,
} from "./schedule-helpers.ts";
import { formatErr, type WorkbenchState } from "./sync-types.ts";

export interface ScheduleActionsHost {
  readonly api: OrcaFrameApi;
  getState(): WorkbenchState;
  patch(partial: Partial<WorkbenchState>): void;
  runWithLoading<T>(loadingKey: "schedulesLoading", fn: () => Promise<T>): Promise<T | undefined>;
}

export class ScheduleSyncActions {
  constructor(private readonly host: ScheduleActionsHost) {}

  setViewMode(scheduleViewMode: ScheduleViewMode): void {
    this.host.patch({ scheduleViewMode, scheduleDeleteConfirmId: null });
  }

  setRuleFilter(scheduleRuleFilter: ScheduleRuleFilterId): void {
    this.host.patch({ scheduleRuleFilter });
  }

  setRunFilter(scheduleRunFilter: ScheduleRunFilterId): void {
    this.host.patch({ scheduleRunFilter });
  }

  setSearchQuery(scheduleSearchQuery: string): void {
    this.host.patch({ scheduleSearchQuery });
  }

  setDeleteConfirmId(scheduleDeleteConfirmId: string | null): void {
    this.host.patch({ scheduleDeleteConfirmId });
  }

  openCreateModal(): void {
    this.host.patch({ scheduleFormDraft: createEmptyScheduleFormDraft(), scheduleFormError: null });
  }

  openEditModal(ruleId: string): void {
    const rule = this.host.getState().schedulesSnapshot?.rules.find((r) => r.id === ruleId);
    if (!rule) return;
    const precheckCode =
      this.host.getState().selectedScheduleRuleId === ruleId
        ? (this.host.getState().selectedRulePrecheckCode ?? "")
        : "";
    this.host.patch({
      scheduleFormDraft: createEditScheduleFormDraft(rule, precheckCode),
      scheduleFormError: null,
    });
  }

  updateFormDraft(patch: Partial<ScheduleFormDraft>): void {
    const prev = this.host.getState().scheduleFormDraft;
    if (!prev) return;
    this.host.patch({ scheduleFormDraft: { ...prev, ...patch }, scheduleFormError: null });
  }

  closeFormModal(): void {
    this.host.patch({ scheduleFormDraft: null, scheduleFormError: null });
  }

  async loadSnapshot(): Promise<void> {
    await this.host.runWithLoading("schedulesLoading", async () => {
      const snap = await this.host.api.plugin.request("mobile.schedules.snapshot");
      const state = this.host.getState();
      const stillExists =
        state.selectedScheduleRuleId && snap.rules.some((r) => r.id === state.selectedScheduleRuleId);
      const nextSelectedId = stillExists
        ? state.selectedScheduleRuleId
        : state.surface === "workbench"
          ? (snap.rules[0]?.id ?? null)
          : null;
      this.host.patch({
        schedulesSnapshot: snap,
        selectedScheduleRuleId: nextSelectedId,
        error: null,
      });
      if (nextSelectedId) {
        await this.loadRuleDetails(nextSelectedId);
      } else {
        this.host.patch({ selectedRuleRuns: null, selectedRulePrecheckCode: null });
      }
    });
  }

  async selectRule(ruleId: string, openSidebarDetail = true): Promise<void> {
    const state = this.host.getState();
    this.host.patch({
      selectedScheduleRuleId: ruleId,
      scheduleDeleteConfirmId: null,
      selectedRuleRuns: null,
      selectedRulePrecheckCode: null,
      ...(state.surface === "sidebar" && openSidebarDetail ? { sidebarDetailOpen: true } : {}),
    });
    await this.host.runWithLoading("schedulesLoading", async () => {
      await this.loadRuleDetails(ruleId);
    });
  }

  private async loadRuleDetails(ruleId: string): Promise<void> {
    const runsRes = await this.host.api.plugin.request("mobile.schedules.runs.list", {
      ruleId,
      limit: 40,
    });
    const rule = this.host.getState().schedulesSnapshot?.rules.find((r) => r.id === ruleId);
    let precheckCode: string | null = null;
    if (rule?.precheck?.entry) {
      const rel = `schedules/${rule.id}/${rule.precheck.entry.replace(/^\.\//, "")}`;
      const doc = await this.host.api.plugin.request("mobile.workspace.read", { path: rel }).catch(() => null);
      if (doc) precheckCode = doc.content;
    }
    if (this.host.getState().selectedScheduleRuleId === ruleId) {
      this.host.patch({
        selectedRuleRuns: runsRes.runs,
        selectedRulePrecheckCode: precheckCode,
        error: null,
      });
    }
  }

  async setRuleEnabled(ruleId: string, enabled: boolean): Promise<void> {
    await this.host.runWithLoading("schedulesLoading", async () => {
      await this.host.api.plugin.request("mobile.schedules.setEnabled", { ruleId, enabled });
      await this.loadSnapshot();
    });
  }

  async runRuleNow(ruleId: string): Promise<void> {
    await this.host.runWithLoading("schedulesLoading", async () => {
      await this.host.api.plugin.request("mobile.schedules.runNow", { ruleId });
      await this.loadSnapshot();
    });
  }

  async deleteRule(ruleId: string): Promise<void> {
    await this.host.runWithLoading("schedulesLoading", async () => {
      await this.host.api.plugin.request("mobile.schedules.delete", { ruleId });
      this.host.patch({ scheduleDeleteConfirmId: null, sidebarDetailOpen: false });
      await this.loadSnapshot();
    });
  }

  async syncFromDisk(): Promise<void> {
    await this.host.runWithLoading("schedulesLoading", async () => {
      await this.host.api.plugin.request("mobile.schedules.sync");
      await this.loadSnapshot();
    });
  }

  async submitForm(): Promise<void> {
    const draft = this.host.getState().scheduleFormDraft;
    if (!draft) return;
    this.host.patch({ scheduleFormSubmitting: true, scheduleFormError: null });
    try {
      if (draft.mode === "create") {
        const input = buildCreateInputFromDraft(draft);
        const res = await this.host.api.plugin.request("mobile.schedules.create", input);
        this.host.patch({
          scheduleFormDraft: null,
          scheduleFormError: null,
          selectedScheduleRuleId: res.rule.id,
          scheduleViewMode: "rules",
        });
      } else {
        const ruleId = draft.editingRuleId ?? draft.id;
        const patch = buildUpdatePatchFromDraft(draft);
        await this.host.api.plugin.request("mobile.schedules.update", { ruleId, patch });
        this.host.patch({ scheduleFormDraft: null, scheduleFormError: null });
      }
      await this.loadSnapshot();
    } catch (error) {
      this.host.patch({ scheduleFormError: formatErr(error) });
    } finally {
      this.host.patch({ scheduleFormSubmitting: false });
    }
  }
}
