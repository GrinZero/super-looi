import { t } from "../../i18n";
import {
  Canvas,
  Clipboard,
  createMotion,
  effect,
  keyboardFrame,
  lifecycle,
  reduceMotion,
  Scroll,
  signal,
  Text,
  token,
  View,
  windowSize,
  type JSX,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import { ActionButton, IconButton } from "./Button";
import { effectiveSafeInsets } from "./display-cutout";

export function LoadingIndicator(props: {
  label: string;
  testID?: string;
  stage?: boolean;
  inline?: boolean;
}) {
  const rotation = createMotion();
  effect(() => {
    if (lifecycle() === "active" && !reduceMotion()) void rotation.play("spin");
    else rotation.reset();
    return () => rotation.stop();
  });
  return (
    <View
      testID={props.testID}
      role="progressbar"
      accessibilityLabel={props.label}
      class={props.inline ? "flex-row items-center gap-2" : "items-center gap-4"}
    >
      <Canvas
        class={props.inline ? "w-4 h-4 shrink-0" : "w-8 h-8"}
        style={rotation.style}
        draw={(cx, size) => {
          const radius = Math.min(size.width, size.height) / 2 - 2;
          cx.lineWidth = 2;
          cx.strokeStyle = token(props.stage ? "stage-pill-border" : "border");
          cx.beginPath();
          cx.arc(size.width / 2, size.height / 2, radius, 0, Math.PI * 2);
          cx.stroke();
          cx.strokeStyle = token(props.stage ? "face-amber-core" : "primary");
          cx.lineCap = "round";
          cx.beginPath();
          cx.arc(size.width / 2, size.height / 2, radius, -Math.PI / 2, 0);
          cx.stroke();
        }}
      />
      <Text
        class={
          props.stage
            ? props.inline
              ? "flex-1 min-w-0 text-stage-fg text-xs font-medium"
              : "text-stage-fg text-xs font-medium"
            : props.inline
              ? "flex-1 min-w-0 text-muted-foreground text-sm"
              : "text-muted-foreground text-sm"
        }
        style={{ numberOfLines: 1 }}
      >
        {props.label}
      </Text>
    </View>
  );
}

/** Detect structured diagnostic error toast payloads (e.g. `[stage code] ...`) so users can inspect/copy full trace without cluttering the screen. */
function isDiagnosticToast(text: string): boolean {
  return /^\[[^\]]+\]\s+/.test(text) || text.length > 48;
}

/** Floating transient toast capsule; preserves full error details via tap-to-inspect when diagnostic payload is long. */
export function LightToast(props: {
  text: string;
  stage?: boolean;
  onInspect?: () => void;
}) {
  const diagnostic = () => isDiagnosticToast(props.text);
  const surfaceClass = () =>
    props.stage
      ? diagnostic()
        ? "rounded-2xl border border-stage-rose-border bg-elevated-glass px-3.5 py-2 flex-row items-center gap-2 shadow-lg"
        : "rounded-full border border-stage-pill-border bg-elevated-glass px-4 py-2 flex-row items-center gap-2 shadow-lg"
      : diagnostic()
        ? "rounded-2xl border border-destructive-border bg-popover px-3.5 py-2 flex-row items-center gap-2 shadow-lg"
        : "rounded-full border border-border bg-popover px-4 py-2 flex-row items-center gap-2 shadow-lg";

  const dotClass = () =>
    diagnostic()
      ? "w-2 h-2 rounded-full bg-destructive shrink-0"
      : props.stage
        ? "w-2 h-2 rounded-full bg-eye-core shrink-0"
        : "w-2 h-2 rounded-full bg-verified shrink-0";

  const content = () => (
    <>
      <View class={dotClass()} />
      <Text
        class={props.stage ? "text-stage-fg text-xs font-medium" : "text-popover-foreground text-xs font-medium"}
        style={{ numberOfLines: 2, flexShrink: 1 }}
      >
        {props.text}
      </Text>
    </>
  );

  return (
    <If
      when={Boolean(props.onInspect && diagnostic())}
      else={
        <View
          role="alert"
          class={surfaceClass()}
          style={{
            maxWidth: Math.min(460, Math.max(240, windowSize().width - 96)),
            minHeight: 36,
            pointerEvents: "none",
          }}
        >
          {content()}
        </View>
      }
    >
      <Button
        testID="toast-inspect-btn"
        accessibilityLabel={props.text}
        hitSlop={{ top: 4, bottom: 4 }}
        onPress={() => props.onInspect?.()}
        class={`${surfaceClass()} active:opacity-80 focus-visible:ring-2 ${props.stage ? "focus-visible:ring-stage-ring" : "focus-visible:ring-ring"}`}
        style={{ maxWidth: Math.min(460, Math.max(240, windowSize().width - 96)), minHeight: 36 }}
      >
        {content()}
      </Button>
    </If>
  );
}

/** Read-only diagnostic modal preserving full transparent stage/code/reason error text with one-tap copy. */
export function ToastDiagnosticDialog(props: {
  open: boolean;
  text: string;
  onClose: () => void;
}) {
  const copied = signal(false);
  const copyError = signal("");
  effect(() => {
    void props.open;
    void props.text;
    copied.set(false);
    copyError.set("");
  });
  return (
    <AppDialog
      open={props.open}
      title={t("toastDiagnosticTitle")}
      onClose={props.onClose}
      maxWidth={560}
      maxHeight={300}
      footer={
        <View class="flex-row items-center justify-end gap-2">
          <ActionButton
            compact
            kind="quiet"
            label={copied() ? t("copied") : t("copy")}
            onPress={() => {
              copyError.set("");
              void Clipboard.writeText(props.text)
                .then(() => copied.set(true))
                .catch((cause) => {
                  copied.set(false);
                  copyError.set(cause instanceof Error ? cause.message : String(cause));
                });
            }}
          />
          <ActionButton compact kind="primary" label={t("close")} onPress={props.onClose} />
        </View>
      }
    >
      <View class="rounded-xl border border-border bg-background p-3 gap-2" selectable={true}>
        <Text class="text-foreground text-xs font-mono">{props.text}</Text>
        <If when={Boolean(copyError())}>
          <Text role="alert" class="text-destructive text-xs">
            {copyError()}
          </Text>
        </If>
      </View>
    </AppDialog>
  );
}

/**
 * Unified landscape-safe modal dialog:
 * - Automatically honors safeAreaInsets + displayCutoutInsets + keyboardFrame
 * - Keeps header and optional footer pinned while body scrolls independently
 * - Respects reduceMotion()
 */
export function AppDialog(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children?: JSX.Element;
  footer?: JSX.Element;
  dismissible?: boolean;
  maxWidth?: number;
  maxHeight?: number;
  testID?: string;
  accessibilityLabel?: string;
}) {
  const safeWidth = () => {
    const sa = effectiveSafeInsets();
    const sideInset = Math.max(16, sa.left + 12, sa.right + 12);
    const available = Math.max(280, windowSize().width - sideInset * 2);
    return Math.min(props.maxWidth ?? 560, available);
  };

  const safeHeight = () => {
    const sa = effectiveSafeInsets();
    const kb = keyboardFrame().height;
    const verticalChrome = Math.max(12, sa.top) + Math.max(12, kb > 0 ? 8 : sa.bottom) + 16;
    const minHeight = kb > 0 ? 100 : 180;
    const available = Math.max(minHeight, windowSize().height - kb - verticalChrome);
    return Math.min(props.maxHeight ?? 360, available);
  };

  const keyboardOpen = () => keyboardFrame().height > 0;

  return (
    <Dialog
      testID={props.testID}
      accessibilityLabel={props.accessibilityLabel ?? props.title}
      open={props.open}
      animation={reduceMotion() ? "none" : "fade"}
      presentation="fullScreen"
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      closeOnEscape={props.dismissible !== false}
      closeOnSwipe={props.dismissible !== false}
      closeOnBackdropPress={props.dismissible !== false}
      class="m-auto rounded-2xl border border-border bg-popover shadow-lg overflow-hidden"
      backdropClass="bg-backdrop"
      style={{
        width: safeWidth(),
        height: safeHeight(),
        marginBottom: keyboardFrame().height,
      }}
    >
      <View class="flex-1 min-h-0">
        <View
          class={
            keyboardOpen()
              ? "shrink-0 flex-row items-center justify-between gap-3 border-b border-border px-4 py-2"
              : "shrink-0 flex-row items-center justify-between gap-3 border-b border-border px-5 py-3"
          }
        >
          <Text
            class="flex-1 min-w-0 text-popover-foreground text-base font-semibold"
            role="header"
            style={{ numberOfLines: 1 }}
          >
            {props.title}
          </Text>
          <If when={props.dismissible !== false}>
            <IconButton
              icon="close"
              kind="outline"
              label={t("close")}
              onPress={() => props.onClose()}
            />
          </If>
        </View>
        <Scroll
          testID="panel-content"
          class="flex-1 min-h-0"
          contentClass={keyboardOpen() ? "px-4 py-2.5 gap-3" : "px-5 py-3.5 gap-3.5"}
        >
          {props.children}
        </Scroll>
        <If when={props.footer}>
          {(footer) => (
            <View
              class={
                keyboardOpen()
                  ? "shrink-0 border-t border-border bg-popover px-4 py-2"
                  : "shrink-0 border-t border-border bg-popover px-5 py-3"
              }
            >
              {footer()}
            </View>
          )}
        </If>
      </View>
    </Dialog>
  );
}

/** Backwards-compatible wrapper over AppDialog used by existing screens and global approval/question panels. */
export function Panel(props: {
  open: boolean;
  title: string;
  onClose: () => void;
  children?: JSX.Element;
  footer?: JSX.Element;
  dismissible?: boolean;
  height?: number;
  wide?: boolean;
  testID?: string;
}) {
  return (
    <AppDialog
      open={props.open}
      title={props.title}
      onClose={props.onClose}
      footer={props.footer}
      dismissible={props.dismissible}
      maxWidth={props.wide ? 740 : 540}
      maxHeight={props.height ?? 360}
      testID={props.testID}
    >
      {props.children}
    </AppDialog>
  );
}
