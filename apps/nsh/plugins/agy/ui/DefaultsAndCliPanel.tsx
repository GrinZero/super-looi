import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../../i18n";
import { ActionButton, DeckDisclosure, LoadingIndicator, SelectField, TextField } from "../../../ui/Controls";
import { formatCliDownloadProgress } from "../../../ui/plugins/cli-progress";
import { PluginVectorIcon } from "../../../ui/plugins/PluginVectorIcon";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { AgyEffortLevel, AgyPluginCommand, AgyPluginState } from "../contracts";

const EFFORT_ITEMS: Array<{ value: AgyEffortLevel; title: string }> = [
  { value: "low", title: "low" },
  { value: "medium", title: "medium" },
  { value: "high", title: "high" },
  { value: "xhigh", title: "xhigh" },
  { value: "max", title: "max" },
];

export function DefaultsAndCliPanel(props: {
  ctx: PluginViewContext<AgyPluginState, AgyPluginCommand>;
  defaultModel: () => string;
  setDefaultModel: (value: string) => void;
  defaultEffort: () => AgyEffortLevel;
  setDefaultEffort: (value: AgyEffortLevel) => void;
  defaultProject: () => string;
  setDefaultProject: (value: string) => void;
  geminiBaseUrl: () => string;
}) {
  const details = signal(false);
  const modelsLoading = signal(false);
  const updateAction = signal<"install_cli" | "check_cli_update" | "install_cli_update" | undefined>(undefined);

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const auth = () => props.ctx.auth();
  const authorizing = () => auth()?.state === "authorizing";
  const isCliInstalling = () =>
    state()?.cliStatus === "installing" ||
    updateAction() === "install_cli" ||
    updateAction() === "install_cli_update";
  const isCliError = () => state()?.cliStatus === "error";

  const updateCli = async () => {
    const type = state()?.cliInstallRequired
      ? "install_cli"
      : state()?.cliUpdateAvailable
        ? "install_cli_update"
        : "check_cli_update";
    updateAction.set(type);
    try {
      await props.ctx.sendCommand({ type });
    } finally {
      updateAction.set(undefined);
    }
  };

  const updateLabel = () => {
    if (isCliInstalling()) return t("pluginCliInstalling");
    if (updateAction() === "check_cli_update") return t("pluginCliChecking");
    if (isCliError() && state()?.cliInstallRequired) return t("agyCliRetryInstall");
    if (state()?.cliInstallRequired) return t("agyCliFirstInstall");
    if (state()?.cliUpdateAvailable && state()?.latestCliVersion) {
      return `${t("pluginCliInstall")} ${state()!.latestCliVersion}`;
    }
    return t("pluginCliCheck");
  };

  const handleLoadModels = async () => {
    modelsLoading.set(true);
    try {
      await props.ctx.sendCommand({ type: "load_models" });
    } finally {
      modelsLoading.set(false);
    }
  };

  const executionSummary = () => {
    const exec = props.ctx.lastExecution();
    if (exec) {
      if (exec.stage === "agy.account" && exec.state === "exited") {
        return t("pluginRecentAccountUpdated");
      }
      return `${t("pluginRecentStagePrefix")}${exec.stage} (${exec.state})`;
    }
    if (auth()?.state === "signed_in") {
      return t("pluginRecentAccountUpdated");
    }
    return t("pluginRecentNoRecord");
  };

  const modelItems = () => {
    const list = state()?.availableModels ?? [];
    return [
      { value: "", title: t("agyChooseModelOption") },
      ...list.map((modelId) => ({ value: modelId, title: modelId })),
    ];
  };

  return (
    <View class="gap-3">
      {/* Section 1: CLI Runtime & Version (progressively disclosed unless setup/error) */}
      <DeckDisclosure
        title={`Antigravity CLI ${state()?.cliVersion ?? ""}`.trim()}
        summary={
          !state()?.cliVersion
            ? t("agyCliMissing")
            : state()?.cliUpdateAvailable
              ? t("pluginCliInstall")
              : undefined
        }
        autoOpenWhen={Boolean(state()) && (!state()?.cliVersion || isCliInstalling() || isCliError())}
      >
        <View class="flex-row flex-wrap items-center justify-between gap-2">
          <View class="flex-1 min-w-0 gap-0.5">
            <Text testID="agy-cli-version" class="text-foreground text-xs font-mono font-semibold">
              Antigravity CLI {state()?.cliVersion ?? ""}
            </Text>
            <Text class="text-muted-foreground text-xs">
              {!state()?.cliVersion
                ? t("agyCliMissing")
                : state()?.authMode === "google_oauth" && auth()?.state === "signed_in"
                  ? t("agyCliRemoteReady")
                  : t("agyCliLocalOnly")}
            </Text>
          </View>
          <ActionButton
            testID="agy-cli-update"
            compact
            label={updateLabel()}
            disabled={busy() || authorizing() || !enabled() || isCliInstalling()}
            onPress={() => {
              void updateCli();
            }}
          />
        </View>

        <If when={isCliInstalling()}>
          <LoadingIndicator
            inline
            label={formatCliDownloadProgress(
              state()?.cliProgress,
              props.ctx.locale(),
              t("pluginCliInstalling"),
            )}
          />
        </If>
      </DeckDisclosure>

      {/* Section 2: Defaults */}
      <View class="gap-2.5">
        <Text class="text-muted-foreground text-xs font-semibold" role="header">
          {t("agyDefaultsSection")}
        </Text>

        <If when={Boolean(state()?.availableModels?.length)}>
          <SelectField
            testID="agy-model-select"
            compact
            label={t("agyModelSelectLabel")}
            items={modelItems()}
            value={
              (state()?.availableModels ?? []).includes(props.defaultModel())
                ? props.defaultModel()
                : ""
            }
            disabled={busy() || !enabled()}
            onChange={(val) => {
              if (val) props.setDefaultModel(val);
            }}
          />
        </If>

        <TextField
          testID="agy-default-model"
          compact
          mono
          label={t("agyModelCustomLabel")}
          value={props.defaultModel()}
          placeholder={t("agyModelCustomPlaceholder")}
          onChange={(val) => props.setDefaultModel(val)}
        />

        <SelectField
          testID="agy-default-effort"
          compact
          label={t("agyEffortLabel")}
          items={EFFORT_ITEMS}
          value={props.defaultEffort()}
          disabled={busy() || !enabled()}
          onChange={(val) => props.setDefaultEffort(val)}
        />

        <TextField
          testID="agy-default-project"
          compact
          mono
          label={t("agyProjectLabel")}
          value={props.defaultProject()}
          placeholder={t("agyProjectPlaceholder")}
          onChange={(val) => props.setDefaultProject(val)}
        />

        <View class="flex-row flex-wrap items-center justify-between gap-2 pt-0.5">
          <ActionButton
            testID="agy-refresh-models"
            compact
            label={modelsLoading() ? t("pluginCliChecking") : t("agyRefreshModels")}
            disabled={busy() || modelsLoading() || !enabled()}
            onPress={() => {
              void handleLoadModels();
            }}
          />
          <ActionButton
            testID="agy-save-defaults"
            compact
            kind="primary"
            label={t("pluginSave")}
            disabled={busy() || !enabled()}
            onPress={() => {
              void props.ctx
                .sendCommand({
                  type: "save_defaults",
                  defaultModel: props.defaultModel(),
                  defaultEffort: props.defaultEffort(),
                  defaultProject: props.defaultProject(),
                  geminiBaseUrl: props.geminiBaseUrl(),
                })
                .then((res) => {
                  if (res && !props.ctx.uiError()) {
                    props.ctx.notify(t("agySettingsSaved"));
                  }
                });
            }}
          />
        </View>
      </View>

      <View class="h-px bg-border" />

      {/* Section 3: Recent Execution & Diagnostics */}
      <View class="gap-2">
        <Button
          testID="agy-execution-details"
          selected={details()}
          onPress={() => details.set(!details())}
          class="min-h-11 rounded-xl px-2 -mx-2 py-1 flex-row items-center justify-between gap-2 transition-colors duration-150 motion-reduce:duration-0 hover:bg-muted active:bg-muted focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
        >
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-foreground text-sm font-bold">{t("pluginExecutionDetails")}</Text>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {executionSummary()}
            </Text>
          </View>
          <PluginVectorIcon
            name={details() ? "chevron_down" : "chevron_right"}
            tone="muted"
            size={16}
          />
        </Button>

        <If when={details()}>
          <View class="rounded-xl bg-muted border border-border p-2.5">
            <If
              when={Boolean(props.ctx.lastExecution())}
              else={<Text class="text-muted-foreground text-xs">{t("pluginRecentNoRecord")}</Text>}
            >
              <Text testID="agy-execution-output" class="text-muted-foreground text-xs font-mono">
                {JSON.stringify(props.ctx.lastExecution(), null, 2)}
              </Text>
            </If>
          </View>
        </If>
      </View>
    </View>
  );
}
