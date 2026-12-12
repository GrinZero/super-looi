import {
  Canvas,
  Clipboard,
  computed,
  effect,
  reduceMotion,
  Scroll,
  signal,
  Text,
  token,
  View,
  windowSize,
} from "nsh";
import { Button, Dialog } from "nsh/base";
import { ActionButton, effectiveSafeInsets } from "./Controls";
import { computeQrDrawRects, encodeQrMatrix, type QrDrawRect } from "../runtime/qr-encoder";

export { computeQrDrawRects, encodeQrMatrix, type QrDrawRect };

interface QrRenderState {
  readonly matrix: boolean[][] | null;
  readonly error: string | null;
}

function resolveQrState(raw: string): QrRenderState {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { matrix: null, error: null };
  }
  try {
    return { matrix: encodeQrMatrix(trimmed), error: null };
  } catch (err) {
    const record = err as { code?: unknown; stage?: unknown; message?: unknown } | null;
    const message =
      err instanceof Error
        ? err.message
        : typeof record?.message === "string"
          ? record.message
          : String(err);
    const code = typeof record?.code === "string" ? record.code : "ERR_QR_ENCODE_FAILED";
    const stage = typeof record?.stage === "string" ? record.stage : "qr.encode";
    return {
      matrix: null,
      error: message.includes("code=") ? message : `[stage=${stage} code=${code}] ${message}`,
    };
  }
}

function QrMatrixCanvas(props: {
  state: () => QrRenderState;
  locale: () => "zh-CN" | "en-US";
  emptyLabel?: () => string;
  testID: string;
}) {
  return (
    <If
      when={Boolean(props.state().matrix)}
      else={
        <If
          when={Boolean(props.state().error)}
          else={
            <Text class="text-stage-bg text-xs text-center px-1.5">
              {props.emptyLabel?.() ||
                (props.locale() === "en-US" ? "Waiting for LAN URL" : "等待局域网地址")}
            </Text>
          }
        >
          <Text
            testID={`${props.testID}-error`}
            class="text-stage-bg text-xs font-medium text-center px-1"
            style={{ numberOfLines: 4 }}
          >
            {props.state().error}
          </Text>
        </If>
      }
    >
      <Canvas
        testID={props.testID}
        class="w-full h-full"
        style={{ pointerEvents: "none" }}
        draw={(cx, canvasSize) => {
          cx.clearRect(0, 0, canvasSize.width, canvasSize.height);
          const matrix = props.state().matrix;
          if (!matrix) return;

          cx.fillStyle = token("face-ivory-core");
          cx.fillRect(0, 0, canvasSize.width, canvasSize.height);

          cx.fillStyle = token("stage-bg");
          for (const rect of computeQrDrawRects(
            matrix,
            canvasSize.width,
            canvasSize.height,
          )) {
            cx.fillRect(rect.x, rect.y, rect.w, rect.h);
          }
        }}
      />
    </If>
  );
}

/**
 * Renders a high-contrast QR matrix card that opens an enlarged landscape modal
 * when tapped (disable via `zoomable={false}` when embedding in non-interactive surfaces).
 */
export function QrCodeCanvas(props: {
  value: string;
  copyValue?: string;
  size?: number;
  label?: string;
  description?: string;
  emptyLabel?: string;
  openUrlLabel?: string;
  onOpenUrl?: (url: string) => void;
  testID?: string;
  zoomable?: boolean;
  locale?: "zh-CN" | "en-US";
  surface?: "card" | "stage";
  onNotify?: (message: string) => void;
}) {
  const expanded = signal(false);
  const copied = signal(false);
  const copyError = signal("");

  const loc = (): "zh-CN" | "en-US" => props.locale ?? "zh-CN";
  const isEn = () => loc() === "en-US";
  const boxSize = () => props.size ?? 136;
  const qrState = computed(() => resolveQrState(props.value));
  const displayAndCopyUrl = () => (props.copyValue ?? props.value).trim();
  const canZoom = () => Boolean(qrState().matrix);
  const cardTestId = () => props.testID ?? "werewolf-qr-card";
  const smallCanvasTestId = () =>
    cardTestId() === "werewolf-qr-card"
      ? "werewolf-qr-canvas"
      : `${cardTestId()}-canvas`;
  const borderClass = () =>
    props.surface === "stage" ? "border-stage-pill-border" : "border-border";
  const safeInsets = () => effectiveSafeInsets();
  const maxDialogWidth = () =>
    Math.min(560, Math.max(240, windowSize().width - safeInsets().left - safeInsets().right - 28));
  const maxDialogHeight = () =>
    Math.max(160, windowSize().height - safeInsets().top - safeInsets().bottom - 24);
  const enlargedSize = () =>
    Math.max(
      120,
      Math.min(256, Math.min(maxDialogWidth() - 200, maxDialogHeight() - 36)),
    );
  const titleText = () =>
    props.label ?? (isEn() ? "LAN Companion QR" : "局域网扫码副屏");
  const descriptionText = () =>
    props.description ??
    (isEn()
      ? "Scan with your phone camera or browser to join. Tap QR code or backdrop to close."
      : "使用手机相机或浏览器扫码加入房间，点击二维码或空白处可收起。");
  const emptyText = () =>
    props.emptyLabel ?? (isEn() ? "Waiting for LAN URL" : "等待局域网地址");

  const cardStyle = () => ({
    width: boxSize(),
    height: boxSize(),
    backgroundColor: token("face-ivory-core"),
  });

  const isStageSurface = () => props.surface === "stage";

  const baseCardClass = () => {
    const radiusClass = boxSize() < 160 ? "rounded-lg" : "rounded-xl";
    return `${radiusClass} border ${borderClass()} p-0 items-center justify-center shrink-0 overflow-hidden`;
  };

  const triggerFocusClass = () =>
    props.surface === "stage"
      ? "focus-visible:border-face-amber-edge"
      : "focus-visible:border-ring dark:focus-visible:border-face-amber-edge";

  const cardAccessibilityLabel = (interactive: boolean) => {
    const err = qrState().error;
    const prefix = titleText();
    if (err) {
      return isEn()
        ? `${prefix}: unavailable (${err})`
        : `${prefix}：无法生成（${err}）`;
    }
    const url = props.value.trim();
    if (!url) {
      return isEn() ? `${prefix}: ${emptyText()}` : `${prefix}：${emptyText()}`;
    }
    if (!interactive) {
      return isEn() ? `${prefix}: ${url}` : `${prefix}：${url}`;
    }
    return isEn()
      ? `${prefix}: ${url} (Tap to enlarge QR code)`
      : `${prefix}：${url}（点击放大二维码）`;
  };

  let lastNotifiedQrError: string | null = null;
  effect(() => {
    const err = qrState().error;
    if (err && err !== lastNotifiedQrError) {
      lastNotifiedQrError = err;
      props.onNotify?.(err);
    } else if (!err) {
      lastNotifiedQrError = null;
    }
  });

  effect(() => {
    if (!canZoom() || props.zoomable === false) {
      expanded.set(false);
    }
  });

  let prevUrl = props.value;
  let prevCopyUrl = props.copyValue;
  let wasExpanded = false;
  effect(() => {
    const nextUrl = props.value;
    const nextCopyUrl = props.copyValue;
    const isExpanded = expanded();
    if (nextUrl !== prevUrl || nextCopyUrl !== prevCopyUrl || isExpanded !== wasExpanded) {
      prevUrl = nextUrl;
      prevCopyUrl = nextCopyUrl;
      wasExpanded = isExpanded;
      copied.set(false);
      copyError.set("");
    }
  });

  const copyZoomUrl = () => {
    const url = displayAndCopyUrl();
    if (!url) return;
    void Clipboard.writeText(url)
      .then(() => {
        copyError.set("");
        copied.set(true);
      })
      .catch((err) => {
        const detail = err instanceof Error ? err.message : String(err);
        const message = detail.includes("code=")
          ? detail
          : `[stage=qr.copy code=ERR_CLIPBOARD_WRITE] ${detail || "Clipboard write failed"}`;
        copied.set(false);
        copyError.set(message);
        props.onNotify?.(message);
      });
  };

  effect(() => {
    if (!copied()) return;
    const timer = setTimeout(() => copied.set(false), 1800);
    return () => clearTimeout(timer);
  });

  const renderSmallMatrix = () => (
    <QrMatrixCanvas
      state={qrState}
      locale={loc}
      emptyLabel={emptyText}
      testID={smallCanvasTestId()}
    />
  );

  return (
    <If
      when={props.zoomable !== false}
      else={
        <View
          testID={cardTestId()}
          role="image"
          accessibilityLabel={cardAccessibilityLabel(false)}
          class={baseCardClass()}
          style={cardStyle()}
        >
          {renderSmallMatrix()}
        </View>
      }
    >
      <View class="shrink-0">
        <Button
          testID={cardTestId()}
          disabled={!canZoom()}
          accessibilityLabel={cardAccessibilityLabel(true)}
          onPress={() => {
            if (canZoom()) {
              expanded.set(true);
            }
          }}
          class={`${baseCardClass()} transition-transform duration-180 active:scale-[0.97] motion-reduce:active:scale-100 ${triggerFocusClass()} disabled:opacity-60`}
          style={cardStyle()}
        >
          {renderSmallMatrix()}
        </Button>

        <Dialog
          testID={`${cardTestId()}-zoom-dialog`}
          open={expanded() && canZoom()}
          animation={reduceMotion() ? "none" : "fade"}
          presentation="fullScreen"
          accessibilityLabel={titleText()}
          closeOnEscape={true}
          closeOnSwipe={true}
          closeOnBackdropPress={true}
          onOpenChange={(e) => {
            if (!e.open) {
              expanded.set(false);
            }
          }}
          backdropClass="bg-backdrop"
          backdropTestID={`${cardTestId()}-zoom-backdrop`}
          class={
            isStageSurface()
              ? "m-auto rounded-2xl border border-stage-pill-border bg-stage-panel p-4 shadow-lg"
              : "m-auto rounded-2xl border border-border bg-popover p-4 shadow-lg"
          }
          style={{
            width: maxDialogWidth(),
            maxHeight: maxDialogHeight(),
          }}
        >
          <View
            testID={`${cardTestId()}-zoom-card`}
            class="flex-row items-center gap-4"
          >
            <Button
              testID={`${cardTestId()}-zoom-qr`}
              accessibilityLabel={
                isEn() ? "Collapse enlarged QR code" : "收起放大二维码"
              }
              onPress={() => expanded.set(false)}
              class={
                isStageSurface()
                  ? "rounded-xl border border-stage-pill-border p-0 items-center justify-center shrink-0 overflow-hidden transition-transform duration-180 active:scale-[0.98] motion-reduce:active:scale-100 focus-visible:border-face-amber-edge"
                  : "rounded-xl border border-border p-0 items-center justify-center shrink-0 overflow-hidden transition-transform duration-180 active:scale-[0.98] motion-reduce:active:scale-100 focus-visible:border-ring dark:focus-visible:border-face-amber-edge"
              }
              style={{
                width: enlargedSize(),
                height: enlargedSize(),
                backgroundColor: token("face-ivory-core"),
              }}
            >
              <QrMatrixCanvas
                state={qrState}
                locale={loc}
                emptyLabel={emptyText}
                testID={`${cardTestId()}-zoom-canvas`}
              />
            </Button>

            <Scroll
              class="flex-1 min-w-0"
              style={{ maxHeight: enlargedSize() }}
              contentClass="justify-between gap-3"
            >
              <View class="gap-1">
                <Text
                  class={
                    isStageSurface()
                      ? "text-stage-fg text-base font-bold"
                      : "text-foreground text-base font-bold"
                  }
                  role="header"
                >
                  {titleText()}
                </Text>
                <Text
                  class={
                    isStageSurface()
                      ? "text-stage-muted text-xs"
                      : "text-muted-foreground text-xs"
                  }
                >
                  {descriptionText()}
                </Text>
              </View>

              <View
                class={
                  isStageSurface()
                    ? "rounded-xl border border-stage-pill-border bg-stage-tile px-3 py-2"
                    : "rounded-lg border border-border bg-muted px-3 py-2"
                }
              >
                <Text
                  testID={`${cardTestId()}-zoom-url`}
                  class={
                    isStageSurface()
                      ? "text-stage-pill-fg text-xs font-mono"
                      : "text-foreground text-xs font-mono"
                  }
                  style={{ numberOfLines: 2 }}
                >
                  {props.copyValue ?? props.value}
                </Text>
              </View>

              <If when={Boolean(copyError())}>
                <Text
                  testID={`${cardTestId()}-zoom-copy-error`}
                  class={
                    isStageSurface()
                      ? "text-face-rose-core text-xs"
                      : "text-destructive text-xs"
                  }
                >
                  {copyError()}
                </Text>
              </If>

              <If
                when={isStageSurface()}
                else={
                  <View class="flex-row flex-wrap items-center gap-2">
                    <If when={Boolean(props.openUrlLabel && props.onOpenUrl)}>
                      <ActionButton
                        testID={`${cardTestId()}-zoom-open`}
                        compact
                        label={props.openUrlLabel!}
                        onPress={() => {
                          const url = props.value.trim();
                          if (url) props.onOpenUrl?.(url);
                        }}
                      />
                    </If>
                    <ActionButton
                      testID={`${cardTestId()}-zoom-copy`}
                      compact
                      label={
                        copied()
                          ? isEn()
                            ? "URL Copied"
                            : "已复制链接"
                          : isEn()
                            ? "Copy URL"
                            : "复制链接"
                      }
                      onPress={copyZoomUrl}
                    />
                    <ActionButton
                      testID={`${cardTestId()}-zoom-close`}
                      compact
                      kind="primary"
                      label={isEn() ? "Close QR" : "收起二维码"}
                      onPress={() => expanded.set(false)}
                    />
                  </View>
                }
              >
                <View class="flex-row flex-wrap items-center gap-2">
                  <Button
                    testID={`${cardTestId()}-zoom-copy`}
                    onPress={copyZoomUrl}
                    class="min-h-11 px-4 rounded-full border border-stage-pill-border bg-stage-tile items-center justify-center active:opacity-75 focus-visible:border-stage-pill-fg"
                  >
                    <Text class="text-stage-pill-fg text-xs font-semibold">
                      {copied()
                        ? isEn()
                          ? "URL Copied"
                          : "已复制链接"
                        : isEn()
                          ? "Copy URL"
                          : "复制链接"}
                    </Text>
                  </Button>
                  <Button
                    testID={`${cardTestId()}-zoom-close`}
                    onPress={() => expanded.set(false)}
                    class="min-h-11 px-5 rounded-full bg-eye-core items-center justify-center active:opacity-75 focus-visible:border-face-amber-edge"
                  >
                    <Text class="text-stage-bg text-xs font-bold">
                      {isEn() ? "Close QR" : "收起二维码"}
                    </Text>
                  </Button>
                </View>
              </If>
            </Scroll>
          </View>
        </Dialog>
      </View>
    </If>
  );
}
