import { signal, windowSize } from "nsh";
import { t } from "../../i18n";
import type { createAppStore } from "../../store";
import type {
  ChoiceControlPrimitive,
  RangeControlPrimitive,
  ToggleControlPrimitive,
} from "@super-looi/home-devices";
import type {
  ApplianceActionTrigger,
  HomeAppliance,
  HomeRoomSection,
  ModeBarCapability,
  TileSpan,
} from "../../generated/looi-ui-shared.js";
import {
  BASE_ROW_HEIGHT, formatSpanDims, GRID_GAP, HOME_REGIONS,
  isCameraStreamLive, parseSpanDims, resolveActionIconName, shortRoomLabel,
} from "./home-layout-helpers";
import { createHomeInteractionState } from "./home-interaction-state";

export {
  BASE_ROW_HEIGHT, formatSpanDims, GRID_GAP, HOME_REGIONS,
  isCameraStreamLive, parseSpanDims, resolveActionIconName, shortRoomLabel,
};

export function createHomeController(store: ReturnType<typeof createAppStore>) {
  const movingApplianceId = signal<string | null>(null);
  const openRoomMenu = signal<string | null>(null);
  const expandedProgramsId = signal<string | null>(null);
  const canvasWidth = signal<number>(0);
  const resizePreview = signal<{
    applianceId: string;
    targetSpan: TileSpan;
  } | null>(null);
  const reorderPreview = signal<{
    roomId: string;
    appliances: HomeAppliance[];
  } | null>(null);

  let activeResizeGesture: {
    applianceId: string;
    startX: number;
    startY: number;
    initialCols: 1 | 2;
    initialRows: 1 | 2;
    currentCols: 1 | 2;
    currentRows: 1 | 2;
    mode: "right" | "bottom" | "corner";
    didDrag: boolean;
  } | null = null;

  let activeCardDragGesture: {
    roomName: string;
    applianceId: string;
    startX: number;
    startY: number;
    didDrag: boolean;
  } | null = null;

  let lastResizeTouchEndMs = 0;
  const {
    busyActions,
    readSlider,
    setSliderDraft,
    commitSliderDraft,
    isActionBusy,
  } = createHomeInteractionState();

  const dashboard = (): ReturnType<ReturnType<typeof createAppStore>["homeDashboard"]> =>
    typeof store.homeDashboard === "function"
      ? store.homeDashboard()
      : {
          homeName: t("homeMyHome"),
          totalAppliances: 0,
          activeAppliances: 0,
          rooms: [],
          allAppliances: [],
        };

  const selectedRoomName = (): string =>
    typeof store.homeSelectedRoom === "function" ? store.homeSelectedRoom() : "all";

  const editingRoomName = (): string | null => {
    if (typeof store.homeLayoutEditing !== "function") return null;
    const raw: unknown = store.homeLayoutEditing();
    if (typeof raw === "string" && raw.length > 0) return raw;
    if (raw === true) return dashboard().rooms[0]?.name ?? null;
    return null;
  };

  const isRoomEditing = (roomName: string): boolean => editingRoomName() === roomName;
  const overviewCollapsed = () => store.homeOverviewCollapsed();
  const isWide = () => windowSize().width >= 600;

  const usableCanvasWidth = () => {
    const measured = canvasWidth();
    if (measured > 0) return Math.max(208, measured - 28);
    const winW = windowSize().width;
    const sidebarAllowance = isWide() ? (overviewCollapsed() ? 56 : 196) : 0;
    return Math.max(208, winW - sidebarAllowance - 48);
  };

  const gridColumns = () => {
    const usable = usableCanvasWidth();
    if (isWide()) return Math.max(2, Math.floor((usable + GRID_GAP) / (164 + GRID_GAP)));
    return Math.max(1, Math.floor((usable + GRID_GAP) / (180 + GRID_GAP)));
  };

  const singleColumnWidth = () => {
    const cols = gridColumns();
    return Math.max(160, (usableCanvasWidth() - (cols - 1) * GRID_GAP) / cols);
  };

  const togglePower = (entityId: string, domain: string, currentOn: boolean) => {
    void store.controlHomeAppliance({
      entity_id: entityId,
      domain,
      service: currentOn ? "turn_off" : "turn_on",
      service_data: {},
    });
  };

  const triggerAction = (trigger: ApplianceActionTrigger) => {
    if (busyActions()[trigger.id]) return;
    busyActions.update((prev) => ({ ...prev, [trigger.id]: true }));
    void store
      .controlHomeAppliance({
        entity_id: trigger.entityId,
        domain: trigger.domain,
        service: trigger.service,
        service_data: trigger.serviceData ?? {},
      })
      .finally(() => {
        busyActions.update((prev) => {
          const next = { ...prev };
          delete next[trigger.id];
          return next;
        });
      });
  };

  const selectMode = (modeCap: ModeBarCapability, nextOption: string) => {
    const payloadValue =
      modeCap.parameterKey === "percentage" || modeCap.service === "set_percentage"
        ? Number(nextOption)
        : nextOption;
    void store.controlHomeAppliance({
      entity_id: modeCap.entityId,
      domain: modeCap.domain,
      service: modeCap.service,
      service_data: { [modeCap.parameterKey]: payloadValue },
    });
  };

  const adjustThermostat = (
    entityId: string,
    domain: string,
    nextTemp: number,
    min: number,
    max: number,
    step: number,
  ) => {
    const clamped = Math.max(min, Math.min(max, Math.round(nextTemp / step) * step));
    if (domain === "climate") {
      void store.controlHomeAppliance({
        entity_id: entityId,
        domain: "climate",
        service: "set_temperature",
        service_data: { temperature: clamped },
      });
    } else if (domain === "number") {
      void store.controlHomeAppliance({
        entity_id: entityId,
        domain: "number",
        service: "set_value",
        service_data: { value: clamped },
      });
    }
  };

  const setLightBrightness = (entityId: string, percent: number) => {
    const clampedPct = Math.max(1, Math.min(100, Math.round(percent)));
    const brightnessByte = Math.max(1, Math.min(255, Math.round((clampedPct / 100) * 255)));
    void store.controlHomeAppliance({
      entity_id: entityId,
      domain: "light",
      service: "turn_on",
      service_data: { brightness: brightnessByte },
    });
  };

  const setLightColorTemp = (entityId: string, kelvin: number) => {
    void store.controlHomeAppliance({
      entity_id: entityId,
      domain: "light",
      service: "turn_on",
      service_data: { color_temp_kelvin: Math.round(kelvin) },
    });
  };

  const setApplianceSpan = (appliance: HomeAppliance, nextSpan: TileSpan) => {
    void store.setHomeApplianceLayout(appliance.id, { span: nextSpan });
  };

  const dispatchTogglePrimitive = (ctrl: ToggleControlPrimitive) => {
    const service = ctrl.isOn ? (ctrl.serviceOff ?? "turn_off") : (ctrl.serviceOn ?? "turn_on");
    const serviceData = (ctrl.isOn ? ctrl.serviceDataOff : ctrl.serviceDataOn) ?? {};
    if (
      (service === "turn_on" || service === "turn_off") &&
      Object.keys(serviceData).length === 0
    ) {
      togglePower(ctrl.entityId, ctrl.domain, ctrl.isOn);
      return;
    }
    void store.controlHomeAppliance({
      entity_id: ctrl.entityId,
      domain: ctrl.domain,
      service,
      service_data: serviceData,
    });
  };

  const dispatchChoicePrimitive = (ctrl: ChoiceControlPrimitive, nextOption: string) => {
    const payloadValue =
      ctrl.parameterKey === "percentage" || ctrl.service === "set_percentage"
        ? Number(nextOption)
        : nextOption;
    void store.controlHomeAppliance({
      entity_id: ctrl.entityId,
      domain: ctrl.domain,
      service: ctrl.service,
      service_data: { [ctrl.parameterKey]: payloadValue },
    });
  };

  const dispatchRangePrimitive = (ctrl: RangeControlPrimitive, rawValue: number) => {
    const step = ctrl.step > 0 ? ctrl.step : 1;
    const clamped = Math.max(ctrl.min, Math.min(ctrl.max, Math.round(rawValue / step) * step));
    if (
      (ctrl.id === "brightness" || ctrl.parameterKey === "brightness_pct") &&
      ctrl.domain === "light"
    ) {
      setLightBrightness(ctrl.entityId, clamped);
      return;
    }
    if (
      (ctrl.id === "color_temp" || ctrl.parameterKey === "color_temp_kelvin") &&
      ctrl.domain === "light"
    ) {
      setLightColorTemp(ctrl.entityId, clamped);
      return;
    }
    void store.controlHomeAppliance({
      entity_id: ctrl.entityId,
      domain: ctrl.domain,
      service: ctrl.service,
      service_data: { [ctrl.parameterKey]: clamped },
    });
  };

  const enterLayoutEditWithCard = (roomName: string, applianceId: string) => {
    store.setHomeInspectedApplianceId(null);
    openRoomMenu.set(null);
    store.setHomeLayoutEditing(roomName);
    movingApplianceId.set(applianceId);
  };

  const handleCardPressInEditMode = (room: HomeRoomSection, targetId: string) => {
    const liveRoom = dashboard().rooms.find((r) => r.id === room.id) ?? room;
    const currentMoving = movingApplianceId();
    if (!currentMoving) {
      movingApplianceId.set(targetId);
      return;
    }
    if (currentMoving === targetId) {
      movingApplianceId.set(null);
      return;
    }
    const idxA = liveRoom.appliances.findIndex((a) => a.id === currentMoving);
    const idxB = liveRoom.appliances.findIndex((a) => a.id === targetId);
    if (idxA < 0 || idxB < 0) {
      movingApplianceId.set(targetId);
      return;
    }
    const nextList = [...liveRoom.appliances];
    const temp = nextList[idxA]!;
    nextList[idxA] = nextList[idxB]!;
    nextList[idxB] = temp;
    movingApplianceId.set(null);
    void store.reorderHomeAppliances(
      nextList.map((item, idx) => ({ id: item.id, order: (idx + 1) * 10 })),
    );
  };

  const previewApplianceOrder = (room: HomeRoomSection, appliance: HomeAppliance, delta: number) => {
    if (delta === 0) return;
    const currentPreview = reorderPreview();
    const baseList =
      currentPreview && currentPreview.roomId === room.id
        ? currentPreview.appliances
        : (dashboard().rooms.find((r) => r.id === room.id) ?? room).appliances;
    const idx = baseList.findIndex((a) => a.id === appliance.id);
    if (idx < 0) return;
    const targetIdx = Math.max(0, Math.min(baseList.length - 1, idx + delta));
    if (targetIdx === idx) return;
    const nextList = [...baseList];
    const [moved] = nextList.splice(idx, 1);
    if (!moved) return;
    nextList.splice(targetIdx, 0, moved);
    reorderPreview.set({ roomId: room.id, appliances: nextList });
  };

  const commitApplianceOrderPreview = (roomId: string) => {
    const currentPreview = reorderPreview();
    if (!currentPreview || currentPreview.roomId !== roomId) {
      reorderPreview.set(null);
      return;
    }
    void store.reorderHomeAppliances(
      currentPreview.appliances.map((item, i) => ({ id: item.id, order: (i + 1) * 10 })),
    );
    reorderPreview.set(null);
  };

  const startCardDrag = (roomName: string, applianceId: string, pageX: number, pageY: number) => {
    activeCardDragGesture = { roomName, applianceId, startX: pageX, startY: pageY, didDrag: false };
  };

  const moveCardDrag = (room: HomeRoomSection, appliance: HomeAppliance, pageX: number, pageY: number) => {
    if (!activeCardDragGesture || activeCardDragGesture.applianceId !== appliance.id) return;
    const dx = pageX - activeCardDragGesture.startX;
    const dy = pageY - activeCardDragGesture.startY;
    if (Math.abs(dx) > 56 || Math.abs(dy) > 56) {
      activeCardDragGesture.didDrag = true;
      activeCardDragGesture.startX = pageX;
      activeCardDragGesture.startY = pageY;
      const cols = gridColumns();
      const delta =
        Math.abs(dy) > Math.abs(dx) ? (dy > 0 ? cols : -cols) : dx > 0 ? 1 : -1;
      previewApplianceOrder(room, appliance, delta);
    }
  };

  const endCardDrag = (roomId: string) => {
    commitApplianceOrderPreview(roomId);
    activeCardDragGesture = null;
  };

  const startResizeGesture = (
    appliance: HomeAppliance,
    mode: "right" | "bottom" | "corner",
    x: number,
    y: number,
  ) => {
    const dims = parseSpanDims(appliance.span);
    activeResizeGesture = {
      applianceId: appliance.id,
      startX: x,
      startY: y,
      initialCols: dims.cols,
      initialRows: dims.rows,
      currentCols: dims.cols,
      currentRows: dims.rows,
      mode,
      didDrag: false,
    };
    resizePreview.set({ applianceId: appliance.id, targetSpan: appliance.span });
  };

  const updateResizeGesture = (appliance: HomeAppliance, x: number, y: number) => {
    if (!activeResizeGesture || activeResizeGesture.applianceId !== appliance.id) return;
    const dx = x - activeResizeGesture.startX;
    const dy = y - activeResizeGesture.startY;
    if (Math.max(Math.abs(dx), Math.abs(dy)) > 12) activeResizeGesture.didDrag = true;
    let nextCols = activeResizeGesture.currentCols;
    let nextRows = activeResizeGesture.currentRows;
    const halfCol = Math.min(96, Math.max(44, singleColumnWidth() * 0.5));
    const halfRow = BASE_ROW_HEIGHT * 0.5;
    const hysteresis = 8;

    if (activeResizeGesture.mode === "right" || activeResizeGesture.mode === "corner") {
      if (activeResizeGesture.initialCols === 1) {
        if (dx >= halfCol + hysteresis) nextCols = 2;
        else if (dx <= halfCol - hysteresis) nextCols = 1;
      } else {
        if (dx <= -(halfCol + hysteresis)) nextCols = 1;
        else if (dx >= -(halfCol - hysteresis)) nextCols = 2;
      }
    }
    if (activeResizeGesture.mode === "bottom" || activeResizeGesture.mode === "corner") {
      if (activeResizeGesture.initialRows === 1) {
        if (dy >= halfRow + hysteresis) nextRows = 2;
        else if (dy <= halfRow - hysteresis) nextRows = 1;
      } else {
        if (dy <= -(halfRow + hysteresis)) nextRows = 1;
        else if (dy >= -(halfRow - hysteresis)) nextRows = 2;
      }
    }
    activeResizeGesture.currentCols = nextCols;
    activeResizeGesture.currentRows = nextRows;
    const targetSpan = formatSpanDims(nextCols, nextRows);
    const currentPreview = resizePreview();
    if (!currentPreview || currentPreview.targetSpan !== targetSpan) {
      resizePreview.set({ applianceId: appliance.id, targetSpan });
    }
  };

  const endResizeGesture = (appliance: HomeAppliance, mode: "right" | "bottom" | "corner") => {
    const gesture = activeResizeGesture;
    activeResizeGesture = null;
    const preview = resizePreview();
    resizePreview.set(null);

    if (gesture && gesture.applianceId === appliance.id && gesture.didDrag && preview) {
      if (preview.targetSpan !== appliance.span) setApplianceSpan(appliance, preview.targetSpan);
      return;
    }
    const dims = parseSpanDims(appliance.span);
    if (mode === "right") {
      setApplianceSpan(appliance, formatSpanDims(dims.cols === 1 ? 2 : 1, dims.rows));
    } else if (mode === "bottom") {
      setApplianceSpan(appliance, formatSpanDims(dims.cols, dims.rows === 1 ? 2 : 1));
    } else {
      const order: TileSpan[] = ["1x1", "2x1", "1x2", "2x2"];
      const idx = order.indexOf(appliance.span);
      setApplianceSpan(appliance, order[(idx + 1) % order.length] ?? "1x1");
    }
  };

  const endResizeTouch = (appliance: HomeAppliance, mode: "right" | "bottom" | "corner") => {
    lastResizeTouchEndMs = Date.now();
    endResizeGesture(appliance, mode);
  };

  const tapResizeHandle = (appliance: HomeAppliance, mode: "right" | "bottom" | "corner") => {
    if (Date.now() - lastResizeTouchEndMs < 400) return;
    endResizeGesture(appliance, mode);
  };

  const cancelResizeGesture = () => {
    activeResizeGesture = null;
    resizePreview.set(null);
  };

  const toggleRoomEdit = (roomName: string) => {
    openRoomMenu.set(null);
    movingApplianceId.set(null);
    resizePreview.set(null);
    reorderPreview.set(null);
    store.setHomeLayoutEditing(isRoomEditing(roomName) ? null : roomName);
  };

  return {
    store,
    dashboard,
    selectedRoomName,
    editingRoomName,
    isRoomEditing,
    overviewCollapsed,
    isWide,
    canvasWidth,
    gridColumns,
    movingApplianceId,
    openRoomMenu,
    expandedProgramsId,
    resizePreview,
    reorderPreview,
    readSlider,
    setSliderDraft,
    commitSliderDraft,
    isActionBusy,
    togglePower,
    triggerAction,
    selectMode,
    adjustThermostat,
    setLightBrightness,
    setLightColorTemp,
    dispatchTogglePrimitive,
    dispatchChoicePrimitive,
    dispatchRangePrimitive,
    enterLayoutEditWithCard,
    handleCardPressInEditMode,
    startCardDrag,
    moveCardDrag,
    endCardDrag,
    startResizeGesture,
    updateResizeGesture,
    endResizeTouch,
    tapResizeHandle,
    cancelResizeGesture,
    toggleRoomEdit,
  };
}

export type HomeController = ReturnType<typeof createHomeController>;
