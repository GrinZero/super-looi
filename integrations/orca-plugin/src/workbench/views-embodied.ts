import type { EmbodiedCameraDimension, EmbodiedWebRtcConnectionState } from "../generated/protocol.js";
import { copyTextToClipboard, el } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeSegmented } from "./ui-helpers.ts";

let retainedVideoEl: HTMLVideoElement | null = null;

export function releaseEmbodiedVideo(): void {
  if (retainedVideoEl) {
    retainedVideoEl.srcObject = null;
    retainedVideoEl = null;
  }
}

function getOrCreateEmbodiedVideo(ctrl: WorkbenchController, muted: boolean): HTMLVideoElement {
  if (!retainedVideoEl) {
    const video = el("video", {
      autoplay: "",
      playsinline: "",
      style:
        "width:100%;aspect-ratio:16/9;max-height:420px;object-fit:contain;border-radius:10px;background:#0a0a0c;display:block;",
    }) as HTMLVideoElement;
    video.autoplay = true;
    video.playsInline = true;
    retainedVideoEl = video;
  }
  retainedVideoEl.muted = muted;
  ctrl.attachEmbodiedVideoElement(retainedVideoEl);
  return retainedVideoEl;
}

function makeDrivePadBtn(options: {
  label: string;
  kbd?: string;
  disabled: boolean;
  active: boolean;
  mode: "hold" | "step";
  onHoldStart: () => void;
  onHoldEnd: () => void;
  onStep: () => void;
}): HTMLButtonElement {
  const btn = el(
    "button",
    {
      type: "button",
      class: `wb-btn wb-btn-sm${options.active ? " wb-btn-primary is-active" : ""}`,
      disabled: options.disabled,
      style: "justify-content:center;gap:4px;user-select:none;touch-action:none;",
      title: options.kbd ? `${options.label} (${options.kbd})` : options.label,
    },
    el("span", null, options.label),
    options.kbd
      ? el("span", { class: "wb-muted wb-mono", style: "font-size:10px;opacity:0.75;" }, options.kbd)
      : null,
  ) as HTMLButtonElement;

  if (options.mode === "hold") {
    let holding = false;
    const stop = () => {
      if (!holding) return;
      holding = false;
      options.onHoldEnd();
    };
    btn.addEventListener("pointerdown", (ev) => {
      if (options.disabled || ev.button !== 0) return;
      ev.preventDefault();
      holding = true;
      try {
        btn.setPointerCapture(ev.pointerId);
      } catch {
        // Ignore environments without pointer capture.
      }
      options.onHoldStart();
    });
    btn.addEventListener("pointerup", stop);
    btn.addEventListener("pointercancel", stop);
    btn.addEventListener("lostpointercapture", stop);
  } else {
    btn.addEventListener("click", () => {
      if (!options.disabled) options.onStep();
    });
  }
  return btn;
}

function makePushToTalkBtn(options: {
  disabled: boolean;
  active: boolean;
  onHoldStart: () => void;
  onHoldEnd: () => void;
}): HTMLButtonElement {
  const btn = el(
    "button",
    {
      type: "button",
      class: `wb-btn wb-btn-sm${options.active ? " wb-btn-danger-soft is-active" : ""}`,
      disabled: options.disabled,
      style: "gap:5px;user-select:none;touch-action:none;",
      title: "按住麦克风说话（或按住键盘 V 键），松手即停止发射",
    },
    createIcon(options.active ? "mic" : "mic-off", 13),
    el("span", null, options.active ? "对讲中… 松手停止" : "按住对讲"),
    el("span", { class: "wb-muted wb-mono", style: "font-size:10px;opacity:0.75;" }, "V"),
  ) as HTMLButtonElement;

  let holding = false;
  const stop = () => {
    if (!holding) return;
    holding = false;
    options.onHoldEnd();
  };
  btn.addEventListener("pointerdown", (ev) => {
    if (options.disabled || ev.button !== 0) return;
    ev.preventDefault();
    holding = true;
    try {
      btn.setPointerCapture(ev.pointerId);
    } catch {
      // Ignore environments without pointer capture.
    }
    options.onHoldStart();
  });
  btn.addEventListener("pointerup", stop);
  btn.addEventListener("pointercancel", stop);
  btn.addEventListener("lostpointercapture", stop);
  return btn;
}

function makeSliderRow(options: {
  label: string;
  min: number;
  max: number;
  step?: number;
  value: number;
  unit: string;
  disabled?: boolean;
  onCommit: (value: number) => void;
  onLive?: (value: number) => void;
}): HTMLElement {
  const readout = el(
    "span",
    { class: "wb-mono wb-num", style: "font-size:11.5px;min-width:44px;text-align:right;" },
    `${options.value}${options.unit}`,
  );
  const slider = el("input", {
    type: "range",
    min: String(options.min),
    max: String(options.max),
    step: String(options.step ?? 1),
    value: String(options.value),
    disabled: options.disabled,
    style: "flex:1;min-width:90px;accent-color:var(--wb-accent, #3b82f6);cursor:pointer;",
    "aria-label": options.label,
  }) as HTMLInputElement;

  slider.addEventListener("input", () => {
    const num = Number(slider.value);
    readout.textContent = `${num}${options.unit}`;
    options.onLive?.(num);
  });
  slider.addEventListener("change", () => {
    const num = Number(slider.value);
    readout.textContent = `${num}${options.unit}`;
    options.onCommit(num);
  });

  return el(
    "div",
    { class: "wb-row", style: "gap:8px;align-items:center;" },
    el("span", { class: "wb-muted", style: "font-size:11.5px;min-width:60px;" }, options.label),
    slider,
    readout,
  );
}

function formatPowerText(powerStatus: Record<string, unknown> | null | undefined): string | null {
  if (!powerStatus) return null;
  const pct =
    typeof powerStatus.batteryPercent === "number"
      ? powerStatus.batteryPercent
      : typeof powerStatus.percent === "number"
        ? powerStatus.percent
        : null;
  const charging = powerStatus.charging === true || powerStatus.isCharging === true;
  if (pct === null) return null;
  return `电量 ${Math.round(pct)}%${charging ? " ⚡" : ""}`;
}

function formatWebRtcBadge(state: EmbodiedWebRtcConnectionState, modeActive: boolean): { text: string; cls: string } {
  switch (state) {
    case "connected":
      return { text: "WebRTC 实时连接", cls: "wb-pill-success" };
    case "connecting":
      return { text: "WebRTC 握手中…", cls: "wb-pill-accent" };
    case "failed":
      return { text: "WebRTC 连接失败", cls: "wb-pill-danger" };
    default:
      return modeActive ? { text: "模式已开启", cls: "wb-pill-accent" } : { text: "模式未开启", cls: "" };
  }
}

function buildEmbodiedHudNodes(state: WorkbenchState): HTMLElement[] {
  const embodied = state.embodiedStatus;
  const webrtcState = state.embodiedWebRtcState;
  const isLive = webrtcState === "connected" || webrtcState === "connecting";
  const stats = state.embodiedWebRtcStats;
  const dcOpen = state.embodiedWebRtcDataChannelOpen;
  const hfov = embodied?.camera.hfovDeg ?? state.embodiedSnapshotMeta?.hfovDeg;
  const hfovText = typeof hfov === "number" && Number.isFinite(hfov) ? `HFOV ${hfov.toFixed(1)}°` : null;

  const chips: HTMLElement[] = [];
  if (isLive) {
    const videoLabel = stats?.videoCodec ?? embodied?.webrtc.videoCodec ?? null;
    const audioLabel = stats?.audioCodec ?? embodied?.webrtc.audioCodec ?? "Opus";
    const codecText = [videoLabel ?? "无视频", audioLabel].filter(Boolean).join(" / ");
    chips.push(el("span", { class: "wb-pill wb-mono", style: "font-size:10.5px;" }, codecText));
    if (stats?.width && stats?.height) {
      chips.push(el("span", { class: "wb-pill wb-mono wb-num", style: "font-size:10.5px;" }, `${stats.width}×${stats.height}`));
    }
    if (stats?.fps !== null && stats?.fps !== undefined) {
      chips.push(el("span", { class: "wb-pill wb-mono wb-num", style: "font-size:10.5px;" }, `${stats.fps} fps`));
    }
    if (
      (stats?.videoBitrateKbps !== null && stats?.videoBitrateKbps !== undefined) ||
      (stats?.audioBitrateKbps !== null && stats?.audioBitrateKbps !== undefined)
    ) {
      const totalKbps = (stats?.videoBitrateKbps ?? 0) + (stats?.audioBitrateKbps ?? 0);
      chips.push(el("span", { class: "wb-pill wb-mono wb-num", style: "font-size:10.5px;" }, `${totalKbps} kbps`));
    }
    if (stats?.rttMs !== null && stats?.rttMs !== undefined) {
      chips.push(el("span", { class: "wb-pill wb-mono wb-num", style: "font-size:10.5px;" }, `RTT ${stats.rttMs}ms`));
    }
    if (stats?.packetsLost && stats.packetsLost > 0) {
      chips.push(el("span", { class: "wb-pill wb-pill-danger wb-mono wb-num", style: "font-size:10.5px;" }, `丢包 ${stats.packetsLost}`));
    }
  }
  chips.push(
    el(
      "span",
      {
        class: `wb-pill wb-mono ${dcOpen ? "wb-pill-success" : ""}`,
        style: "font-size:10.5px;",
        title: dcOpen ? "遥操指令正通过无序不可靠 WebRTC DataChannel 传输" : "DataChannel 未就绪，遥操指令自动回退到加密 WebSocket RPC",
      },
      dcOpen ? "DC" : "WS",
    ),
  );
  if (hfovText) {
    chips.push(el("span", { class: "wb-muted wb-mono", style: "font-size:10.5px;" }, hfovText));
  }
  return chips;
}

function formatOverlayMetaText(state: WorkbenchState): string {
  const stats = state.embodiedWebRtcStats;
  return `${state.embodiedFacing === "back" ? "后置" : "前置"} · ${stats?.width ? `${stats.width}×${stats.height}` : `${state.embodiedDimension}p`} · ${stats?.fps ?? state.embodiedFps}fps`;
}

function resolveCliffBadge(state: WorkbenchState): { readonly triggered: boolean; readonly label: string } {
  const cliff = state.embodiedStatus?.body.cliffState;
  const dcTelemetry = state.embodiedWebRtcTelemetry;
  const triggered = dcTelemetry ? dcTelemetry.cliffAny : Boolean(cliff?.anyTriggered);
  const label = triggered
    ? cliff?.anyTriggered
      ? `悬崖告警 (${[
          cliff.flTriggered ? "FL" : "",
          cliff.frTriggered ? "FR" : "",
          cliff.rlTriggered ? "RL" : "",
          cliff.rrTriggered ? "RR" : "",
        ]
          .filter(Boolean)
          .join("/")})`
      : "悬崖告警"
    : cliff || dcTelemetry
      ? "桌面安全"
      : "悬崖未知";
  return { triggered, label };
}

function formatHeadingBadgeText(state: WorkbenchState): string {
  const headingDeg = state.embodiedWebRtcTelemetry?.headingDeg ?? state.embodiedStatus?.motion.headingDeg ?? null;
  return headingDeg !== null && headingDeg !== undefined ? `航向 ${Math.round(headingDeg)}°` : "IMU 待机";
}

export function updateEmbodiedLiveNodes(stage: HTMLElement, state: WorkbenchState): void {
  const hudHost = stage.querySelector<HTMLElement>('[data-embodied-live="hud"]');
  if (hudHost) {
    hudHost.replaceChildren(...buildEmbodiedHudNodes(state));
  }
  const overlayMeta = stage.querySelector<HTMLElement>('[data-embodied-live="overlay-meta"]');
  if (overlayMeta) {
    overlayMeta.textContent = formatOverlayMetaText(state);
  }
  const cliffPill = stage.querySelector<HTMLElement>('[data-embodied-live="cliff"]');
  if (cliffPill) {
    const cliff = resolveCliffBadge(state);
    cliffPill.className = `wb-pill ${cliff.triggered ? "wb-pill-danger" : ""}`;
    cliffPill.textContent = cliff.label;
  }
  const headingPill = stage.querySelector<HTMLElement>('[data-embodied-live="heading"]');
  if (headingPill) {
    headingPill.textContent = formatHeadingBadgeText(state);
  }
}

export function renderEmbodiedView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot;
  if (!snap || snap.status !== "connected") {
    releaseEmbodiedVideo();
    return el(
      "div",
      { class: "wb-empty-center" },
      createIcon("video", 24),
      el("strong", { style: "font-size:14px;" }, "等待手机端连接"),
      el(
        "p",
        { class: "wb-muted", style: "font-size:12px;max-width:380px;line-height:1.5;margin:0;" },
        "配对并连接 Super LOOI 后，可通过原生 WebRTC 实时观看 H.264 画面、双向 Opus 语音对讲，并用低延迟 DataChannel 或 WASD 遥控 LOOI 底座。",
      ),
    );
  }

  const embodied = state.embodiedStatus;
  const modeActive = Boolean(embodied?.modeActive);
  const webrtcState = state.embodiedWebRtcState;
  const isLive = webrtcState === "connected" || webrtcState === "connecting";
  const isConnected = webrtcState === "connected";
  const dcOpen = state.embodiedWebRtcDataChannelOpen;
  const body = embodied?.body;
  const info = state.embodiedServerInfo;
  const busy = state.embodiedLoading;
  const activeDrive = state.embodiedActiveDrive;

  if (!isLive) {
    releaseEmbodiedVideo();
  }

  const cliPath = info?.cliEntryPath ?? "integrations/orca-plugin/bin/super-looi-bridge.mjs";
  const cliSnapCmd = `node "${cliPath}" camera snap --out /tmp/looi.jpg`;

  const videoEl = isLive ? getOrCreateEmbodiedVideo(ctrl, state.embodiedSpeakerMuted) : null;
  const hudChips = buildEmbodiedHudNodes(state);

  const videoViewport = videoEl
    ? el(
        "div",
        { style: "position:relative;border-radius:10px;overflow:hidden;background:#0a0a0c;" },
        videoEl,
        el(
          "div",
          {
            class: "wb-row",
            style:
              "position:absolute;left:8px;top:8px;right:8px;justify-content:space-between;pointer-events:none;gap:6px;flex-wrap:wrap;",
          },
          el(
            "div",
            { class: "wb-row", style: "gap:5px;flex-wrap:wrap;" },
            el(
              "span",
              {
                class: "wb-mono",
                style:
                  "font-size:10.5px;padding:2px 7px;border-radius:999px;background:rgba(10,12,16,0.74);color:#f3f4f6;backdrop-filter:blur(6px);",
              },
              isConnected ? "● LIVE WebRTC" : "◌ 握手中…",
            ),
            ...(state.embodiedTalkbackActive
              ? [
                  el(
                    "span",
                    {
                      class: "wb-mono",
                      style:
                        "font-size:10.5px;padding:2px 7px;border-radius:999px;background:rgba(220,38,38,0.85);color:#fff;",
                    },
                    "● 对讲发射中",
                  ),
                ]
              : []),
          ),
          el(
            "span",
            {
              class: "wb-mono",
              "data-embodied-live": "overlay-meta",
              style:
                "font-size:10.5px;padding:2px 7px;border-radius:999px;background:rgba(10,12,16,0.74);color:#e5e7eb;backdrop-filter:blur(6px);",
            },
            formatOverlayMetaText(state),
          ),
        ),
      )
    : state.embodiedSnapshotDataUrl
      ? el("img", {
          src: state.embodiedSnapshotDataUrl,
          alt: "Super LOOI Camera Snapshot",
          style:
            "width:100%;max-height:420px;object-fit:contain;border-radius:10px;background:#0a0a0c;display:block;",
        })
      : el(
          "div",
          {
            class: "wb-muted",
            style:
              "height:250px;border-radius:10px;border:1px dashed var(--wb-border);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font-size:12px;text-align:center;padding:16px;",
          },
          createIcon("video", 22),
          el(
            "div",
            null,
            modeActive
              ? "远程具身模式已就绪，点击「开启 WebRTC 音视频」或「拍一帧」查看实时画面"
              : "请先在手机端「Orca 桌面联动」设置中开启「远程具身托管模式」",
          ),
          ...(webrtcState === "failed" && state.embodiedWebRtcReason
            ? [el("div", { style: "color:var(--wb-red-fg);font-size:11px;" }, state.embodiedWebRtcReason)]
            : []),
        );

  const facingSelect = el(
    "select",
    {
      class: "wb-btn wb-btn-sm",
      disabled: busy,
      "aria-label": "选择摄像头",
      title: "支持推流中热切换前后摄像头",
    },
    el("option", { value: "front", ...(state.embodiedFacing === "front" ? { selected: "" } : {}) }, "前置"),
    el("option", { value: "back", ...(state.embodiedFacing === "back" ? { selected: "" } : {}) }, "后置"),
  ) as HTMLSelectElement;
  facingSelect.addEventListener("change", () => {
    ctrl.setEmbodiedFacing(facingSelect.value === "back" ? "back" : "front");
  });

  const dimSelect = el(
    "select",
    {
      class: "wb-btn wb-btn-sm",
      disabled: busy,
      "aria-label": "选择分辨率",
      title: "支持推流中热切换分辨率",
    },
    ...([320, 640, 1280] as readonly EmbodiedCameraDimension[]).map((dim) =>
      el(
        "option",
        { value: String(dim), ...(state.embodiedDimension === dim ? { selected: "" } : {}) },
        dim === 1280 ? "1280p 高清" : `${dim}p`,
      ),
    ),
  ) as HTMLSelectElement;
  dimSelect.addEventListener("change", () => {
    const val = Number(dimSelect.value);
    ctrl.setEmbodiedDimension(val === 320 || val === 640 ? val : 1280);
  });

  const fpsSelect = el(
    "select",
    {
      class: "wb-btn wb-btn-sm",
      disabled: busy,
      "aria-label": "选择帧率",
      title: "支持推流中热切换目标帧率",
    },
    ...[15, 30, 60].map((fps) =>
      el("option", { value: String(fps), ...(state.embodiedFps === fps ? { selected: "" } : {}) }, `${fps} FPS`),
    ),
  ) as HTMLSelectElement;
  fpsSelect.addEventListener("change", () => {
    ctrl.setEmbodiedFps(Number(fpsSelect.value) || 30);
  });

  const downloadSnapBtn = state.embodiedSnapshotDataUrl
    ? makeBtn({
        label: "下载快照",
        icon: "download",
        size: "sm",
        onClick: () => {
          const a = document.createElement("a");
          a.href = state.embodiedSnapshotDataUrl!;
          a.download = `super-looi-${state.embodiedFacing}-${Date.now()}.jpg`;
          a.click();
        },
      })
    : null;

  const badge = formatWebRtcBadge(webrtcState, modeActive);

  const audioBar = el(
    "div",
    {
      class: "wb-row",
      style:
        "justify-content:space-between;flex-wrap:wrap;gap:8px;padding-top:8px;border-top:1px solid var(--wb-border);",
    },
    el(
      "div",
      { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
      makeBtn({
        label: state.embodiedSpeakerMuted ? "现场声音：静音" : "听 LOOI 声音",
        icon: state.embodiedSpeakerMuted ? "volume-x" : "volume",
        variant: state.embodiedSpeakerMuted ? "ghost" : "subtle",
        size: "sm",
        active: isConnected && !state.embodiedSpeakerMuted,
        disabled: !isLive,
        title: "切换播放手机麦克风采集的 LOOI 现场声音",
        onClick: () => ctrl.toggleSpeakerMuted(),
      }),
      makePushToTalkBtn({
        disabled: !isConnected || state.embodiedTalkbackMode === "toggle",
        active: state.embodiedTalkbackMode === "ptt" && state.embodiedTalkbackActive,
        onHoldStart: () => void ctrl.startPushToTalk(),
        onHoldEnd: () => void ctrl.stopPushToTalk(),
      }),
      makeBtn({
        label: state.embodiedTalkbackMode === "toggle" && state.embodiedTalkbackActive ? "持续对讲：开" : "持续对讲",
        icon: state.embodiedTalkbackMode === "toggle" && state.embodiedTalkbackActive ? "mic" : "mic-off",
        variant: state.embodiedTalkbackMode === "toggle" && state.embodiedTalkbackActive ? "danger-soft" : "default",
        size: "sm",
        active: state.embodiedTalkbackMode === "toggle" && state.embodiedTalkbackActive,
        disabled: !isConnected,
        title: "开启或关闭持续双向语音对讲（无需重新协商 SDP）",
        onClick: () => void ctrl.toggleContinuousTalkback(),
      }),
    ),
    el(
      "div",
      { class: "wb-row", "data-embodied-live": "hud", style: "gap:5px;flex-wrap:wrap;" },
      ...hudChips,
    ),
  );

  const audioErrorBanner = state.embodiedAudioError
    ? el(
        "div",
        {
          class: "wb-empty-inline",
          style:
            "padding:8px 10px;color:var(--wb-red-fg);background:var(--wb-red-bg);border-color:color-mix(in srgb,var(--wb-red) 30%,transparent);font-size:11.5px;",
        },
        el("span", null, state.embodiedAudioError),
      )
    : null;

  const cameraCard = el(
    "section",
    { class: "wb-panel-box", style: "padding:14px;display:flex;flex-direction:column;gap:12px;" },
    el(
      "div",
      { class: "wb-row", style: "justify-content:space-between;flex-wrap:wrap;gap:8px;" },
      el(
        "div",
        { class: "wb-row", style: "gap:8px;flex-wrap:wrap;" },
        el("strong", { style: "font-size:13px;" }, "WebRTC 实时视听"),
        el("span", { class: `wb-pill ${badge.cls}` }, badge.text),
      ),
      el(
        "div",
        { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
        facingSelect,
        dimSelect,
        fpsSelect,
        isLive
          ? makeBtn({
              label: "断开音视频",
              icon: "pause",
              size: "sm",
              disabled: busy,
              onClick: () => void ctrl.stopWebRtcStream(),
            })
          : makeBtn({
              label: "开启 WebRTC",
              icon: "play",
              variant: "primary",
              size: "sm",
              disabled: busy || !modeActive,
              onClick: () => void ctrl.startWebRtcStream(),
            }),
        makeBtn({
          label: "拍一帧",
          icon: "eye",
          size: "sm",
          disabled: busy || !modeActive,
          onClick: () => void ctrl.captureCameraSnapshot(),
        }),
        downloadSnapBtn,
      ),
    ),
    videoViewport,
    audioBar,
    audioErrorBanner,
  );

  const controlsDisabled = !modeActive;
  const speed = state.embodiedDriveSpeed;
  const turn = state.embodiedTurnSpeed;
  const stepMs = state.embodiedStepMs;
  const mode = state.embodiedControlMode;

  const isVec = (s: number, t: number) =>
    Boolean(activeDrive && Math.sign(activeDrive.speed) === Math.sign(s) && Math.sign(activeDrive.turn) === Math.sign(t));

  const movePad = el(
    "div",
    { style: "display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;" },
    makeDrivePadBtn({
      label: "↖ 左前",
      disabled: controlsDisabled,
      active: isVec(1, 1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(speed, Math.round(turn * 0.7)),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed, turn: Math.round(turn * 0.7), durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↑ 前进",
      kbd: "W",
      disabled: controlsDisabled,
      active: isVec(1, 0),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(speed, 0),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed, turn: 0, durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↗ 右前",
      disabled: controlsDisabled,
      active: isVec(1, -1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(speed, -Math.round(turn * 0.7)),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed, turn: -Math.round(turn * 0.7), durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↺ 左转",
      kbd: "A",
      disabled: controlsDisabled,
      active: isVec(0, 1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(0, turn),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed: 0, turn, durationMs: stepMs }),
    }),
    makeBtn({
      label: "急停 Space",
      variant: "danger-soft",
      size: "sm",
      onClick: () => void ctrl.stopBody(),
    }),
    makeDrivePadBtn({
      label: "↻ 右转",
      kbd: "D",
      disabled: controlsDisabled,
      active: isVec(0, -1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(0, -turn),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed: 0, turn: -turn, durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↙ 左后",
      disabled: controlsDisabled,
      active: isVec(-1, 1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(-speed, Math.round(turn * 0.7)),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed: -speed, turn: Math.round(turn * 0.7), durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↓ 后退",
      kbd: "S",
      disabled: controlsDisabled,
      active: isVec(-1, 0),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(-speed, 0),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed: -speed, turn: 0, durationMs: stepMs }),
    }),
    makeDrivePadBtn({
      label: "↘ 右后",
      disabled: controlsDisabled,
      active: isVec(-1, -1),
      mode,
      onHoldStart: () => ctrl.startHoldDrive(-speed, -Math.round(turn * 0.7)),
      onHoldEnd: () => void ctrl.stopHoldDrive(),
      onStep: () => void ctrl.sendBodyPulse({ action: "move", speed: -speed, turn: -Math.round(turn * 0.7), durationMs: stepMs }),
    }),
  );

  const headDeg = Math.max(0, Math.min(90, Math.round(body?.headDegrees ?? 45)));
  const lightBrightness = Math.max(0, Math.min(100, Math.round(body?.lightBrightness ?? (body?.lightOn ? 100 : 0))));

  const headSlider = makeSliderRow({
    label: "抬头角度",
    min: 0,
    max: 90,
    step: 1,
    value: headDeg,
    unit: "°",
    disabled: controlsDisabled || busy,
    onCommit: (deg) => void ctrl.sendBodyPulse({ action: "head_set", headDegrees: deg }),
  });

  const lightSlider = makeSliderRow({
    label: "补光亮度",
    min: 0,
    max: 100,
    step: 5,
    value: lightBrightness,
    unit: "%",
    disabled: controlsDisabled || busy,
    onCommit: (val) =>
      void ctrl.sendBodyPulse(val <= 0 ? { action: "light_off" } : { action: "light_set", brightness: val }),
  });

  const headQuickBar = el(
    "div",
    { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
    makeBtn({
      label: "抬头 +5° (Q)",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.sendBodyPulse({ action: "head_set", headDegrees: Math.min(90, headDeg + 5) }),
    }),
    makeBtn({
      label: "平视",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.sendBodyPulse({ action: "head_center" }),
    }),
    makeBtn({
      label: "低头 -5° (E)",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.sendBodyPulse({ action: "head_set", headDegrees: Math.max(0, headDeg - 5) }),
    }),
    makeBtn({
      label: body?.lightOn ? "关灯 (L)" : "开灯 (L)",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.sendBodyPulse({ action: body?.lightOn ? "light_off" : "light_on" }),
    }),
  );

  const speedSliders = el(
    "div",
    { style: "display:flex;flex-direction:column;gap:6px;padding-top:4px;border-top:1px solid var(--wb-border);" },
    makeSliderRow({
      label: "线速度",
      min: 15,
      max: 127,
      step: 1,
      value: speed,
      unit: "",
      onCommit: (v) => ctrl.setEmbodiedDriveSpeed(v),
    }),
    makeSliderRow({
      label: "转向速度",
      min: 15,
      max: 127,
      step: 1,
      value: turn,
      unit: "",
      onCommit: (v) => ctrl.setEmbodiedTurnSpeed(v),
    }),
    ...(mode === "step"
      ? [
          makeSliderRow({
            label: "单步时长",
            min: 100,
            max: 2000,
            step: 50,
            value: stepMs,
            unit: "ms",
            onCommit: (v) => ctrl.setEmbodiedStepMs(v),
          }),
        ]
      : []),
  );

  const cliffBadge = resolveCliffBadge(state);
  const powerLabel = formatPowerText(body?.powerStatus);

  const telemetryLine = el(
    "div",
    { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
    el(
      "span",
      { class: `wb-pill ${body?.connected ? "wb-pill-success" : ""}` },
      body?.connected ? (body.simulation ? "底座已连 (模拟)" : body.isDocked ? "底座已吸合" : "底座已连接") : "底座未连接",
    ),
    ...(powerLabel ? [el("span", { class: "wb-pill wb-num" }, powerLabel)] : []),
    el(
      "span",
      { class: `wb-pill ${cliffBadge.triggered ? "wb-pill-danger" : ""}`, "data-embodied-live": "cliff" },
      cliffBadge.label,
    ),
    el(
      "span",
      { class: "wb-pill wb-num", "data-embodied-live": "heading" },
      formatHeadingBadgeText(state),
    ),
    ...(activeDrive
      ? [
          el(
            "span",
            { class: "wb-pill wb-pill-accent wb-mono" },
            `${dcOpen ? "DC" : "WS"} 伺服 ${activeDrive.speed},${activeDrive.turn}`,
          ),
        ]
      : []),
  );

  const telemetryActions = el(
    "div",
    { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
    makeBtn({
      label: "读取电量",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.readBodyPower(),
    }),
    makeBtn({
      label: "航向归零",
      size: "sm",
      disabled: controlsDisabled || busy,
      onClick: () => void ctrl.resetMotionHeading(0),
    }),
    makeBtn({
      label: state.embodiedKeyboardEnabled ? "键盘驾驶：开" : "键盘驾驶：关",
      variant: state.embodiedKeyboardEnabled ? "subtle" : "ghost",
      size: "sm",
      active: state.embodiedKeyboardEnabled,
      onClick: () => ctrl.setEmbodiedKeyboardEnabled(!state.embodiedKeyboardEnabled),
    }),
  );

  const controlCard = el(
    "section",
    { class: "wb-panel-box", style: "padding:14px;display:flex;flex-direction:column;gap:12px;" },
    el(
      "div",
      { class: "wb-row", style: "justify-content:space-between;flex-wrap:wrap;gap:8px;" },
      el("strong", { style: "font-size:13px;" }, "LOOI 底座遥操台"),
      makeSegmented<"hold" | "step">({
        items: [
          { id: "hold", label: "按住连续开" },
          { id: "step", label: "点动微步" },
        ],
        activeId: mode,
        onSelect: (next) => ctrl.setEmbodiedControlMode(next),
      }),
    ),
    telemetryLine,
    telemetryActions,
    movePad,
    el(
      "div",
      { class: "wb-muted", style: "font-size:11px;" },
      mode === "hold"
        ? "按住按钮或键盘 WASD / 方向键连续驱动（WebRTC 就绪时走无序 DataChannel，否则自动回退 WS；Space 急停，V 按住对讲）。"
        : "每次点击执行固定时长微步并自动刹车，适合精细微调机位。",
    ),
    speedSliders,
    el(
      "div",
      { style: "display:flex;flex-direction:column;gap:8px;padding-top:6px;border-top:1px solid var(--wb-border);" },
      headSlider,
      headQuickBar,
      lightSlider,
    ),
  );

  const cliCard = el(
    "section",
    { class: "wb-panel-box", style: "padding:14px;display:flex;flex-direction:column;gap:10px;" },
    el("strong", { style: "font-size:13px;" }, "Codex / 本地脚本 CLI 接入"),
    el(
      "div",
      { class: "wb-muted", style: "font-size:12px;line-height:1.5;" },
      "通过本地 CLI 直接抓拍高清快照（JPEG）、查看具身与 WebRTC 状态并驱动 LOOI 底座：",
    ),
    el(
      "div",
      {
        class: "wb-mono",
        style:
          "font-size:11px;padding:8px 10px;border-radius:8px;border:1px solid var(--wb-border);overflow-x:auto;white-space:nowrap;",
      },
      cliSnapCmd,
    ),
    el(
      "div",
      { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
      makeBtn({
        label: state.copiedKey === "cli-cmd" ? "已复制 CLI 抓拍命令" : "复制 CLI 抓拍命令",
        icon: state.copiedKey === "cli-cmd" ? "check" : "copy",
        size: "sm",
        onClick: () => {
          void copyTextToClipboard(cliSnapCmd).then((ok) => {
            if (ok) ctrl.markCopiedKey("cli-cmd");
          });
        },
      }),
    ),
  );

  const isSidebar = state.surface === "sidebar";
  return el(
    "div",
    {
      class: isSidebar ? "sb-scroll" : "wb-stage-scroll",
      "data-scroll-key": "embodied-main",
      style: "padding:14px;display:flex;flex-direction:column;gap:12px;",
    },
    el(
      "div",
      {
        class: isSidebar ? "wb-embodied-stack" : "wb-embodied-grid",
      },
      el("div", { class: "wb-embodied-col" }, cameraCard, cliCard),
      controlCard,
    ),
  );
}
