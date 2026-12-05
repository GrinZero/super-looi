import { Text, View } from "nsh";
import { t } from "../i18n";
import { OPENAI_API_KEYS_URL, OPENAI_BILLING_URL } from "../runtime/openai-setup";
import { ActionButton, CheckboxChip, ExternalLink, TextField } from "./Controls";
import { ModelStatusBadge } from "./ModelPrimitives";

/** Step 2 workspace inside OpenAiSetupGuide: claim monthly credits, paste key, and select targets. */
export function OpenAiSetupStep2(props: {
  apiKey: () => string;
  enableVoice: () => boolean;
  enableDecision: () => boolean;
  appliedTargets: () => { voice: boolean; decision: boolean } | null;
  submitting: () => boolean;
  verifyError: () => string;
  willSwitchExistingProvider: () => boolean;
  completionMessage: () => string;
  onChangeApiKey: (value: string) => void;
  onPasteApiKey: () => void;
  onToggleVoice: (checked: boolean) => void;
  onToggleDecision: (checked: boolean) => void;
  onReplaceKey: () => void;
  onSubmit: () => void;
  onNotify: (message: string) => void;
}) {
  return (
    <View class="gap-2.5">
      <Text class="text-muted-foreground text-xs">{t("openAiGuideStep2Desc")}</Text>

      <View class="flex-row flex-wrap items-center gap-1">
        <ExternalLink
          testID="openai-guide-billing-link"
          label={t("openAiGuideClaimCreditsLink")}
          href={OPENAI_BILLING_URL}
          onError={props.onNotify}
        />
        <ExternalLink
          testID="openai-guide-apikeys-link"
          label={t("openAiGuideCreateKeyLink")}
          href={OPENAI_API_KEYS_URL}
          onError={props.onNotify}
        />
      </View>

      <If
        when={Boolean(props.completionMessage())}
        else={
          <View class="gap-2.5">
            <View class="flex-row items-end gap-2">
              <View class="flex-1 min-w-0">
                <TextField
                  compact={true}
                  mono={true}
                  masked={true}
                  label="OpenAI API Key"
                  testID="openai-guide-api-key"
                  value={props.apiKey()}
                  onChange={props.onChangeApiKey}
                  placeholder="sk-..."
                  onSubmit={props.onSubmit}
                />
              </View>
              <ActionButton
                testID="openai-guide-paste-key"
                label={t("voicePasteKey")}
                compact={true}
                disabled={props.submitting()}
                onPress={props.onPasteApiKey}
              />
            </View>

            <View class="flex-row flex-wrap gap-2">
              <CheckboxChip
                testID="openai-guide-toggle-voice"
                label={t("openAiGuideTargetVoice")}
                checked={props.enableVoice()}
                disabled={props.submitting()}
                onChange={props.onToggleVoice}
              />
              <CheckboxChip
                testID="openai-guide-toggle-decision"
                label={t("openAiGuideTargetDecision")}
                checked={props.enableDecision()}
                disabled={props.submitting()}
                onChange={props.onToggleDecision}
              />
            </View>

            <If when={props.willSwitchExistingProvider()}>
              <Text class="text-muted-foreground text-xs">{t("openAiGuideSwitchNotice")}</Text>
            </If>

            <If when={Boolean(props.verifyError())}>
              <View testID="openai-guide-error" class="rounded-xl border border-destructive bg-muted px-3 py-2">
                <Text role="alert" class="text-destructive text-xs">
                  {props.verifyError()}
                </Text>
              </View>
            </If>
          </View>
        }
      >
        <View class="rounded-xl border border-border bg-muted p-3.5 gap-3">
          <View class="flex-row items-center gap-2">
            <View class="w-2 h-2 rounded-full bg-verified shrink-0" />
            <Text class="text-verified text-xs font-semibold flex-1 min-w-0">
              {props.completionMessage()}
            </Text>
          </View>
          <View class="flex-row flex-wrap gap-2">
            <If when={Boolean(props.appliedTargets()?.voice)}>
              <ModelStatusBadge tone="verified" label={t("openAiGuideTargetVoice")} />
            </If>
            <If when={Boolean(props.appliedTargets()?.decision)}>
              <ModelStatusBadge tone="verified" label={t("openAiGuideTargetDecision")} />
            </If>
          </View>
          <View class="flex-row justify-end">
            <ActionButton
              testID="openai-guide-replace-key"
              label={t("voiceReplaceKey")}
              compact={true}
              onPress={props.onReplaceKey}
            />
          </View>
        </View>
      </If>
    </View>
  );
}

/** Compact inline entry banner rendered inside ModelsSpaceView for unconfigured OpenAI channels. */
export function OpenAiSetupBanner(props: { onStart: () => void }) {
  return (
    <View class="rounded-xl border border-border bg-muted px-3 py-2 flex-row items-center justify-between gap-2.5">
      <Text class="flex-1 min-w-0 text-muted-foreground text-xs">{t("openAiGuideBannerBody")}</Text>
      <ActionButton testID="models-openai-guide-btn" label={t("openAiGuideStart")} compact={true} onPress={props.onStart} />
    </View>
  );
}
