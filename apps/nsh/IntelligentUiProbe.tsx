import { cleanup, colorScheme, mount, setColorScheme, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { BackHandler } from "nsh/mobile";
import type { VoiceState } from "./generated/looi-runtime.js";
import type { PluginStagePresentation } from "./runtime/plugins/shared-types";
import { ResponsePanel } from "./ui/Controls";
import { registerPluginUiModule, unregisterPluginUiModule } from "./ui/plugins/registry";
import type { PluginViewContext } from "./ui/plugins/ui-contracts";
import type { FaceVisualState } from "./ui/RobotFace";
import { createIntelligentUiController } from "./ui/stage/intelligent-ui/controller";
import {
  MorphableStage,
  type ActiveStageLeaseView,
} from "./ui/stage/MorphableStage";

const PROBE_PLUGIN_ID = "test.iui-preempt-plugin";

// Exact M1-closed JSX program from Blueprint §5 (Trip Split).
const TRIP_SPLIT_HEAD =
  `function App(){const [n,setN]=useState(4);const [tax,setTax]=useState(false);` +
  `const total=useMemo(()=>tax?1980:1800,[tax]);` +
  `const per=useMemo(()=>round(total/n),[total,n]);` +
  `return <Panel title="旅行分摊">` +
  `<Row key="row1" gap={8}>` +
  `<Metric key="m-total" label="总额" value={total} unit="元"/>` +
  `<Metric key="m-per" label="每人" value={per} unit="元" tone="accent"/>` +
  `</Row>` +
  `<Slider key="people" label="人数" min={2} max={10} step={1} value={n} unit="人" onChange={setN}/>` +
  `<Switch key="tax" label="加收 10% 服务费" checked={tax} onChange={setTax}/>`;

function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        i += 1;
      } else {
        bytes += 3;
      }
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

const TRIP_SPLIT_HEAD_BYTES = utf8ByteLength(TRIP_SPLIT_HEAD);

const TRIP_SPLIT_TAIL =
  `<Bars key="chart" label="总额与人均" values={[total,per]} labels={["总额","人均"]}/>` +
  `<Button key="send" label="提交给 LOOI" variant="primary" onPress={()=>submit()}/>` +
  `</Panel>;}`;

const TRIP_SPLIT_REPAIR =
  TRIP_SPLIT_HEAD +
  `<Text key="note" tone="muted" lines={1}>按人数实时均摊，确认后同步给 LOOI</Text>` +
  TRIP_SPLIT_TAIL;

// Exercises all 13 whitelisted primitives through the real Rust + QuickJS VM3 engine.
const ALL_PRIMITIVES_SRC =
  `function App(){` +
  `const [n,setN]=useState(4);` +
  `const [tax,setTax]=useState(false);` +
  `const [mode,setMode]=useState("carpool");` +
  `const total=useMemo(()=>tax?1980:1800,[tax]);` +
  `const per=useMemo(()=>round(total/n),[total,n]);` +
  `const rows=[{id:"r1",label:"交通"},{id:"r2",label:"住宿"}];` +
  `return <Panel title="全原语预览">` +
  `<Card key="c1" title="费用概览">` +
  `<Row key="r" gap={8}>` +
  `<Metric key="m1" label="总额" value={total} unit="元"/>` +
  `<Metric key="m2" label="每人" value={per} unit="元" tone="accent"/>` +
  `</Row>` +
  `<Progress key="pg" label="完成度" value={67}/>` +
  `</Card>` +
  `<Column key="col" gap={8}>` +
  `<Slider key="people" label="人数" min={2} max={10} step={1} value={n} unit="人" onChange={setN}/>` +
  `<Switch key="tax" label="加收服务费" checked={tax} onChange={setTax}/>` +
  `<Segments key="mode" label="用车" options={[{value:"carpool",label:"拼车"},{value:"charter",label:"包车"}]} value={mode} onChange={setMode}/>` +
  `</Column>` +
  `<List key="list" label="明细">{rows.map(item=><Text key={item.id} tone="muted" lines={1}>{item.label}</Text>)}</List>` +
  `<Bars key="chart" label="对比" values={[total,per]} labels={["总额","人均"]}/>` +
  `<Button key="send" label="提交给 LOOI" variant="primary" onPress={()=>submit()}/>` +
  `</Panel>;}`;

/**
 * Real-engine interactive Probe for Milestone M2 Intelligent UI.
 * Drives `MorphableStage` exclusively through the native Rust `IntelligentUiHost`
 * (zero static mock form).
 */
function IntelligentUiProbeApp() {
  const activeStage = signal<ActiveStageLeaseView | null>(null);
  const lastActionJson = signal("");
  const toastText = signal("");
  const responseOpen = signal(false);
  const composeOpen = signal(false);
  const composeDraft = signal("");
  const cutout = signal({ left: 44, right: 44 });
  const responseText = signal("我把人数和费用放到屏幕上，调整好再点提交。");
  const faceState = signal<FaceVisualState>({
    expression: "neutral",
    gaze: { x: 0, y: 0 },
    blinkProgress: 0,
  });
  const voiceState = signal<VoiceState>({
    phase: "idle",
    muted: false,
    wakeEnabled: false,
    transcript: "",
    error: "",
  });

  registerPluginUiModule({
    pluginId: PROBE_PLUGIN_ID,
    StageCanvas: () => (
      <View
        testID="probe-plugin-canvas"
        class="flex-1 rounded-2xl border border-stage-pill-border bg-stage-panel items-center justify-center p-4"
      >
        <Text class="text-stage-fg text-sm font-semibold">插件画布已抢占舞台</Text>
      </View>
    ),
  });

  const controller = createIntelligentUiController({
    ports: {
      action: async (req) => {
        lastActionJson.set(JSON.stringify(req.action));
        return { status: "completed" };
      },
    },
    onNotice: (text) => toastText.set(text),
  });

  const goBack = (): boolean => {
    if (controller.visible()) {
      controller.close("back_press");
      return true;
    }
    if (activeStage()) {
      activeStage.set(null);
      return true;
    }
    return false;
  };

  BackHandler.on("press", goBack);
  cleanup(() => {
    controller.dispose();
    unregisterPluginUiModule(PROBE_PLUGIN_ID);
  });

  const openTripFirst = async () => {
    lastActionJson.set("");
    activeStage.set(null);
    controller.openSession({
      sid: "probe_trip_split",
      allow: [],
      summaryText: "我把人数和费用放到屏幕上。",
    });
    await controller.pushSource(0, 0, TRIP_SPLIT_HEAD, false);
  };

  const pushTripTail = async () => {
    await controller.pushSource(0, TRIP_SPLIT_HEAD_BYTES, TRIP_SPLIT_TAIL, true);
  };

  const pushTripRepair = async () => {
    await controller.pushSource(1, 0, TRIP_SPLIT_REPAIR, true);
  };

  const demoDragFourToSix = async () => {
    await openTripFirst();
    let sliderId: string | null = null;
    for (let i = 0; i < 20; i += 1) {
      const found = controller.projection
        .getVisibleInputs()
        .find((inp) => inp.type === "Slider" && inp.key === "people");
      if (found) {
        sliderId = found.id;
        break;
      }
      await new Promise((r) => setTimeout(r, 16));
    }
    if (sliderId) {
      controller.onSliderChange(sliderId, 5);
      controller.onSliderChange(sliderId, 6);
      controller.onSliderEnd(sliderId, 6);
    }
    await pushTripTail();
  };

  const openAllPrimitives = async () => {
    lastActionJson.set("");
    activeStage.set(null);
    controller.openSession({
      sid: "probe_all_prims",
      allow: [],
      summaryText: "展示全部 13 个原生原语。",
    });
    await controller.pushSource(0, 0, ALL_PRIMITIVES_SRC, true);
  };

  const preemptWithPlugin = () => {
    controller.close("plugin_preempt");
    const presentation: PluginStagePresentation = {
      active: true,
      facePosture: { kind: "split_left", widthRatio: 0.34 },
      drawerDetent: "closed",
      hideDefaultDock: true,
    };
    activeStage.set({ pluginId: PROBE_PLUGIN_ID, revision: 1, presentation });
  };

  const getDummyCtx = (): PluginViewContext<any, any> => ({
    pluginId: PROBE_PLUGIN_ID,
    locale: "zh-CN",
    state: () => ({}),
    status: () => "active",
    sendCommand: async () => ({}),
    speak: async () => {},
    exitStage: () => activeStage.set(null),
  });

  return (
    <View class="flex-1 bg-stage-bg relative">
      <MorphableStage
        active={true}
        ready={true}
        busy={false}
        cutoutInsets={cutout()}
        faceState={faceState()}
        statusText="陪伴待机"
        toastText={toastText()}
        voiceState={voiceState()}
        voiceConfigured={true}
        voiceAudioLevel={0}
        voiceProviderLabel="豆包"
        wakeGuideDismissed={false}
        responseText={responseText()}
        composeOpen={composeOpen()}
        composeDraft={composeDraft()}
        activeStage={activeStage()}
        intelligentUi={controller}
        getPluginViewContext={getDummyCtx}
        onToggleVoice={() => {}}
        onToggleCompose={() => {
          if (!composeOpen()) controller.close("compose_open");
          composeOpen.set(!composeOpen());
        }}
        onChangeDraft={(v) => composeDraft.set(v)}
        onSubmitDraft={() => composeOpen.set(false)}
        onOpenSettings={() => controller.close("space_change")}
        onOpenResponse={() => responseOpen.set(true)}
        onExitStage={() => activeStage.set(null)}
        onReportStageCrash={() => activeStage.set(null)}
      />

      {/* Compact Probe Controls Bar (single non-wrapping row so theme toggle never wraps off-screen) */}
      <View
        class="absolute left-2 bottom-1.5 flex-row flex-nowrap items-center gap-1"
        style={{ zIndex: 50, pointerEvents: "box-none" }}
      >
        <Button
          testID="probe-iui-theme-toggle"
          onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
          class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-panel items-center justify-center shrink-0"
          style={{ pointerEvents: "auto" }}
        >
          <Text class="text-[11px] font-medium text-stage-fg" style={{ numberOfLines: 1 }}>
            {`外观:${colorScheme() === "dark" ? "深" : "浅"}`}
          </Text>
        </Button>

        <If when={!controller.visible()}>
          <View class="flex-row flex-nowrap items-center gap-1 shrink-0" style={{ pointerEvents: "auto" }}>
            <Button
              testID="probe-iui-stream-first"
              onPress={() => void openTripFirst()}
              class="h-8 px-2 rounded-lg bg-eye-core items-center justify-center shrink-0"
            >
              <Text class="text-[11px] font-semibold text-stage-bg" style={{ numberOfLines: 1 }}>流式首段</Text>
            </Button>
            <Button
              testID="probe-iui-demo-4to6"
              onPress={() => void demoDragFourToSix()}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-panel items-center justify-center shrink-0"
            >
              <Text class="text-[11px] font-medium text-stage-fg" style={{ numberOfLines: 1 }}>4→6保态</Text>
            </Button>
            <Button
              testID="probe-iui-all-prims"
              onPress={() => void openAllPrimitives()}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-panel items-center justify-center shrink-0"
            >
              <Text class="text-[11px] font-medium text-stage-fg" style={{ numberOfLines: 1 }}>13原语</Text>
            </Button>
            <Button
              testID="probe-iui-cutout-asym"
              onPress={() => cutout.set({ left: 48, right: 0 })}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-panel items-center justify-center shrink-0"
            >
              <Text class="text-[11px] font-medium text-stage-fg" style={{ numberOfLines: 1 }}>左48</Text>
            </Button>
          </View>
        </If>

        <If when={controller.visible()}>
          <View class="flex-row flex-nowrap items-center gap-1 shrink-0" style={{ pointerEvents: "auto" }}>
            <Button
              testID="probe-iui-stream-tail"
              onPress={() => void pushTripTail()}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-tile items-center justify-center shrink-0"
            >
              <Text class="text-[11px] text-stage-fg" style={{ numberOfLines: 1 }}>补尾</Text>
            </Button>
            <Button
              testID="probe-iui-repair"
              onPress={() => void pushTripRepair()}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-tile items-center justify-center shrink-0"
            >
              <Text class="text-[11px] text-stage-fg" style={{ numberOfLines: 1 }}>修复</Text>
            </Button>
            <Button
              testID="probe-iui-plugin-preempt"
              onPress={preemptWithPlugin}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-tile items-center justify-center shrink-0"
            >
              <Text class="text-[11px] text-stage-fg" style={{ numberOfLines: 1 }}>抢占</Text>
            </Button>
            <Button
              testID="probe-iui-back"
              onPress={() => {
                goBack();
              }}
              class="h-8 px-2 rounded-lg border border-stage-pill-border bg-stage-tile items-center justify-center shrink-0"
            >
              <Text class="text-[11px] text-stage-fg" style={{ numberOfLines: 1 }}>返回</Text>
            </Button>
          </View>
        </If>

        <If when={Boolean(lastActionJson())}>
          <View
            testID="probe-iui-last-action"
            class="h-8 px-2 rounded-lg border border-stage-sage-border bg-stage-sage-bg justify-center shrink-0"
          >
            <Text class="text-[11px] text-stage-fg" style={{ numberOfLines: 1 }}>{lastActionJson()}</Text>
          </View>
        </If>
      </View>

      <ResponsePanel
        open={responseOpen()}
        text={responseText()}
        onClose={() => responseOpen.set(false)}
        onFollowUp={() => composeOpen.set(true)}
      />
    </View>
  );
}

mount(IntelligentUiProbeApp);
