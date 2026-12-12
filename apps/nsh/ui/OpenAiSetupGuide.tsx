import {
  effect,
  keyboardFrame,
  reduceMotion,
  Scroll,
  signal,
  Text,
  View,
  windowSize,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import type { LlmChannelStatus } from "../generated/looi-runtime.js";
import { t, translateMessage } from "../i18n";
import {
  isDecisionConfigured,
  redactSecret,
  resolveOpenAiSetupTargets,
} from "../runtime/openai-setup";
import type { createAppStore } from "../store";
import { ActionButton, effectiveSafeInsets, IconButton, UiIcon } from "./Controls";
import { readClipboardSecret } from "./clipboard-secret";
import { ModelStatusBadge } from "./ModelPrimitives";
import { ModelsOAuthSection } from "./ModelsOAuthSection";
import { OpenAiSetupStep2 } from "./OpenAiSetupStep2";

/**
 * Two-step ChatGPT Pro guided setup modal:
 * Step 1 connects ChatGPT subscription OAuth for text models,
 * Step 2 verifies one OpenAI Platform API key to enable Realtime voice and Decisions.
 */
export function OpenAiSetupGuide(props: {
  open: () => boolean;
  onClose: () => void;
  store: ReturnType<typeof createAppStore>;
}) {
  const wide = () => windowSize().width >= 600;
  const activeStep = signal<1 | 2>(1);
  const apiKey = signal("");
  const enableVoice = signal(true);
  const enableDecision = signal(true);
  const lastApplied = signal<{ voice: boolean; decision: boolean } | null>(null);
  const submitting = signal(false);
  const verifyError = signal("");

  const openAiInstalled = () =>
    props.store.llm().brands.some((item) => item.brandId === "openai");
  const openAiChannel = (): LlmChannelStatus =>
    props.store
      .llm()
      .brands.find((item) => item.brandId === "openai")
      ?.channels[0] ?? {
      providerId: "openai",
      label: "OpenAI",
      baseUrl: "https://api.openai.com/v1",
      protocolLabel: "OpenAI Responses",
      authTypes: ["oauth", "api_key"],
      defaultModelId: "gpt-5.4",
      hasApiKey: false,
      hasOAuth: false,
      oauthExpiresAt: null,
      models: [],
    };

  const openAiOAuthReady = () => openAiChannel().hasOAuth;
  const openAiVoiceReady = () =>
    props.store.voiceProviderId() === "openai" && props.store.voiceConfigured();
  const openAiDecisionReady = () => {
    const settings = props.store.decisionSettings();
    return settings?.active === "openai" && isDecisionConfigured(settings);
  };
  const step2Ready = () => {
    const targets = lastApplied() ?? {
      voice: enableVoice(),
      decision: enableDecision(),
    };
    return (
      (targets.voice || targets.decision) &&
      (!targets.voice || openAiVoiceReady()) &&
      (!targets.decision || openAiDecisionReady())
    );
  };

  const willSwitchExistingProvider = () => {
    const voiceSwitch =
      enableVoice() &&
      props.store.voiceConfigured() &&
      props.store.voiceProviderId() !== "openai";
    const decision = props.store.decisionSettings();
    const decisionSwitch =
      enableDecision() &&
      isDecisionConfigured(decision) &&
      decision?.active !== "openai";
    return voiceSwitch || decisionSwitch;
  };

  let wasOpen = false;
  let wasOAuthReady = false;
  let guideStartedOAuth = false;

  effect(() => {
    const isOpen = props.open();
    const oauthNow = openAiOAuthReady();
    const oauthRunning =
      props.store.oauth().running &&
      props.store.oauth().providerId === "openai";
    if (isOpen && !wasOpen) {
      apiKey.set("");
      verifyError.set("");
      lastApplied.set(null);
      guideStartedOAuth = false;
      const decision = props.store.decisionSettings();
      const defaults = resolveOpenAiSetupTargets({
        voiceConfigured: props.store.voiceConfigured(),
        voiceProviderId: props.store.voiceProviderId(),
        decisionActive: decision?.active ?? "jev",
        decisionConfigured: isDecisionConfigured(decision),
      });
      enableVoice.set(defaults.voice);
      enableDecision.set(defaults.decision);
      activeStep.set(oauthNow ? 2 : 1);
    } else if (isOpen && !wasOAuthReady && oauthNow && activeStep() === 1) {
      guideStartedOAuth = false;
      activeStep.set(2);
    } else if (isOpen && oauthRunning && activeStep() === 1) {
      guideStartedOAuth = true;
    }
    wasOpen = isOpen;
    wasOAuthReady = oauthNow;
  });

  const handleClose = () => {
    if (submitting()) return;
    if (
      guideStartedOAuth &&
      props.store.oauth().running &&
      props.store.oauth().providerId === "openai"
    ) {
      props.store.cancelProviderOAuth();
    }
    guideStartedOAuth = false;
    props.onClose();
  };

  const pasteApiKey = async () => {
    const text = await readClipboardSecret(props.store.notify);
    if (!text) return;
    apiKey.set(text);
    verifyError.set("");
    lastApplied.set(null);
  };

  const applyApiKey = async () => {
    if (submitting() || !props.store.ready()) return;
    const rawKey = apiKey().trim();
    if (!rawKey || (!enableVoice() && !enableDecision())) return;
    submitting.set(true);
    verifyError.set("");
    try {
      const outcome = await props.store.configureOpenAiProApiServices({
        apiKey: rawKey,
        enableVoice: enableVoice(),
        enableDecision: enableDecision(),
      });
      if (!outcome.ok) {
        const { stage, code, reason } = outcome.failure;
        verifyError.set(`[${stage} · ${String(code)}] ${translateMessage(reason)}`);
        return;
      }
      apiKey.set("");
      lastApplied.set({
        voice: outcome.enabledVoice,
        decision: outcome.enabledDecision,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      verifyError.set(`[openai.key.request · ERR_UNEXPECTED] ${redactSecret(msg, rawKey)}`);
    } finally {
      submitting.set(false);
    }
  };

  const completionMessage = () => {
    const applied = lastApplied();
    if (!applied) return "";
    if (applied.voice && applied.decision) return t("openAiGuideReadySummary");
    if (applied.voice) return t("openAiGuideReadyVoiceOnly");
    return t("openAiGuideReadyDecisionOnly");
  };

  const renderStepButton = (step: 1 | 2) => {
    const selected = () => activeStep() === step;
    const ready = () => (step === 1 ? openAiOAuthReady() : step2Ready());
    const title = () =>
      step === 1 ? t("openAiGuideStep1Title") : t("openAiGuideStep2Title");
    const statusText = () =>
      ready() ? t("openAiGuideStatusConnected") : t("openAiGuideStatusPending");
    const subtitle = () =>
      ready()
        ? t("openAiGuideStatusConnected")
        : step === 1
          ? t("openAiGuideStep1Sub")
          : t("openAiGuideStep2Sub");

    return (
      <Button
        testID={`openai-guide-step-${step}`}
        selected={selected()}
        disabled={submitting()}
        accessibilityLabel={`${title()}, ${statusText()}`}
        onPress={() => {
          verifyError.set("");
          activeStep.set(step);
        }}
        class={
          wide()
            ? selected()
              ? "w-full min-h-11 rounded-xl border border-border bg-card px-2.5 py-2 flex-row items-center gap-2.5 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              : "w-full min-h-11 rounded-xl border border-transparent px-2.5 py-2 flex-row items-center gap-2.5 hover:bg-muted transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
            : selected()
              ? "flex-1 min-w-0 min-h-11 rounded-xl border border-border bg-card px-2.5 py-1.5 flex-row items-center gap-2 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
              : "flex-1 min-w-0 min-h-11 rounded-xl border border-transparent bg-muted px-2.5 py-1.5 flex-row items-center gap-2 transition-colors duration-120 motion-reduce:transition-none active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
        }
      >
        <View
          class={
            ready()
              ? "w-5 h-5 rounded-full bg-verified items-center justify-center shrink-0"
              : selected()
                ? "w-5 h-5 rounded-full bg-primary items-center justify-center shrink-0"
                : "w-5 h-5 rounded-full bg-border items-center justify-center shrink-0"
          }
        >
          <If
            when={ready()}
            else={
              <Text
                class={
                  selected()
                    ? "text-primary-foreground text-xs font-bold"
                    : "text-muted-foreground text-xs font-semibold"
                }
              >
                {String(step)}
              </Text>
            }
          >
            <UiIcon name="check" size={12} tone="primaryFg" strokeWidth={2.6} />
          </If>
        </View>
        <View class="flex-1 min-w-0 gap-0.5">
          <Text
            class={
              selected()
                ? "text-foreground text-xs font-semibold"
                : "text-muted-foreground text-xs font-medium"
            }
            style={{ numberOfLines: 1 }}
          >
            {title()}
          </Text>
          <If when={wide()}>
            <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
              {subtitle()}
            </Text>
          </If>
        </View>
      </Button>
    );
  };

  return (
    <Dialog
      open={props.open() && openAiInstalled()}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      closeOnEscape={!submitting()}
      closeOnSwipe={!submitting()}
      closeOnBackdropPress={!submitting()}
      onOpenChange={(event) => {
        if (!event.open) handleClose();
      }}
      class="m-auto rounded-2xl border border-border bg-popover shadow-lg overflow-hidden"
      backdropClass="bg-backdrop"
      style={{
        width: Math.min(
          740,
          Math.max(
            300,
            windowSize().width -
              Math.max(16, effectiveSafeInsets().left + 12) -
              Math.max(16, effectiveSafeInsets().right + 12),
          ),
        ),
        height: Math.max(
          160,
          Math.min(
            356,
            windowSize().height -
              keyboardFrame().height -
              Math.max(12, effectiveSafeInsets().top) -
              Math.max(12, effectiveSafeInsets().bottom) -
              12,
          ),
        ),
        marginBottom: keyboardFrame().height,
      }}
    >
      <View class="flex-1 min-h-0">
        {/* Modal Header */}
        <View class="px-4 py-2 border-b border-border bg-card flex-row items-center justify-between gap-3 shrink-0">
          <View class="flex-1 min-w-0 flex-row items-center gap-2.5">
            <Text class="text-foreground text-sm font-semibold shrink-0" role="header">
              {t("openAiGuideTitle")}
            </Text>
            <If when={wide()}>
              <View class="flex-row items-center gap-1.5 min-w-0">
                <ModelStatusBadge tone={openAiOAuthReady() ? "verified" : "muted"} label={t("textModels")} />
                <ModelStatusBadge tone={openAiVoiceReady() ? "verified" : "muted"} label={t("voiceModels")} />
                <ModelStatusBadge tone={openAiDecisionReady() ? "verified" : "muted"} label={t("decisionModels")} />
              </View>
            </If>
          </View>
          <IconButton
            testID="openai-guide-close"
            icon="close"
            kind="outline"
            label={t("close")}
            disabled={submitting()}
            onPress={handleClose}
          />
        </View>

        {/* Body: Left Stepper + Right Workspace with Pinned Footer */}
        <View class={wide() ? "flex-1 flex-row min-h-0" : "flex-1 min-h-0"}>
          <View
            class={
              wide()
                ? "w-56 shrink-0 bg-background border-r border-border p-2.5 gap-1.5"
                : "shrink-0 bg-background border-b border-border p-2 flex-row gap-1.5"
            }
          >
            {renderStepButton(1)}
            {renderStepButton(2)}
          </View>

          <View class="flex-1 min-w-0 min-h-0 bg-card flex-col">
            <Scroll class="flex-1 min-h-0" contentClass="p-3.5 gap-2.5">
              <If
                when={activeStep() === 1}
                else={
                  <OpenAiSetupStep2
                    apiKey={apiKey}
                    enableVoice={enableVoice}
                    enableDecision={enableDecision}
                    appliedTargets={lastApplied}
                    submitting={submitting}
                    verifyError={verifyError}
                    willSwitchExistingProvider={willSwitchExistingProvider}
                    completionMessage={completionMessage}
                    onChangeApiKey={(value) => {
                      apiKey.set(value);
                      verifyError.set("");
                      lastApplied.set(null);
                    }}
                    onPasteApiKey={() => {
                      void pasteApiKey();
                    }}
                    onToggleVoice={(checked) => {
                      enableVoice.set(checked);
                      verifyError.set("");
                    }}
                    onToggleDecision={(checked) => {
                      enableDecision.set(checked);
                      verifyError.set("");
                    }}
                    onReplaceKey={() => {
                      lastApplied.set(null);
                      verifyError.set("");
                    }}
                    onSubmit={() => {
                      void applyApiKey();
                    }}
                    onNotify={props.store.notify}
                  />
                }
              >
                <View class="gap-2.5">
                  <Text class="text-muted-foreground text-xs">{t("openAiGuideStep1Desc")}</Text>
                  <ModelsOAuthSection
                    store={props.store}
                    brandId={() => "openai"}
                    channel={openAiChannel}
                    testIdPrefix="guide-"
                  />
                </View>
              </If>
            </Scroll>

            {/* Pinned Step Footer */}
            <View class="px-3.5 py-2 border-t border-border bg-card flex-row items-center justify-between gap-2 shrink-0">
              <If
                when={activeStep() === 1}
                else={
                  <If
                    when={Boolean(lastApplied())}
                    else={
                      <>
                        <ActionButton
                          testID="openai-guide-prev-step"
                          label={t("openAiGuidePrevStep")}
                          compact={true}
                          disabled={submitting()}
                          onPress={() => {
                            verifyError.set("");
                            activeStep.set(1);
                          }}
                        />
                        <ActionButton
                          testID="openai-guide-apply-btn"
                          label={submitting() ? t("openAiGuideVerifying") : t("openAiGuideVerifyAndEnable")}
                          kind="primary"
                          compact={true}
                          disabled={
                            !props.store.ready() ||
                            submitting() ||
                            !apiKey().trim() ||
                            (!enableVoice() && !enableDecision())
                          }
                          onPress={() => {
                            void applyApiKey();
                          }}
                        />
                      </>
                    }
                  >
                    <If when={Boolean(lastApplied()?.voice || openAiVoiceReady())} else={<View />}>
                      <ActionButton
                        testID="openai-guide-preview-voice"
                        label={t("openAiGuidePreviewVoice")}
                        compact={true}
                        onPress={() => {
                          handleClose();
                          props.store.openSpace("voice");
                        }}
                      />
                    </If>
                    <ActionButton
                      testID="openai-guide-done"
                      label={t("openAiGuideDone")}
                      kind="primary"
                      compact={true}
                      onPress={handleClose}
                    />
                  </If>
                }
              >
                <View />
                <If
                  when={openAiOAuthReady()}
                  else={
                    <ActionButton
                      testID="openai-guide-skip-step1"
                      label={t("openAiGuideSkipStep1")}
                      compact={true}
                      onPress={() => {
                        verifyError.set("");
                        activeStep.set(2);
                      }}
                    />
                  }
                >
                  <ActionButton
                    testID="openai-guide-next-step"
                    label={t("openAiGuideNextStep")}
                    kind="primary"
                    compact={true}
                    onPress={() => {
                      verifyError.set("");
                      activeStep.set(2);
                    }}
                  />
                </If>
              </If>
            </View>
          </View>
        </View>
      </View>
    </Dialog>
  );
}
