import { signal, View } from "nsh";
import { t } from "../../../i18n";
import { ActionButton, DeckDisclosure, SelectField, SwitchRow, TextField } from "../../../ui/Controls";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import {
  IMAP_PRESETS,
  type ImapPresetKind,
  type ImapSecurityMode,
  type MailPluginCommand,
  type MailPluginState,
} from "../contracts";

export function ImapAccountForm(props: {
  ctx: PluginViewContext<MailPluginState, MailPluginCommand>;
}) {
  const preset = signal<ImapPresetKind>("gmail_app_password");
  const initialSpec = IMAP_PRESETS.gmail_app_password;
  const label = signal("");
  const email = signal("");
  const displayName = signal("");
  const imapHost = signal(initialSpec.imapHost);
  const imapPort = signal(String(initialSpec.imapPort));
  const imapSecurity = signal<ImapSecurityMode>(initialSpec.imapSecurity);
  const imapUsername = signal("");
  const imapPassword = signal("");
  const sendImapId = signal(initialSpec.sendImapId);
  const smtpEnabled = signal(true);
  const smtpHost = signal(initialSpec.smtpHost);
  const smtpPort = signal(String(initialSpec.smtpPort));
  const smtpSecurity = signal<ImapSecurityMode>(initialSpec.smtpSecurity);
  const smtpUsername = signal("");
  const smtpPassword = signal("");
  const webmailUrlTemplate = signal(initialSpec.webmailUrlTemplate ?? "");

  const advancedOpen = signal(false);
  const busy = () => props.ctx.busy();
  const enabled = () => props.ctx.enabled();

  const applyPreset = (nextPreset: ImapPresetKind) => {
    preset.set(nextPreset);
    if (nextPreset === "custom") advancedOpen.set(true);
    const spec = IMAP_PRESETS[nextPreset];
    if (spec.imapHost) imapHost.set(spec.imapHost);
    imapPort.set(String(spec.imapPort));
    imapSecurity.set(spec.imapSecurity);
    sendImapId.set(spec.sendImapId);
    if (spec.smtpHost) smtpHost.set(spec.smtpHost);
    smtpPort.set(String(spec.smtpPort));
    smtpSecurity.set(spec.smtpSecurity);
    webmailUrlTemplate.set(spec.webmailUrlTemplate ?? "");
  };

  const handleSave = () => {
    void props.ctx.sendCommand({
      type: "save_imap_account",
      preset: preset(),
      label: label().trim() || email().trim(),
      email: email().trim(),
      ...(displayName().trim() ? { displayName: displayName().trim() } : {}),
      imapHost: imapHost().trim(),
      imapPort: Number(imapPort()) || 993,
      imapSecurity: imapSecurity(),
      imapUsername: (imapUsername().trim() || email().trim()),
      imapPassword: imapPassword(),
      sendImapId: sendImapId(),
      smtpEnabled: smtpEnabled(),
      ...(smtpEnabled()
        ? {
            smtpHost: smtpHost().trim(),
            smtpPort: Number(smtpPort()) || 465,
            smtpSecurity: smtpSecurity(),
            ...(smtpUsername().trim() ? { smtpUsername: smtpUsername().trim() } : {}),
            ...(smtpPassword() ? { smtpPassword: smtpPassword() } : {}),
          }
        : {}),
      ...(webmailUrlTemplate().trim() ? { webmailUrlTemplate: webmailUrlTemplate().trim() } : {}),
    }).then(() => {
      imapPassword.set("");
      smtpPassword.set("");
    });
  };

  return (
    <View class="gap-2.5">
      <SelectField
        compact
        label={t("mailImapPresetLabel")}
        value={preset()}
        onChange={applyPreset}
        items={[
          { title: t("mailPresetGmailApp"), value: "gmail_app_password" },
          { title: t("mailPresetQq"), value: "qq" },
          { title: t("mailPreset163"), value: "163" },
          { title: t("mailPresetCustom"), value: "custom" },
        ]}
        testID="mail-imap-preset"
      />

      <TextField
        compact
        label={t("mailEmailAddressLabel")}
        value={email()}
        onChange={(v) => email.set(v)}
        placeholder={t("mailEmailAddressPlaceholder")}
        testID="mail-imap-email"
      />

      <TextField
        compact
        masked
        revealable
        label={t("mailImapPassLabel")}
        value={imapPassword()}
        onChange={(v) => imapPassword.set(v)}
        placeholder={t("mailImapPassPlaceholder")}
        testID="mail-imap-password"
      />

      <DeckDisclosure
        title={props.ctx.locale() === "zh-CN" ? "服务器与发信设置" : "Server & SMTP"}
        summary={imapHost() || undefined}
        open={advancedOpen()}
        onToggle={(next) => advancedOpen.set(next)}
      >
        <TextField
          compact
          label={t("mailAccountLabelField")}
          value={label()}
          onChange={(v) => label.set(v)}
          placeholder={t("mailAccountLabelPlaceholder")}
        />
        <TextField
          compact
          label={t("mailDisplayNameLabel")}
          value={displayName()}
          onChange={(v) => displayName.set(v)}
        />
        <View class="flex-row gap-2">
          <View class="flex-1">
            <TextField
              compact
              mono
              label={t("mailImapHostLabel")}
              value={imapHost()}
              onChange={(v) => imapHost.set(v)}
              placeholder="imap.example.com"
              testID="mail-imap-host"
            />
          </View>
          <View class="w-24">
            <TextField
              compact
              mono
              label={t("mailImapPortLabel")}
              value={imapPort()}
              onChange={(v) => imapPort.set(v)}
              placeholder="993"
            />
          </View>
        </View>
        <SelectField
          compact
          label={t("mailImapSecurityLabel")}
          value={imapSecurity()}
          onChange={(v) => imapSecurity.set(v)}
          items={[
            { title: t("mailSecurityTls"), value: "tls" },
            { title: t("mailSecurityStarttls"), value: "starttls" },
          ]}
        />
        <TextField
          compact
          label={t("mailImapUserLabel")}
          value={imapUsername()}
          onChange={(v) => imapUsername.set(v)}
          placeholder={email() || t("mailEmailAddressPlaceholder")}
        />
        <SwitchRow
          variant="flat"
          label={t("mailSendImapIdSwitch")}
          checked={sendImapId()}
          onChange={(v) => sendImapId.set(v)}
        />
        <SwitchRow
          variant="flat"
          showDivider={false}
          label={t("mailSmtpEnableSwitch")}
          checked={smtpEnabled()}
          onChange={(v) => smtpEnabled.set(v)}
        />
        <If when={smtpEnabled()}>
          <View class="gap-2.5">
            <View class="flex-row gap-2">
              <View class="flex-1">
                <TextField
                  compact
                  mono
                  label={t("mailSmtpHostLabel")}
                  value={smtpHost()}
                  onChange={(v) => smtpHost.set(v)}
                  placeholder="smtp.example.com"
                />
              </View>
              <View class="w-24">
                <TextField
                  compact
                  mono
                  label={t("mailSmtpPortLabel")}
                  value={smtpPort()}
                  onChange={(v) => smtpPort.set(v)}
                  placeholder="465"
                />
              </View>
            </View>
            <SelectField
              compact
              label={t("mailSmtpSecurityLabel")}
              value={smtpSecurity()}
              onChange={(v) => smtpSecurity.set(v)}
              items={[
                { title: t("mailSecurityTls"), value: "tls" },
                { title: t("mailSecurityStarttls"), value: "starttls" },
              ]}
            />
            <TextField
              compact
              label={t("mailSmtpUserLabel")}
              value={smtpUsername()}
              onChange={(v) => smtpUsername.set(v)}
            />
            <TextField
              compact
              masked
              revealable
              label={t("mailSmtpPassLabel")}
              value={smtpPassword()}
              onChange={(v) => smtpPassword.set(v)}
            />
          </View>
        </If>
        <TextField
          compact
          mono
          label={t("mailWebmailTemplateLabel")}
          value={webmailUrlTemplate()}
          onChange={(v) => webmailUrlTemplate.set(v)}
          placeholder={t("mailWebmailTemplatePlaceholder")}
        />
      </DeckDisclosure>

      <ActionButton
        compact
        kind="primary"
        label={t("mailSaveImap")}
        disabled={busy() || !enabled()}
        onPress={handleSave}
        testID="mail-save-imap"
      />
    </View>
  );
}
