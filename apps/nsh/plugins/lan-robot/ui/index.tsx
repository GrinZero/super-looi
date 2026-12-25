import { Canvas, Scroll, signal, Text, token, View, type CanvasRenderingContext2D } from "nsh";
import { SteplessWheel } from "../../../ui/body/SteplessWheel";
import { ActionButton, TextField } from "../../../ui/Controls";
import type { PluginUiModule, PluginViewContext } from "../../../ui/plugins/ui-contracts";
import { motionBlocked, type State, type Command } from "../contracts";
import {
  computeFloorplanFit,
  floorplanTapToWorld,
  floorplanWorldToCanvas,
  onFloor,
  type HubFloorplanPolygon,
} from "../floorplan";

interface Props {
  ctx: PluginViewContext<State, Command>;
}

function SettingsView(props: Props) {
  const address = signal("");
  const pin = signal("");
  const claim = signal("");
  const fingerprint = signal("");
  const busy = () => props.ctx.state().status === "connecting";
  const pair = () => {
    void props.ctx.sendCommand({
      type: "pair",
      address: address(),
      pin: pin(),
      claimCode: claim().trim(),
      fingerprint: fingerprint().trim() || undefined,
    });
    pin.set("");
    claim.set("");
  };
  return (
    <Scroll class="flex-1" contentClass="p-3 gap-3">
      <If when={!props.ctx.state().gateway}>
        <View class="flex-row gap-3">
          <View class="flex-1 gap-3">
            <TextField
              label="网关地址"
              placeholder="192.168.1.10:18443"
              value={address()}
              onChange={(v) => address.set(v)}
              mono
            />
            <TextField label="8 位数字 PIN" value={pin()} onChange={(v) => pin.set(v)} masked />
          </View>
          <View class="flex-1 gap-3">
            <TextField
              label="设备初始码（首次激活时填写）"
              value={claim()}
              onChange={(v) => claim.set(v)}
              masked
            />
            <TextField
              label="证书 SHA-256 指纹"
              placeholder="留空时信任并保存首次连接的证书"
              value={fingerprint()}
              onChange={(v) => fingerprint.set(v)}
              mono
            />
          </View>
        </View>
        <ActionButton
          label="配对并连接"
          kind="primary"
          busy={busy()}
          disabled={!address().trim() || !/^\d{8}$/.test(pin())}
          onPress={pair}
        />
      </If>
      <If when={Boolean(props.ctx.state().gateway)}>
        <Text class="text-foreground font-semibold">
          {props.ctx.state().robot?.name || props.ctx.state().gateway}
        </Text>
        <Text class="text-muted-foreground text-xs font-mono">
          {props.ctx.state().gateway} · SHA-256 {props.ctx.state().fingerprint}
        </Text>
        <View class="flex-row gap-2">
          <If
            when={props.ctx.state().status === "online"}
            else={
              <ActionButton
                label="重连"
                busy={busy()}
                onPress={() => void props.ctx.sendCommand({ type: "connect" })}
              />
            }
          >
            <ActionButton
              label={props.ctx.state().robot?.online ? "打开遥控和地图" : "等待机器人上线"}
              kind="primary"
              disabled={!props.ctx.state().robot?.online}
              onPress={() => {
                void props.ctx.sendCommand({ type: "open" });
                props.ctx.openStage();
              }}
            />
          </If>
          <ActionButton
            label="解除本机配对"
            kind="danger"
            onPress={() => void props.ctx.sendCommand({ type: "forget" })}
          />
        </View>
      </If>
      <Text class="text-destructive text-xs">{props.ctx.state().error || props.ctx.uiError()}</Text>
    </Scroll>
  );
}

// Vector rendering adapted from tassada400, tassada/super-looi@5616b03 (GPL-3.0-only).
const colors = ["stage-mist-bg", "stage-sage-bg", "stage-amber-bg", "stage-rose-bg"] as const;

function drawMap(cx: CanvasRenderingContext2D, state: State, width: number, height: number) {
  cx.clearRect(0, 0, width, height);
  const floor = state.floor;
  if (!floor) return;
  const fit = computeFloorplanFit(floor, width, height);
  if (!fit) return;
  const trace = (polygon: HubFloorplanPolygon) => {
    polygon.forEach(([x, y], index) => {
      const p = floorplanWorldToCanvas(x, y, fit);
      if (index) cx.lineTo(p.x, p.y);
      else cx.moveTo(p.x, p.y);
    });
    cx.closePath();
  };
  cx.save();
  cx.beginPath();
  floor.outer_polys.forEach(trace);
  floor.island_polys.forEach(trace);
  cx.strokeStyle = token("stage-fg");
  cx.lineWidth = 2;
  cx.stroke();
  cx.clip("evenodd");
  cx.fillStyle = token("stage-tile");
  cx.fillRect(0, 0, width, height);
  for (const room of floor.rooms) {
    cx.beginPath();
    trace(room.poly);
    cx.fillStyle = token(colors[room.color_idx % colors.length]!);
    cx.fill();
  }
  cx.beginPath();
  for (const [from, to] of floor.seams) {
    const a = floorplanWorldToCanvas(...from, fit);
    const b = floorplanWorldToCanvas(...to, fit);
    cx.moveTo(a.x, a.y);
    cx.lineTo(b.x, b.y);
  }
  cx.strokeStyle = token("stage-muted");
  cx.lineWidth = 1;
  cx.stroke();
  cx.fillStyle = token("stage-fg");
  cx.font = "600 11px sans-serif";
  cx.textAlign = "center";
  for (const room of floor.rooms) {
    const label = floorplanWorldToCanvas(...room.label_world, fit);
    cx.fillText(room.name || room.auto_name || "", label.x, label.y, 80);
  }
  cx.restore();
  if (state.pose) {
    const p = floorplanWorldToCanvas(...state.pose, fit);
    cx.beginPath();
    cx.arc(p.x, p.y, 6, 0, Math.PI * 2);
    cx.fillStyle = token("primary");
    cx.fill();
  }
}

function StageCanvas(props: Props) {
  const st = () => props.ctx.state();
  let size = { width: 0, height: 0 };
  let touch = { pageX: 0, pageY: 0, x: 0, y: 0, reset: 0, revision: 0, mapId: "" };
  const status = () => {
    const state = st();
    if (state.error || props.ctx.uiError()) return state.error || props.ctx.uiError();
    if (!state.robot?.online) return "机器人离线";
    if (state.ble) return "蓝牙底座已接管";
    if (state.robot.estop) return "急停中";
    if (state.notice) return state.notice;
    if (motionBlocked(state)) return "任务执行中 · " + state.robot.mode;
    return state.floor ? "轻点户型图导航" : "等待户型图";
  };
  return (
    <View class="flex-1 gap-2 rounded-2xl bg-stage-panel p-2 min-h-0">
      <View class="flex-row items-center gap-2">
        <Text class="flex-1 text-stage-fg text-xs" style={{ numberOfLines: 2 }}>
          {status()}
        </Text>
        <ActionButton compact label="刷新地图" onPress={() => void props.ctx.sendCommand({ type: "map" })} />
        <ActionButton compact label="取消导航" onPress={() => void props.ctx.sendCommand({ type: "cancel" })} />
      </View>
      <View class="flex-1 flex-row items-center gap-2 min-h-0">
        <View
          class="flex-1 h-full"
          accessibilityLabel="点按户型图选择导航目标"
          onStartShouldSetResponder={() => Boolean(st().floor) && !motionBlocked(st()) && !st().driving}
          onResponderGrant={(ev) => {
            const floor = st().floor;
            if (!floor) return false;
            touch = {
              pageX: ev.pageX,
              pageY: ev.pageY,
              x: ev.locationX,
              y: ev.locationY,
              reset: st().reset,
              revision: floor.edit_rev,
              mapId: floor.map_uid,
            };
            return true;
          }}
          onResponderRelease={(ev) => {
            const floor = st().floor;
            if (!floor || Math.hypot(ev.pageX - touch.pageX, ev.pageY - touch.pageY) > 8) return;
            const point = floorplanTapToWorld(floor, touch.x, touch.y, size.width, size.height);
            if (!point || !onFloor(floor, point.x, point.y)) return;
            void props.ctx.sendCommand({
              type: "goto",
              ...point,
              reset: touch.reset,
              revision: touch.revision,
              mapId: touch.mapId,
            });
          }}
        >
          <Canvas
            class="w-full h-full"
            style={{ pointerEvents: "none" }}
            draw={(cx, bounds) => {
              size = bounds;
              drawMap(cx, st(), size.width, size.height);
            }}
          />
        </View>
        <View class="gap-2 items-center">
          <SteplessWheel
            size={112}
            accessibilityLabel="方向摇杆"
            disabled={motionBlocked(st())}
            resetToken={st().reset}
            onVectorChange={(speed, turn) =>
              void props.ctx.sendCommand({ type: "joystick", speed, turn, reset: st().reset })
            }
            onRelease={() => void props.ctx.sendCommand({ type: "release", reset: st().reset })}
          />
          <ActionButton
            kind="danger"
            label="急停"
            disabled={!st().robot?.online}
            onPress={() => void props.ctx.sendCommand({ type: "stop" })}
          />
        </View>
      </View>
    </View>
  );
}

export default { pluginId: "lan-robot", SettingsView, StageCanvas } satisfies PluginUiModule<State, Command>;
