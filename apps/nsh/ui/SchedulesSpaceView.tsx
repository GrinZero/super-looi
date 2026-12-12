import { effect, signal, View } from "nsh";
import type { QuietHoursWindow, ScheduleRule } from "../generated/looi-ui-shared.js";
import type { createAppStore } from "../store";
import { RetainedPage } from "./RetainedPage";
import { ScheduleQuietDialog, ScheduleRuleDialog } from "./schedules/ScheduleDialogs";
import { ScheduleQuietPane } from "./schedules/ScheduleQuietPane";
import { ScheduleRulesPane } from "./schedules/ScheduleRulesPane";

export { SchedulesContextBar } from "./schedules/SchedulesContextBar";

/** Schedules & Quiet Hours workspace orchestrator (decomposed into cohesive modules under `./schedules/`). */
export function SchedulesSpaceView(props: {
  store: ReturnType<typeof createAppStore>;
  createRuleNonce: () => number;
  addQuietNonce: () => number;
}) {
  const ruleDialogOpen = signal(false);
  const editingRule = signal<ScheduleRule | null>(null);
  const quietDialogOpen = signal(false);
  const editingQuiet = signal<QuietHoursWindow | null>(null);

  const openCreateRule = () => {
    editingRule.set(null);
    ruleDialogOpen.set(true);
  };
  const openEditRule = (rule: ScheduleRule) => {
    editingRule.set(rule);
    ruleDialogOpen.set(true);
  };
  const openCreateQuiet = () => {
    editingQuiet.set(null);
    quietDialogOpen.set(true);
  };
  const openEditQuiet = (win: QuietHoursWindow) => {
    editingQuiet.set(win);
    quietDialogOpen.set(true);
  };

  let lastCreateRuleNonce = 0;
  effect(() => {
    const next = props.createRuleNonce();
    if (next > lastCreateRuleNonce) {
      lastCreateRuleNonce = next;
      openCreateRule();
    }
  });

  let lastAddQuietNonce = 0;
  effect(() => {
    const next = props.addQuietNonce();
    if (next > lastAddQuietNonce) {
      lastAddQuietNonce = next;
      openCreateQuiet();
    }
  });

  return (
    <View class="flex-1 min-h-0">
      <RetainedPage active={props.store.scheduleSubView() === "rules"}>
        <ScheduleRulesPane
          store={props.store}
          onCreateRule={openCreateRule}
          onEditRule={openEditRule}
        />
      </RetainedPage>
      <RetainedPage active={props.store.scheduleSubView() === "quiet"}>
        <ScheduleQuietPane
          store={props.store}
          onAddQuietWindow={openCreateQuiet}
          onEditQuietWindow={openEditQuiet}
        />
      </RetainedPage>

      <ScheduleRuleDialog
        store={props.store}
        open={() => ruleDialogOpen()}
        editingRule={() => editingRule()}
        onClose={() => ruleDialogOpen.set(false)}
      />

      <ScheduleQuietDialog
        store={props.store}
        open={() => quietDialogOpen()}
        editingWindow={() => editingQuiet()}
        onClose={() => quietDialogOpen.set(false)}
      />
    </View>
  );
}
