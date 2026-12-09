import type { MobileScheduleRunRecord } from "../generated/protocol.js";
import { el, formatRelativeTime } from "./dom.ts";
import { formatDurationMs, formatRunReason, formatRunStatus } from "./schedule-helpers.ts";
import type { WorkbenchController } from "./sync.ts";
import { makeBtn } from "./ui-helpers.ts";

export function renderRunCard(
  run: MobileScheduleRunRecord,
  ctrl: WorkbenchController,
  showRuleTitle: boolean,
): HTMLElement {
  const st = formatRunStatus(run.status);
  const startMs = Date.parse(run.startedAt);
  const errBox = run.error
    ? el(
        "div",
        {
          class: "wb-panel-box",
          style: "margin-top:4px;padding:6px 9px;border-color:color-mix(in srgb,var(--wb-red) 40%,transparent);background:var(--wb-red-bg);color:var(--wb-red-fg);font-size:11.5px;",
        },
        el(
          "strong",
          { class: "wb-mono" },
          `${run.error.stage}${run.error.code !== undefined ? ` (${String(run.error.code)})` : ""}`,
        ),
        el("div", { style: "margin-top:2px;white-space:pre-wrap;word-break:break-word;" }, run.error.reason),
      )
    : null;

  const toolFails =
    run.toolFailures && run.toolFailures.length > 0
      ? el(
          "div",
          { class: "wb-stack", style: "gap:4px;margin-top:4px;" },
          ...run.toolFailures.map((tf) =>
            el(
              "div",
              { class: "wb-muted wb-mono", style: "font-size:11px;word-break:break-word;" },
              `[tool:${tf.toolName} stage=${tf.stage}${tf.code !== undefined ? ` code=${String(tf.code)}` : ""}] ${tf.reason}`,
            ),
          ),
        )
      : null;

  const precheckLine = run.precheck
    ? el(
        "div",
        { class: "wb-muted wb-mono", style: "font-size:11px;" },
        `预检 ${run.precheck.entry} (${run.precheck.runtime}) → ${run.precheck.outcome} · ${run.precheck.durationMs}ms${run.precheck.summary ? ` · ${run.precheck.summary}` : ""}`,
      )
    : null;

  const footerActions = el(
    "div",
    { class: "wb-row-between wb-muted", style: "font-size:11px;margin-top:2px;" },
    el(
      "span",
      { class: "wb-num" },
      `${formatRunReason(run.triggerReason)} · 耗时 ${formatDurationMs(run.startedAt, run.finishedAt)} · ${Number.isFinite(startMs) ? new Date(startMs).toLocaleString() : run.startedAt}`,
    ),
    el(
      "div",
      { class: "wb-row", style: "gap:4px;" },
      showRuleTitle
        ? makeBtn({
            label: "查看规则",
            size: "sm",
            variant: "ghost",
            onClick: () => {
              ctrl.schedules.setViewMode("rules");
              void ctrl.schedules.selectRule(run.ruleId, true);
            },
          })
        : null,
      run.taskId
        ? makeBtn({
            label: "任务轨迹",
            icon: "arrow-right",
            size: "sm",
            variant: "ghost",
            onClick: () => ctrl.openTaskFromOverview(run.taskId!),
          })
        : null,
    ),
  );

  return el(
    "div",
    { class: "wb-tl-item" },
    el("span", { class: "wb-tl-dot" }),
    el(
      "div",
      { class: "wb-tl-card" },
      el(
        "div",
        { class: "wb-row-between", style: "gap:6px;" },
        el(
          "div",
          { class: "wb-row", style: "gap:6px;min-width:0;" },
          el("span", { class: `wb-pill wb-pill-${st.tone}`, style: "height:18px;font-size:10.5px;" }, st.label),
          showRuleTitle ? el("strong", { class: "wb-truncate", style: "font-size:12px;" }, run.ruleTitle) : null,
          run.importance === "notify"
            ? el("span", { class: "wb-pill wb-pill-accent", style: "height:18px;font-size:10px;" }, "通知")
            : null,
        ),
        el(
          "span",
          { class: "wb-muted wb-num", style: "font-size:11px;flex-shrink:0;" },
          Number.isFinite(startMs) ? formatRelativeTime(startMs) : "—",
        ),
      ),
      run.summary
        ? el("div", { style: "font-size:12px;word-break:break-word;white-space:pre-wrap;" }, run.summary)
        : null,
      precheckLine,
      errBox,
      toolFails,
      footerActions,
    ),
  );
}
