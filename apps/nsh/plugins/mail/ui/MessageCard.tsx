import { Text, View } from "nsh";
import { formatDate, t } from "../../../i18n";
import { ActionButton } from "../../../ui/Controls";
import type { MailAddress, MailLocator, MailMessageDetail } from "../contracts";

export function formatAddresses(list: readonly MailAddress[] | undefined): string {
  if (!list || list.length === 0) return "";
  return list
    .map((addr) => (addr.name ? `${addr.name} <${addr.email}>` : addr.email))
    .join(", ");
}

export function formatLocatorText(locator: MailLocator): string {
  return [
    locator.webUrl ?? "",
    `mailbox=${locator.mailbox}`,
    `messageId=${locator.messageId}`,
    `threadId=${locator.threadId}`,
    locator.rfcMessageId ? `rfcMessageId=${locator.rfcMessageId}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

export function MessageCard(props: {
  message: MailMessageDetail;
  copiedKey: string | null;
  onOpenUrl: (url: string) => void;
  onCopyLocator: (locator: MailLocator, key: string) => void;
}) {
  const msg = () => props.message;
  const locatorKey = () => `msg:${msg().id}`;

  return (
    <View class="rounded-xl border border-border bg-muted p-3 gap-2">
      <View class="gap-1">
        <Text class="text-foreground text-xs font-semibold">
          {`${t("mailFromPrefix")}${formatAddresses(msg().from)}`}
        </Text>
        <If when={msg().to.length > 0}>
          <Text class="text-muted-foreground text-xs">
            {`${t("mailToPrefix")}${formatAddresses(msg().to)}`}
          </Text>
        </If>
        <Text class="text-muted-foreground text-xs">
          {`${t("mailDatePrefix")}${formatDate(msg().date)}`}
        </Text>
        <If when={Boolean(msg().rfcMessageId)}>
          <Text class="text-muted-foreground text-xs font-mono" selectable>
            {msg().rfcMessageId}
          </Text>
        </If>
      </View>

      <View class="rounded-lg border border-border bg-card p-2.5">
        <Text class="text-foreground text-xs" selectable>
          {msg().textBody || msg().snippet || ""}
        </Text>
      </View>

      <If when={msg().attachments.length > 0}>
        <View class="flex-row flex-wrap gap-1.5">
          <Text class="text-muted-foreground text-xs">{`${t("mailAttachmentsLabel")}:`}</Text>
          <Each of={msg().attachments} key={(att) => att.partId}>
            {(att) => (
              <View class="rounded-full border border-border bg-card px-2 py-0.5">
                <Text class="text-foreground text-xs">
                  {att().filename || att().mimeType}
                </Text>
              </View>
            )}
          </Each>
        </View>
      </If>

      <View class="flex-row flex-wrap gap-2">
        <If when={Boolean(msg().locator.webUrl)}>
          <ActionButton
            compact
            kind="primary"
            label={t("mailOpenOriginal")}
            onPress={() => props.onOpenUrl(msg().locator.webUrl!)}
            testID={`mail-open-original-${msg().id}`}
          />
        </If>
        <ActionButton
          compact
          label={props.copiedKey === locatorKey() ? t("mailLocatorCopied") : t("mailCopyLocator")}
          onPress={() => props.onCopyLocator(msg().locator, locatorKey())}
          testID={`mail-copy-locator-${msg().id}`}
        />
      </View>
    </View>
  );
}
