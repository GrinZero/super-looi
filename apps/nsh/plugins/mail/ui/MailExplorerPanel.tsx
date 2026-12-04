import { Clipboard, effect, openUrl, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { formatDate, t } from "../../../i18n";
import {
  ActionButton,
  LoadingIndicator,
  SelectField,
  SwitchRow,
  TextField,
} from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  MailLocator,
  MailPluginCommand,
  MailPluginState,
} from "../contracts";
import { formatAddresses, formatLocatorText, MessageCard } from "./MessageCard";

type DateRangePreset = "all" | "24h" | "7d" | "30d" | "custom";

function computePresetAfterIso(preset: DateRangePreset): string | undefined {
  const now = Date.now();
  if (preset === "24h") return new Date(now - 24 * 3600_000).toISOString();
  if (preset === "7d") return new Date(now - 7 * 24 * 3600_000).toISOString();
  if (preset === "30d") return new Date(now - 30 * 24 * 3600_000).toISOString();
  return undefined;
}

export function MailExplorerPanel(props: {
  ctx: PluginViewContext<MailPluginState, MailPluginCommand>;
}) {
  const viewMode = signal<"messages" | "threads">("threads");
  const selectedAccountId = signal("");
  const fromFilter = signal("");
  const rangePreset = signal<DateRangePreset>("7d");
  const customAfter = signal("");
  const customBefore = signal("");
  const unreadOnly = signal(false);
  const queryText = signal("");
  const copiedKey = signal<string | null>(null);

  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();
  const state = () => props.ctx.state();
  const accounts = () => state()?.accounts ?? [];
  const explorer = () => state()?.explorer;

  effect(() => {
    const st = state();
    if (!st) return;
    if (!selectedAccountId() && st.defaultAccountId) {
      selectedAccountId.set(st.defaultAccountId);
    } else if (
      selectedAccountId() &&
      st.accounts.length > 0 &&
      !st.accounts.some((a) => a.id === selectedAccountId())
    ) {
      selectedAccountId.set(st.defaultAccountId ?? st.accounts[0]!.id);
    }
  });

  effect(() => {
    if (!copiedKey()) return;
    const timer = setTimeout(() => copiedKey.set(null), 1800);
    return () => clearTimeout(timer);
  });

  const handleOpenOriginal = (url: string) => {
    void openUrl(url).catch((err) => {
      props.ctx.notify(err instanceof Error ? err.message : String(err));
    });
  };

  const handleCopyLocator = (locator: MailLocator, key: string) => {
    void Clipboard.writeText(formatLocatorText(locator))
      .then(() => copiedKey.set(key))
      .catch((err) => props.ctx.notify(err instanceof Error ? err.message : String(err)));
  };

  const handleSearch = (overrideMode?: "messages" | "threads") => {
    const mode = overrideMode ?? viewMode();
    const after =
      rangePreset() === "custom"
        ? customAfter().trim() || undefined
        : computePresetAfterIso(rangePreset());
    const before = rangePreset() === "custom" ? customBefore().trim() || undefined : undefined;

    void props.ctx.sendCommand({
      type: "search_mail",
      viewMode: mode,
      query: {
        ...(selectedAccountId() ? { accountId: selectedAccountId() } : {}),
        ...(fromFilter().trim() ? { from: fromFilter().trim() } : {}),
        ...(after ? { after } : {}),
        ...(before ? { before } : {}),
        unreadOnly: unreadOnly(),
        ...(queryText().trim() ? { query: queryText().trim() } : {}),
        limit: 20,
      },
    });
  };

  const hasDetail = () => Boolean(explorer()?.selectedThread || explorer()?.selectedMessage);

  return (
    <View class="rounded-2xl border border-border bg-card p-3.5 gap-3">
      <Text role="header" class="text-foreground text-sm font-semibold">
        {t("mailExplorerSection")}
      </Text>

      <If when={accounts().length > 0}>
        <SelectField
          compact
          label={t("mailFilterAccountLabel")}
          value={selectedAccountId() || accounts()[0]!.id}
          onChange={(v) => selectedAccountId.set(v)}
          items={accounts().map((a) => ({ title: `${a.email} (${a.label})`, value: a.id }))}
          testID="mail-explorer-account"
        />
      </If>

      <View class="flex-row gap-2">
        <View class="flex-1">
          <ActionButton
            compact
            kind={viewMode() === "threads" ? "primary" : "quiet"}
            selected={viewMode() === "threads"}
            label={t("mailViewThreads")}
            onPress={() => {
              viewMode.set("threads");
              if (accounts().length > 0) handleSearch("threads");
            }}
            testID="mail-view-threads"
          />
        </View>
        <View class="flex-1">
          <ActionButton
            compact
            kind={viewMode() === "messages" ? "primary" : "quiet"}
            selected={viewMode() === "messages"}
            label={t("mailViewMessages")}
            onPress={() => {
              viewMode.set("messages");
              if (accounts().length > 0) handleSearch("messages");
            }}
            testID="mail-view-messages"
          />
        </View>
      </View>

      <View class="gap-2">
        <TextField
          compact
          label={t("mailFilterFromLabel")}
          value={fromFilter()}
          onChange={(v) => fromFilter.set(v)}
          placeholder={t("mailFilterFromPlaceholder")}
          onSubmit={() => handleSearch()}
          testID="mail-filter-from"
        />

        <SelectField
          compact
          label={t("mailFilterRangeLabel")}
          value={rangePreset()}
          onChange={(v) => rangePreset.set(v)}
          items={[
            { title: t("mailRangeAll"), value: "all" },
            { title: t("mailRange24h"), value: "24h" },
            { title: t("mailRange7d"), value: "7d" },
            { title: t("mailRange30d"), value: "30d" },
            { title: t("mailRangeCustom"), value: "custom" },
          ]}
          testID="mail-filter-range"
        />

        <If when={rangePreset() === "custom"}>
          <View class="flex-row gap-2">
            <View class="flex-1">
              <TextField
                compact
                mono
                label={t("mailFilterAfterLabel")}
                value={customAfter()}
                onChange={(v) => customAfter.set(v)}
                placeholder={t("mailFilterDatePlaceholder")}
              />
            </View>
            <View class="flex-1">
              <TextField
                compact
                mono
                label={t("mailFilterBeforeLabel")}
                value={customBefore()}
                onChange={(v) => customBefore.set(v)}
                placeholder={t("mailFilterDatePlaceholder")}
              />
            </View>
          </View>
        </If>

        <TextField
          compact
          label={t("mailFilterQueryLabel")}
          value={queryText()}
          onChange={(v) => queryText.set(v)}
          placeholder={t("mailFilterQueryPlaceholder")}
          onSubmit={() => handleSearch()}
          testID="mail-filter-query"
        />

        <SwitchRow
          label={t("mailFilterUnreadOnly")}
          checked={unreadOnly()}
          onChange={(v) => unreadOnly.set(v)}
          testID="mail-filter-unread"
        />

        <View class="flex-row gap-2">
          <ActionButton
            compact
            kind="primary"
            label={t("mailSearchBtn")}
            disabled={busy() || !enabled() || accounts().length === 0}
            onPress={() => handleSearch()}
            testID="mail-search-submit"
          />
          <ActionButton
            compact
            label={t("mailClearBtn")}
            disabled={busy()}
            onPress={() => void props.ctx.sendCommand({ type: "clear_explorer" })}
          />
        </View>
      </View>

      <If when={Boolean(explorer()?.loading)}>
        <LoadingIndicator inline label={t("mailSearchBtn")} />
      </If>

      <If when={Boolean(explorer()?.error)}>
        <View class="rounded-xl border border-destructive bg-muted p-2.5">
          <Text class="text-destructive text-xs font-mono" selectable>
            {`[${explorer()?.error?.stage}${explorer()?.error?.code ? ` code=${explorer()?.error?.code}` : ""}] ${explorer()?.error?.reason}`}
          </Text>
        </View>
      </If>

      {/* Detail View (Thread or Message) */}
      <If when={hasDetail()}>
        <View class="gap-2.5 pt-1 border-t border-border">
          <View class="flex-row items-center justify-between gap-2">
            <Text class="text-foreground text-sm font-semibold flex-1" style={{ numberOfLines: 2 }}>
              {explorer()?.selectedThread?.subject ?? explorer()?.selectedMessage?.subject ?? ""}
            </Text>
            <ActionButton
              compact
              label={t("mailCloseDetail")}
              onPress={() => void props.ctx.sendCommand({ type: "close_explorer_detail" })}
            />
          </View>

          <If when={Boolean(explorer()?.selectedThread)}>
            <View class="gap-2.5">
              <View class="flex-row flex-wrap gap-2">
                <If when={Boolean(explorer()?.selectedThread?.locator.webUrl)}>
                  <ActionButton
                    compact
                    kind="primary"
                    label={t("mailOpenOriginal")}
                    onPress={() => handleOpenOriginal(explorer()!.selectedThread!.locator.webUrl!)}
                    testID="mail-thread-open-original"
                  />
                </If>
                <ActionButton
                  compact
                  label={
                    copiedKey() === `thread:${explorer()?.selectedThread?.id}`
                      ? t("mailLocatorCopied")
                      : t("mailCopyLocator")
                  }
                  onPress={() =>
                    handleCopyLocator(
                      explorer()!.selectedThread!.locator,
                      `thread:${explorer()!.selectedThread!.id}`,
                    )
                  }
                />
              </View>

              <Each of={explorer()?.selectedThread?.messages ?? []} key={(m) => m.id}>
                {(msg) => (
                  <MessageCard
                    message={msg()}
                    copiedKey={copiedKey()}
                    onOpenUrl={handleOpenOriginal}
                    onCopyLocator={handleCopyLocator}
                  />
                )}
              </Each>
            </View>
          </If>

          <If when={Boolean(explorer()?.selectedMessage) && !explorer()?.selectedThread}>
            <MessageCard
              message={explorer()!.selectedMessage!}
              copiedKey={copiedKey()}
              onOpenUrl={handleOpenOriginal}
              onCopyLocator={handleCopyLocator}
            />
          </If>
        </View>
      </If>

      {/* Results List */}
      <If when={!hasDetail()}>
        <View class="gap-2">
          <If
            when={(explorer()?.threads.length ?? 0) > 0 || (explorer()?.messages.length ?? 0) > 0}
            else={
              <Text class="text-muted-foreground text-xs">{t("mailNoResults")}</Text>
            }
          >
            <If when={explorer()?.viewMode === "threads"}>
              <Each of={explorer()?.threads ?? []} key={(item) => item.id}>
                {(thread) => (
                  <Button
                    class="min-h-11 rounded-xl border border-border bg-muted p-3 gap-1 items-start hover:bg-accent active:opacity-75"
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "open_thread",
                        accountId: thread().accountId,
                        mailbox: thread().mailbox,
                        threadId: thread().id,
                      })
                    }
                    testID={`mail-thread-row-${thread().id}`}
                  >
                    <View class="w-full flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                        <If when={thread().unread}>
                          <View class="w-2 h-2 rounded-full bg-primary shrink-0" />
                        </If>
                        <Text class="text-foreground text-xs font-semibold flex-1" style={{ numberOfLines: 1 }}>
                          {thread().subject}
                        </Text>
                      </View>
                      <Text class="text-muted-foreground text-xs shrink-0">
                        {`${thread().messageCount} ${t("mailThreadMessagesCount")}`}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                      {`${formatAddresses(thread().participants)} · ${formatDate(thread().latestDate)}`}
                    </Text>
                    <If when={Boolean(thread().snippet)}>
                      <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 2 }}>
                        {thread().snippet}
                      </Text>
                    </If>
                  </Button>
                )}
              </Each>
            </If>

            <If when={explorer()?.viewMode === "messages"}>
              <Each of={explorer()?.messages ?? []} key={(item) => item.id}>
                {(msg) => (
                  <Button
                    class="min-h-11 rounded-xl border border-border bg-muted p-3 gap-1 items-start hover:bg-accent active:opacity-75"
                    onPress={() =>
                      void props.ctx.sendCommand({
                        type: "open_message",
                        accountId: msg().accountId,
                        mailbox: msg().mailbox,
                        messageId: msg().id,
                      })
                    }
                    testID={`mail-message-row-${msg().id}`}
                  >
                    <View class="w-full flex-row items-center justify-between gap-2">
                      <View class="flex-row items-center gap-1.5 flex-1 min-w-0">
                        <If when={msg().unread}>
                          <View class="w-2 h-2 rounded-full bg-primary shrink-0" />
                        </If>
                        <Text class="text-foreground text-xs font-semibold flex-1" style={{ numberOfLines: 1 }}>
                          {msg().subject}
                        </Text>
                      </View>
                      <Text class="text-muted-foreground text-xs shrink-0">
                        {formatDate(msg().date)}
                      </Text>
                    </View>
                    <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 1 }}>
                      {formatAddresses(msg().from)}
                    </Text>
                    <If when={Boolean(msg().snippet)}>
                      <Text class="text-muted-foreground text-xs" style={{ numberOfLines: 2 }}>
                        {msg().snippet}
                      </Text>
                    </If>
                  </Button>
                )}
              </Each>
            </If>
          </If>
        </View>
      </If>
    </View>
  );
}
