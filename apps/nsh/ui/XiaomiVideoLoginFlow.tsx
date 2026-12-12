import { t } from "../i18n";
import { effect, Image, signal, Text, View, Scroll } from "nsh";
import { Button, Input } from "nsh/base";
import type { createAppStore } from "../store";
import { ActionIcon } from "./HomeIcons";
import { MijiaBrandIcon } from "./brand-icons";
import { ActionButton, LoadingIndicator, SelectField } from "./Controls";

const regionOptions = (): Array<{ value: string; title: string }> => [
  { value: "cn", title: t("mainlandChina") },
  { value: "us", title: t("unitedStates") },
  { value: "de", title: t("europe") },
  { value: "sg", title: t("singapore") },
  { value: "ru", title: t("russia") },
  { value: "i2", title: t("india") },
];

export function XiaomiVideoLoginFlow(props: {
  store: ReturnType<typeof createAppStore>;
}) {
  const loginState = () => props.store.xiaomiVideoLogin();
  const step = () => loginState().step;

  const accountInput = signal(loginState().account || "");
  const passwordInput = signal("");
  const showPassword = signal(false);
  const regionValue = signal(loginState().region || "cn");

  const captchaInput = signal("");
  const twoFactorInput = signal("");

  const maskedAccount = () => {
    const raw = accountInput().trim() || loginState().account;
    if (!raw) return "";
    if (raw.includes("*")) return raw;
    if (raw.length >= 7) {
      return raw.slice(0, 3) + "****" + raw.slice(-4);
    }
    return raw;
  };

  let lastAttempt = -1;
  effect(() => {
    if (loginState().attempt === lastAttempt) return;
    lastAttempt = loginState().attempt;
    accountInput.set(loginState().account);
    regionValue.set(loginState().region);
    passwordInput.set("");
    captchaInput.set("");
    twoFactorInput.set("");
  });

  effect(() => {
    if (props.store.xiaomiVideoAuth().authorized) {
      passwordInput.set("");
      captchaInput.set("");
      twoFactorInput.set("");
    }
  });
  effect(() => {
    if (loginState().captchaImage) captchaInput.set("");
  });

  const handleCredentialsSubmit = () => {
    props.store.submitVideoCredentials({
      account: accountInput(),
      password: passwordInput(),
      region: regionValue(),
    });
  };

  const handleCaptchaSubmit = () => {
    props.store.submitVideoCaptcha(captchaInput());
  };

  const handleTwoFactorSubmit = () => {
    props.store.submitVideoTwoFactor(twoFactorInput());
  };

  return (
    <View class="flex-1 bg-background gap-3" style={{ minHeight: 0 }}>
      {/* Top Action Bar Card */}
      <View class="min-h-12 rounded-2xl border border-border px-3.5 py-1.5 flex-row items-center justify-between bg-card">
        <Button
          testID="video-login-back"
          onPress={() => props.store.cancelXiaomiVideoLogin()}
          class="flex-row items-center gap-1.5 min-h-11 px-3 rounded-xl border border-border bg-muted active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ActionIcon name="back" size={14} tone="foreground" />
          <Text class="text-foreground text-xs font-semibold">{t("back")}</Text>
        </Button>

        <Text class="text-foreground text-sm font-semibold" role="header">{t("videoLoginTitle")}</Text>

        <View class="w-16" />
      </View>

      {/* Main Flow Content (Split Layout: Left Intro Card / Right Form Card) */}
      <Scroll class="flex-1" contentClass="gap-3.5 pb-4">
        <View class="w-full flex-row items-stretch gap-3.5 flex-wrap">
          {/* Left Column: Brand & Instruction Card */}
          <View class="flex-1 min-w-60 rounded-2xl border border-border bg-card p-4 justify-between gap-4">
            <View class="gap-3">
              <MijiaBrandIcon size={40} />

              <View class="gap-1.5">
                <If when={step() === "credentials"}>
                  <Text class="text-foreground text-base font-bold">{t("videoLoginAccountTitle")}</Text>
                  <Text class="text-muted-foreground text-xs leading-relaxed">
                    {t("videoLoginAccountDesc")}
                  </Text>
                </If>
                <If when={step() === "captcha"}>
                  <Text class="text-foreground text-base font-bold">{t("videoLoginCaptchaTitle")}</Text>
                  <Text class="text-muted-foreground text-xs leading-relaxed">
                    {t("videoLoginCaptchaDesc")}
                  </Text>
                </If>
                <If when={step() === "two_factor"}>
                  <Text class="text-foreground text-base font-bold">{t("videoLoginTwoFactorTitle")}</Text>
                  <Text class="text-muted-foreground text-xs leading-relaxed">
                    {loginState().destination
                      ? t("videoLoginTwoFactorSentTo", { destination: loginState().destination })
                      : t("videoLoginTwoFactorSentDefault")}
                  </Text>
                </If>
                <If when={step() === "continuing"}>
                  <Text class="text-foreground text-base font-bold">{t("videoLoginContinuingTitle")}</Text>
                  <Text class="text-muted-foreground text-xs leading-relaxed">
                    {t("videoLoginContinuingDesc")}
                  </Text>
                </If>
              </View>
            </View>

            {/* Region selector for Step 1 */}
            <If when={step() === "credentials"}>
              <View class="flex-row items-center justify-between border-t border-border pt-3 gap-2">
                <Text class="text-foreground text-xs font-medium">{t("videoLoginRegion")}</Text>
                <View class="w-36">
                  <SelectField
                    compact={true}
                    accessibilityLabel={t("videoLoginRegion")}
                    items={regionOptions()}
                    value={regionValue()}
                    onChange={(val) => regionValue.set(val)}
                  />
                </View>
              </View>
            </If>
          </View>

          {/* Right Column: Form Card */}
          <View class="flex-1 min-w-72 rounded-2xl border border-border bg-card p-4 gap-3">
            {/* Step 1: Account & Password */}
            <If when={step() === "credentials"}>
              <View class="gap-1.5">
                <Text class="text-muted-foreground text-xs font-medium">{t("videoLoginAccountLabel")}</Text>
                <Input
                  testID="video-login-account-input"
                  accessibilityLabel={t("videoLoginAccountLabel")}
                  value={accountInput()}
                  onChange={(e) => accountInput.set(e.value)}
                  placeholder={t("videoLoginAccountPlaceholder")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  class="min-h-11 rounded-xl border border-border bg-background px-3.5 text-foreground text-xs focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                />
              </View>

              <View class="gap-1.5">
                <Text class="text-muted-foreground text-xs font-medium">{t("videoLoginPasswordLabel")}</Text>
                <View class="relative w-full">
                  <Input
                    testID="video-login-password-input"
                    accessibilityLabel={t("videoLoginPasswordLabel")}
                    value={passwordInput()}
                    onChange={(e) => passwordInput.set(e.value)}
                    masked={!showPassword()}
                    placeholder={t("videoLoginPasswordPlaceholder")}
                    autoCapitalize="none"
                    autoCorrect={false}
                    class="min-h-11 w-full rounded-xl border border-border bg-background pl-3.5 pr-11 text-foreground text-xs focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <Button
                    testID="video-login-toggle-password"
                    accessibilityLabel={t("videoLoginTogglePassword")}
                    onPress={() => showPassword.update((v) => !v)}
                    hitSlop={8}
                    class="absolute right-1.5 top-2 h-7 w-7 items-center justify-center rounded-lg active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ActionIcon
                      name={showPassword() ? "eye_off" : "eye"}
                      size={15}
                      tone="muted"
                    />
                  </Button>
                </View>
              </View>

              <ActionButton
                testID="video-login-submit-credentials"
                kind="primary"
                compact={true}
                busy={loginState().busy}
                disabled={loginState().busy || !accountInput().trim() || !passwordInput().trim()}
                onPress={() => handleCredentialsSubmit()}
                label={loginState().busy ? t("videoLoginSigningIn") : t("videoLoginSignIn")}
              />
            </If>

            {/* Step 2: Graphic Captcha */}
            <If when={step() === "captcha"}>
              <View class="py-0.5">
                <Text class="text-foreground text-xs font-semibold">
                  {maskedAccount()}
                </Text>
              </View>

              <View class="gap-1.5">
                <Text class="text-muted-foreground text-xs font-medium">{t("videoLoginCaptchaLabel")}</Text>
                <View class="flex-row items-center gap-2">
                  <Input
                    testID="video-login-captcha-input"
                    accessibilityLabel={t("videoLoginCaptchaLabel")}
                    value={captchaInput()}
                    onChange={(e) => captchaInput.set(e.value)}
                    placeholder={t("videoLoginCaptchaPlaceholder")}
                    autoCapitalize="characters"
                    autoCorrect={false}
                    class="flex-1 min-h-11 rounded-xl border border-border bg-background px-3 text-foreground text-xs focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                  />
                  <Image
                    testID="video-login-captcha-image"
                    src={loginState().captchaImage}
                    class="h-11 w-28 rounded-xl"
                  />
                  <Button
                    testID="video-login-refresh-captcha"
                    disabled={loginState().busy}
                    accessibilityLabel={t("videoLoginRefreshCaptchaA11y")}
                    onPress={() => props.store.refreshVideoCaptcha()}
                    class="min-h-11 px-2.5 rounded-xl border border-border bg-muted flex-row items-center gap-1 active:opacity-75 focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <ActionIcon name="refresh" size={13} tone="muted" />
                    <Text class="text-foreground text-xs font-medium">{t("videoLoginRefreshCaptcha")}</Text>
                  </Button>
                </View>
              </View>

              <ActionButton
                testID="video-login-submit-captcha"
                kind="primary"
                compact={true}
                busy={loginState().busy}
                disabled={loginState().busy || !captchaInput().trim()}
                onPress={() => handleCaptchaSubmit()}
                label={loginState().busy ? t("videoLoginVerifying") : t("videoLoginContinue")}
              />
            </If>

            {/* Step 3: Two Factor (SMS / Email) */}
            <If when={step() === "two_factor"}>
              <View class="gap-1.5">
                <Text class="text-muted-foreground text-xs font-medium">{t("videoLoginCaptchaLabel")}</Text>
                <Input
                  testID="video-login-2fa-input"
                  accessibilityLabel={t("videoLoginCaptchaLabel")}
                  value={twoFactorInput()}
                  onChange={(e) => twoFactorInput.set(e.value)}
                  placeholder={t("videoLoginCodePlaceholder")}
                  autoCapitalize="none"
                  autoCorrect={false}
                  class="min-h-11 rounded-xl border border-border bg-background px-3.5 text-foreground text-xs focus:border-ring focus-visible:ring-2 focus-visible:ring-ring"
                />
              </View>

              <View class="flex-row items-center justify-start pt-0.5">
                <If
                  when={loginState().smsCountdown > 0}
                  else={
                    <Button
                      testID="video-login-resend-sms"
                      hitSlop={{ top: 4, bottom: 4 }}
                      disabled={loginState().busy}
                      onPress={() => props.store.sendVideoSms()}
                      class="min-h-9 px-1 justify-center active:opacity-75 disabled:opacity-40 focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <Text class="text-verified text-xs font-semibold">{t("videoLoginResend")}</Text>
                    </Button>
                  }
                >
                  <Text class="text-muted-foreground text-xs">
                    {t("videoLoginResendCountdown", { seconds: loginState().smsCountdown })}
                  </Text>
                </If>
              </View>

              <ActionButton
                testID="video-login-submit-2fa"
                kind="primary"
                compact={true}
                busy={loginState().busy}
                disabled={loginState().busy || !twoFactorInput().trim()}
                onPress={() => handleTwoFactorSubmit()}
                label={loginState().busy ? t("videoLoginVerifying") : t("videoLoginContinue")}
              />
            </If>
            <If when={loginState().busy}>
              <LoadingIndicator label={t("videoLoginConnecting")} />
            </If>
            <If when={Boolean(loginState().error)}>
              <Text role="alert" testID="video-login-error" class="text-destructive text-xs font-medium">{loginState().error}</Text>
              <If when={loginState().canResume}>
                <ActionButton
                  testID="video-login-retry"
                  kind="quiet"
                  compact={true}
                  disabled={loginState().busy}
                  onPress={() => props.store.resumeVideoLogin()}
                  label={t("videoLoginRetryStep")}
                />
              </If>
            </If>
          </View>
        </View>
      </Scroll>
    </View>
  );
}
