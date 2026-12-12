import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import type {
  AgentModelTier,
  ModelRoutingSource,
  TaskModelCallRecord,
  TaskModelUsageSummary,
  TierUsageSubtotal,
} from "../generated/looi-runtime.js";
import { formatNumber, t } from "../i18n";
import { UiIcon } from "./primitives/Icon";

const TIER_ORDER: readonly AgentModelTier[] = ["main", "subagent", "small"];

function tierBadgeLabel(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTag");
    case "subagent":
      return t("tierSubagentTag");
    case "small":
      return t("tierSmallTag");
  }
}

function tierRowTitle(tier: AgentModelTier): string {
  switch (tier) {
    case "main":
      return t("tierMainTitle");
    case "subagent":
      return t("tierSubagentTitle");
    case "small":
      return t("tierSmallTitle");
  }
}

export function routingSourceLabel(source: ModelRoutingSource | string | undefined): string {
  switch (source) {
    case "provider-recommended":
      return t("routingSourceRecommended");
    case "manual-override":
      return t("routingSourceManualOverride");
    case "explicit-fallback":
      return t("routingSourceExplicitFallback");
    case "explicit-escalation":
      return t("routingSourceEscalateToMain");
    case "auto-fallback":
      return t("routingSourceAutoFallback");
    default:
      return t("routingSourceAuto");
  }
}

function formatTierTokenText(row: TierUsageSubtotal): string {
  if (row.reportedCalls === 0) return t("taskUsageNotReported");
  const base = t("taskUsageTokensTotal", {
    total: formatNumber(row.totalTokens),
    input: formatNumber(row.inputTokens),
    output: formatNumber(row.outputTokens),
  });
  if (row.reportedCalls < row.calls) {
    return `${base} · ${t("taskUsagePartialReported", {
      reported: row.reportedCalls,
      total: row.calls,
    })}`;
  }
  return base;
}

/**
 * Displays per-tier (Main / Subagent / Small) LLM call counts, provider/model breakdown,
 * and reported token usage on Task details without fabricating zero counts.
 */
export function TaskModelUsageCard(props: { usage?: TaskModelUsageSummary }) {
  const callsExpanded = signal(false);
  const usage = () => props.usage;
  const activeTiers = (): TierUsageSubtotal[] => {
    const u = usage();
    if (!u || !u.totalCalls) return [];
    return TIER_ORDER.map((tier) => u.byTier[tier]).filter((row) => Boolean(row && row.calls > 0));
  };

  const recentCalls = (): TaskModelCallRecord[] => (usage()?.calls ?? []).slice(0, 8);

  return (
    <If when={Boolean(usage()?.totalCalls && activeTiers().length > 0)}>
      <View
        testID="task-model-usage-card"
        class="gap-1.5 border-t border-border pt-2.5 min-w-0"
      >
        <View class="flex-row items-center justify-between gap-2">
          <Text class="text-foreground text-xs font-semibold" role="header">
            {t("taskUsageCardTitle")}
          </Text>
          <Text
            class="text-muted-foreground text-xs font-medium"
            style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
          >
            {t("taskUsageTotalCalls", { count: usage()?.totalCalls ?? 0 })}
          </Text>
        </View>

        <View class="gap-1.5">
          <Each of={activeTiers()} key={(row) => row.tier}>
            {(row) => (
              <View
                testID={`task-usage-tier-${row().tier}`}
                class="rounded-xl border border-border bg-muted px-2.5 py-1.5 gap-0.5"
              >
                <View class="flex-row items-center justify-between gap-2">
                  <View class="flex-row items-center gap-1.5 min-w-0 flex-1">
                    <View class="px-1.5 py-0.5 rounded-md bg-card border border-border shrink-0">
                      <Text class="text-foreground text-xs font-semibold">
                        {tierBadgeLabel(row().tier)}
                      </Text>
                    </View>
                    <Text class="text-foreground text-xs font-semibold shrink-0">
                      {tierRowTitle(row().tier)}
                    </Text>
                    <Text
                      class="text-muted-foreground text-xs font-mono flex-1 min-w-0"
                      style={{ numberOfLines: 1 }}
                    >
                      {[row().primaryProviderId, row().primaryModelId].filter(Boolean).join(" / ")}
                    </Text>
                  </View>
                  <Text
                    class="text-muted-foreground text-xs shrink-0"
                    style={{ fontVariant: ["tabular-nums"] }}
                  >
                    {t("taskUsageTotalCalls", { count: row().calls })}
                  </Text>
                </View>

                <Text
                  class={row().reportedCalls === 0 ? "text-muted-foreground text-xs" : "text-foreground text-xs"}
                  style={{ fontVariant: ["tabular-nums"], numberOfLines: 1 }}
                >
                  {formatTierTokenText(row())}
                </Text>
              </View>
            )}
          </Each>
        </View>

        <If when={recentCalls().length > 1}>
          <Button
            testID="task-usage-calls-toggle"
            hitSlop={{ top: 4, bottom: 4 }}
            accessibilityLabel={
              callsExpanded()
                ? t("taskCallsHideDetail")
                : t("taskCallsShowDetail", { count: recentCalls().length })
            }
            onPress={() => callsExpanded.update((open) => !open)}
            class="min-h-9 self-start px-2 rounded-lg flex-row items-center gap-1 hover:bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
          >
            <UiIcon
              name={callsExpanded() ? "chevronUp" : "chevronDown"}
              size={13}
              tone="muted"
              strokeWidth={1.8}
            />
            <Text class="text-muted-foreground text-xs font-medium">
              {callsExpanded()
                ? t("taskCallsHideDetail")
                : t("taskCallsShowDetail", { count: recentCalls().length })}
            </Text>
          </Button>
          <If when={callsExpanded()}>
            <View class="gap-1 pt-0.5">
              <Each of={recentCalls()} key={(call) => call.id}>
                {(call) => (
                  <View class="flex-row items-center justify-between gap-2 px-1">
                    <Text
                      class="text-muted-foreground text-xs font-mono flex-1 min-w-0"
                      style={{ numberOfLines: 1 }}
                    >
                      {`[${tierBadgeLabel(call().tier)}] ${call().providerId}/${call().modelId}${call().label ? ` · ${call().label}` : ""}`}
                    </Text>
                    <Text
                      class="text-muted-foreground text-xs shrink-0"
                      style={{ fontVariant: ["tabular-nums"] }}
                    >
                      {`${routingSourceLabel(call().routingSource)} · ${call().usageReported && call().usage?.totalTokens !== undefined ? formatNumber(call().usage!.totalTokens!) : t("taskUsageNotReported")}`}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </If>
      </View>
    </If>
  );
}
