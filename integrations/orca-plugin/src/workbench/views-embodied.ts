import type { EmbodiedCameraDimension } from "../generated/protocol.js";
import { copyTextToClipboard, el } from "./dom.ts";
import { createIcon } from "./icons.ts";
import type { WorkbenchController, WorkbenchState } from "./sync.ts";
import { makeBtn, makeSegmented } from "./ui-helpers.ts";

let retainedStreamSrc: string | null = null;
let retainedStreamImg: HTMLImageElement | null = null;

export function releaseEmbodiedStreamImg(): void {
  if (retainedStreamImg) {
    retainedStreamImg.src = "";
    retainedStreamImg = null;
  }
  retainedStreamSrc = null;
}

function getOrCreateStreamImg(src: string): HTMLImageElement {
  if (retainedStreamImg && retainedStreamSrc === src) {
    return retainedStreamImg;
  }
  releaseEmbodiedStreamImg();
  const img = el("img", {
    src,
    alt: "Super LOOI Live Camera Stream",
    style:
      "width:100%;max-height:380px;object-fit:contain;border-radius:10px;background:#0a0a0c;display:block;",
  }) as HTMLImageElement;
  retainedStreamImg = img;
  retainedStreamSrc = src;
  return img;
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
  const readout = el("span", { class: "wb-mono wb-num", style: "font-size:11.5px;min-width:44px;text-align:right;" }, `${options.value}${options.unit}`);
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

export function renderEmbodiedView(state: WorkbenchState, ctrl: WorkbenchController): HTMLElement {
  const snap = state.snapshot;
  if (!snap || snap.status !== "connected") {
    releaseEmbodiedStreamImg();
    return el(
      "div",
      { class: "wb-empty-center" },
      createIcon("eye", 24),
      el("strong", { style: "font-size:14px;" }, "等待手机端连接"),
      el(
        "p",
        { class: "wb-muted", style: "font-size:12px;max-width:380px;line-height:1.5;margin:0;" },
        "配对并连接 Super LOOI 后，可在此实时预览手机摄像头、按住或用 WASD 遥控 LOOI 底座，并通过 CLI 接入 Codex 或机械臂脚本。",
      ),
    );
  }

  const embodied = state.embodiedStatus;
  const modeActive = Boolean(embodied?.modeActive);
  const streaming = Boolean(embodied?.camera.active);
  const body = embodied?.body;
  const motion = embodied?.motion;
  const info = state.embodiedServerInfo;
  const busy = state.embodiedLoading;
  const activeDrive = state.embodiedActiveDrive;

  const streamBase = info?.cameraStreamUrl;
  const streamSrc =
    streaming && streamBase
      ? `${streamBase}${streamBase.includes("?") ? "&" : "?"}n=${state.embodiedStreamNonce}`
      : null;

  if (!streamSrc) {
    releaseEmbodiedStreamImg();
  }

  const cliPath = info?.cliEntryPath ?? "integrations/orca-plugin/bin/super-looi-bridge.mjs";
  const cliSnapCmd = `node "${cliPath}" camera snap --out /tmp/looi.jpg`;

  const videoFrame = streamSrc
    ? getOrCreateStreamImg(streamSrc)
    : state.embodiedSnapshotDataUrl
      ? el("img", {
          src: state.embodiedSnapshotDataUrl,
          alt: "Super LOOI Camera Snapshot",
          style:
            "width:100%;max-height:380px;object-fit:contain;border-radius:10px;background:#0a0a0c;display:block;",
        })
      : el(
          "div",
          {
            class: "wb-muted",
            style:
              "height:250px;border-radius:10px;border:1px dashed var(--wb-border);display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;font-size:12px;text-align:center;padding:16px;",
          },
          createIcon("eye", 22),
          el(
            "div",
            null,
            modeActive
              ? "远程具身模式已就绪，点击「开启直播流」或「拍一帧」查看实时画面"
              : "请先在手机端「Orca 桌面联动」设置中开启「远程具身托管模式」",
          ),
        );

  const facingSelect = el(
    "select",
    {
      class: "wb-btn wb-btn-sm",
      disabled: busy || streaming,
      "aria-label": "选择摄像头",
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
      disabled: busy || streaming,
      "aria-label": "选择分辨率",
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
    ctrl.setEmbodiedDimension(val === 320 || val === 1280 ? val : 640);
  });

  const fpsSelect = el(
    "select",
    {
      class: "wb-btn wb-btn-sm",
      disabled: busy || streaming,
      "aria-label": "选择帧率",
    },
    ...[2, 5, 10, 15].map((fps) =>
      el("option", { value: String(fps), ...(state.embodiedFps === fps ? { selected: "" } : {}) }, `${fps} FPS`),
    ),
  ) as HTMLSelectElement;
  fpsSelect.addEventListener("change", () => {
    ctrl.setEmbodiedFps(Number(fpsSelect.value) || 5);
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

  const camMetaParts: string[] = [];
  if (streaming) {
    camMetaParts.push(
      `${embodied?.camera.facing === "back" ? "后置" : "前置"} ${embodied?.camera.maxDimension ?? state.embodiedDimension}p @ ${embodied?.camera.maxFps ?? state.embodiedFps}fps`,
    );
  } else if (state.embodiedSnapshotMeta) {
    camMetaParts.push(
      `快照 #${state.embodiedSnapshotMeta.seq} · ${state.embodiedSnapshotMeta.width}×${state.embodiedSnapshotMeta.height}`,
    );
  }
  const hfov = embodied?.camera.hfovDeg ?? state.embodiedSnapshotMeta?.hfovDeg;
  if (typeof hfov === "number" && Number.isFinite(hfov)) {
    camMetaParts.push(`HFOV ${hfov.toFixed(1)}°`);
  }

  const cameraCard = el(
    "section",
    { class: "wb-panel-box", style: "padding:14px;display:flex;flex-direction:column;gap:12px;" },
    el(
      "div",
      { class: "wb-row", style: "justify-content:space-between;flex-wrap:wrap;gap:8px;" },
      el(
        "div",
        { class: "wb-row", style: "gap:8px;flex-wrap:wrap;" },
        el("strong", { style: "font-size:13px;" }, "实时视觉观测"),
        el(
          "span",
          { class: `wb-pill ${streaming ? "wb-pill-success" : modeActive ? "wb-pill-accent" : ""}` },
          streaming ? "推流中" : modeActive ? "模式已开启" : "模式未开启",
        ),
        ...(camMetaParts.length > 0
          ? [el("span", { class: "wb-muted wb-mono", style: "font-size:11px;" }, camMetaParts.join(" · "))]
          : []),
      ),
      el(
        "div",
        { class: "wb-row", style: "gap:6px;flex-wrap:wrap;" },
        facingSelect,
        dimSelect,
        fpsSelect,
        streaming
          ? makeBtn({
              label: "停止推流",
              icon: "pause",
              size: "sm",
              disabled: busy,
              onClick: () => void ctrl.stopCameraStream(),
            })
          : makeBtn({
              label: "开启直播流",
              icon: "play",
              variant: "primary",
              size: "sm",
              disabled: busy || !modeActive,
              onClick: () => void ctrl.startCameraStream(),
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
    videoFrame,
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

  const cliff = body?.cliffState;
  const cliffLabel = cliff
    ? cliff.anyTriggered
      ? `悬崖告警 (${[
          cliff.flTriggered ? "FL" : "",
          cliff.frTriggered ? "FR" : "",
          cliff.rlTriggered ? "RL" : "",
          cliff.rrTriggered ? "RR" : "",
        ]
          .filter(Boolean)
          .join("/")})`
      : "桌面安全"
    : "悬崖未知";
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
      { class: `wb-pill ${cliff?.anyTriggered ? "wb-pill-danger" : ""}` },
      cliffLabel,
    ),
    el(
      "span",
      { class: "wb-pill wb-num" },
      motion?.headingDeg !== null && motion?.headingDeg !== undefined
        ? `航向 ${Math.round(motion.headingDeg)}°`
        : "IMU 待机",
    ),
    ...(activeDrive
      ? [
          el(
            "span",
            { class: "wb-pill wb-pill-accent wb-mono" },
            `伺服 ${activeDrive.speed},${activeDrive.turn}`,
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
        ? "按住按钮或键盘 WASD / 方向键连续驱动（支持斜向组合键，松手或失焦自动刹停，Space 急停）。"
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
      "通过本地 CLI 直接抓取摄像头画面、开启 MJPEG 实时流（供 OpenCV / 机械臂脚本读取）并控制 LOOI 底座：",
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
      ...(streamBase
        ? [
            makeBtn({
              label: state.copiedKey === "mjpeg-url" ? "已复制 MJPEG 流地址" : "复制 MJPEG 流 URL",
              icon: state.copiedKey === "mjpeg-url" ? "check" : "copy",
              size: "sm",
              onClick: () => {
                void copyTextToClipboard(streamBase).then((ok) => {
                  if (ok) ctrl.markCopiedKey("mjpeg-url");
                });
              },
            }),
          ]
        : []),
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
        style: isSidebar
          ? "display:flex;flex-direction:column;gap:12px;"
          : "display:grid;grid-template-columns:minmax(0,1.25fr) minmax(330px,0.95fr);gap:12px;align-items:start;",
      },
      el("div", { style: "display:flex;flex-direction:column;gap:12px;" }, cameraCard, cliCard),
      controlCard,
    ),
  );
}
