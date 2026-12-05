import { Clipboard, effect, signal, Text, View } from "nsh";
import { t } from "../../../i18n";
import { ActionButton } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type { GitHubPluginCommand, GitHubPluginState } from "../contracts";

export function WebhookEndpointCard(props: {
  ctx: PluginViewContext<GitHubPluginState, GitHubPluginCommand>;
}) {
  const showSecret = signal(false);
  const copiedWhich = signal<"url" | "secret" | null>(null);

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const webhookSecret = () => state()?.webhook?.secret ?? "";

  effect(() => {
    if (!copiedWhich()) return;
    const timer = setTimeout(() => copiedWhich.set(null), 1800);
    return () => clearTimeout(timer);
  });

  const copyText = (which: "url" | "secret", raw: string | undefined) => {
    const value = raw?.trim();
    if (!value) return;
    void Clipboard.writeText(value)
      .then((outcome) => {
        if (outcome === "failed") {
          copiedWhich.set(null);
          props.ctx.notify(`[stage=github.clipboard.${which} code=ERR_CLIPBOARD_WRITE] Clipboard write failed`);
          return;
        }
        copiedWhich.set(which);
      })
      .catch((err) => {
        copiedWhich.set(null);
        const detail = err instanceof Error ? err.message : String(err);
        props.ctx.notify(`[stage=github.clipboard.${which} code=ERR_CLIPBOARD_WRITE] ${detail}`);
      });
  };

  return (
    <View class="gap-2">
      <Text class="text-foreground text-sm font-bold" role="header">
        {t("githubWebhookSection")}
      </Text>

      <View class="rounded-xl bg-muted p-3 gap-2">
        <Text class="text-muted-foreground text-xs">{t("githubWebhookUrlLabel")}</Text>
        <Text testID="github-webhook-url" class="text-foreground text-xs font-mono">
          {state()?.activeWebhookUrl || "-"}
        </Text>
        <Text class="text-muted-foreground text-xs pt-1">{t("githubWebhookSecretLabel")}</Text>
        <Text testID="github-webhook-secret" class="text-foreground text-xs font-mono">
          {!webhookSecret() ? "-" : showSecret() ? webhookSecret() : "••••••••••••••••••••••••••••••••"}
        </Text>
        <View class="flex-row flex-wrap items-center gap-2 pt-1">
          <ActionButton
            testID="github-copy-url"
            compact
            label={copiedWhich() === "url" ? t("githubCopied") : t("githubCopyUrl")}
            disabled={!state()?.activeWebhookUrl}
            onPress={() => copyText("url", state()?.activeWebhookUrl)}
          />
          <ActionButton
            testID="github-copy-secret"
            compact
            label={copiedWhich() === "secret" ? t("githubCopied") : t("githubCopySecret")}
            disabled={!webhookSecret()}
            onPress={() => copyText("secret", webhookSecret())}
          />
          <ActionButton
            testID="github-toggle-secret"
            compact
            label={showSecret() ? t("githubHideSecret") : t("githubShowSecret")}
            disabled={!webhookSecret()}
            onPress={() => showSecret.set(!showSecret())}
          />
          <ActionButton
            testID="github-refresh-address"
            compact
            label={t("githubRefreshAddress")}
            disabled={busy() || !enabled()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "refresh_webhook_address" });
            }}
          />
          <ActionButton
            testID="github-regenerate-secret"
            compact
            label={t("githubRegenerateSecret")}
            disabled={busy() || !enabled()}
            onPress={() => {
              void props.ctx.sendCommand({ type: "regenerate_webhook_secret" });
            }}
          />
        </View>
      </View>

      <View class="rounded-xl bg-muted p-3 gap-1">
        <Text class="text-foreground text-xs font-bold">{t("githubWebhookGuideTitle")}</Text>
        <Text class="text-muted-foreground text-xs">{t("githubWebhookStep1")}</Text>
        <Text class="text-muted-foreground text-xs">{t("githubWebhookStep2")}</Text>
        <Text class="text-muted-foreground text-xs">{t("githubWebhookStep3")}</Text>
      </View>
    </View>
  );
}
