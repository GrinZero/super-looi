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
  type ScrollRef,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import type { ActiveToast, ToastTone } from "../../store-toast";
import { ActionButton, IconButton } from "./Button";
import { effectiveSafeInsets } from "./display-cutout";
import { UiIcon } from "./Icon";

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
        accessibilityElementsHidden={true}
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

/** Floating transient toast capsule with explicit semantic tone, Undo action slot, and tap-to-inspect diagnostic affordance. */
export function LightToast(props: {
  toast?: ActiveToast | null;
  text?: string;
  stage?: boolean;
  onInspect?: () => void;
}) {
  const enterMotion = createMotion();
  const displayText = () => props.toast?.text ?? props.text ?? "";
  const tone = (): ToastTone => {
    if (props.toast?.tone) return props.toast.tone;
    return /^\[[^\]]+\]\s+/.test(displayText()) ? "error" : "info";
  };
  const inspectable = () =>
    Boolean(
      props.onInspect &&
        (props.toast?.detail || tone() === "error"),
    );
  const action = () => props.toast?.action;

  effect(() => {
    const key = `${props.toast?.id ?? 0}:${displayText()}`;
    if (!key || !displayText()) return;
    if (reduceMotion()) {
      enterMotion.opacity.set(1);
      enterMotion.translateY.set(0);
      return;
    }
    enterMotion.opacity.set(0);
    enterMotion.translateY.set(10);
    void enterMotion.opacity.timing(1, { duration: 180, easing: "easeOut" });
    void enterMotion.translateY.timing(0, { duration: 180, easing: "easeOut" });
  });

  const surfaceClass = () => {
    const isError = tone() === "error";
    const isWarning = tone() === "warning";
    const rounded = isError || Boolean(action()) ? "rounded-2xl px-3.5 py-2" : "rounded-full px-4 py-2";
    if (props.stage) {
      const border = isError
        ? "border-stage-rose-border"
        : isWarning
          ? "border-stage-amber-border"
          : "border-stage-pill-border";
      return `${rounded} border ${border} bg-elevated-glass flex-row items-center gap-2.5 shadow-lg`;
    }
    const border = isError
      ? "border-destructive-border"
      : isWarning
        ? "border-warning-border"
        : "border-border";
    return `${rounded} border ${border} bg-popover flex-row items-center gap-2.5 shadow-lg`;
  };

  const dotClass = () => {
    if (tone() === "error") return "w-2 h-2 rounded-full bg-destructive shrink-0";
    if (tone() === "warning") return "w-2 h-2 rounded-full bg-warning shrink-0";
    if (tone() === "success") return "w-2 h-2 rounded-full bg-verified shrink-0";
    return props.stage
      ? "w-2 h-2 rounded-full bg-eye-core shrink-0"
      : "w-2 h-2 rounded-full bg-muted-foreground shrink-0";
  };

  const maxW = () => Math.min(500, Math.max(240, windowSize().width - 96));
  const interactive = () => Boolean(action()) || inspectable();

  return (
    <View
      role={tone() === "error" ? "alert" : undefined}
      class={surfaceClass()}
      style={{
        ...enterMotion.style,
        maxWidth: maxW(),
        minHeight: 40,
        pointerEvents: interactive() ? "auto" : "none",
      }}
    >
      <View class={dotClass()} />
      <Text
        class={props.stage ? "text-stage-fg text-xs font-medium" : "text-popover-foreground text-xs font-medium"}
        style={{ numberOfLines: 2, flexShrink: 1 }}
      >
        {displayText()}
      </Text>
      <If when={Boolean(action())}>
        <Button
          testID="toast-action-btn"
          accessibilityLabel={action()?.label ?? t("undo")}
          hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
          onPress={() => action()?.onPress()}
          class={
            props.stage
              ? "min-h-8 shrink-0 rounded-full bg-eye-core px-3 items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring transition-opacity duration-150 motion-reduce:transition-none"
              : "min-h-8 shrink-0 rounded-full bg-primary px-3 items-center justify-center active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring transition-opacity duration-150 motion-reduce:transition-none"
          }
        >
          <Text
            class={
              props.stage
                ? "text-stage-bg text-xs font-semibold"
                : "text-primary-foreground text-xs font-semibold"
            }
          >
            {action()?.label ?? t("undo")}
          </Text>
        </Button>
      </If>
      <If when={!action() && inspectable()}>
        <Button
          testID="toast-inspect-btn"
          accessibilityLabel={`${displayText()} · ${t("toastInspectChip")}`}
          hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
          onPress={() => props.onInspect?.()}
          class={
            props.stage
              ? "min-h-8 shrink-0 rounded-full border border-stage-pill-border bg-stage-tile px-2.5 flex-row items-center gap-1 active:opacity-80 focus-visible:ring-2 focus-visible:ring-stage-ring transition-opacity duration-150 motion-reduce:transition-none"
              : "min-h-8 shrink-0 rounded-full border border-border bg-muted px-2.5 flex-row items-center gap-1 active:opacity-80 focus-visible:ring-2 focus-visible:ring-ring transition-opacity duration-150 motion-reduce:transition-none"
          }
        >
          <Text class={props.stage ? "text-stage-pill-fg text-xs font-medium" : "text-foreground text-xs font-medium"}>
            {t("toastInspectChip")}
          </Text>
          <UiIcon name="chevronRight" size={12} tone={props.stage ? "stageFg" : "muted"} strokeWidth={2} />
        </Button>
      </If>
    </View>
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
  scrollRef?: (node: ScrollRef | undefined) => void;
  onScroll?: (event: {
    offset: { x: number; y: number };
    size: { width: number; height: number };
    contentSize: { width: number; height: number };
  }) => void;
  onScrollLayout?: (event: { bounds: { size: { width: number; height: number } } }) => void;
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
          ref={props.scrollRef}
          onScroll={props.onScroll}
          onLayout={props.onScrollLayout}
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
  scrollRef?: (node: ScrollRef | undefined) => void;
  onScroll?: (event: {
    offset: { x: number; y: number };
    size: { width: number; height: number };
    contentSize: { width: number; height: number };
  }) => void;
  onScrollLayout?: (event: { bounds: { size: { width: number; height: number } } }) => void;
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
      scrollRef={props.scrollRef}
      onScroll={props.onScroll}
      onScrollLayout={props.onScrollLayout}
    >
      {props.children}
    </AppDialog>
  );
}
