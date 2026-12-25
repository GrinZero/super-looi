import { randomUUID } from "node:crypto";
import type {
  Dispose,
  EffectScope,
  PluginContext,
  PluginDefinition,
  PluginRuntime,
} from "../../../runtime/plugins/contracts.js";
import { extractPluginFailure } from "../../../runtime/plugins/errors.js";
import { motionBlocked, type Command, type Robot, type State } from "../contracts.js";
import { isFloorplan, onFloor } from "../floorplan.js";
import manifest from "../manifest.js";
import { fields, gatewayUrl, openLane, type Credentials, type Fields, type Lane } from "./connection.js";
import { Joystick, leaseLoss, voiceStop } from "./motion.js";

const ESTOP_FAILURE = "急停未获确认，请立即检查机器人。";

function initialState(): State {
  return {
    gateway: "",
    fingerprint: "",
    status: "offline",
    robot: null,
    ble: false,
    floor: null,
    pose: null,
    driving: false,
    navigating: false,
    reset: 0,
    notice: "",
    error: "",
  };
}

function updateRobot(robot: Robot, state: Fields): Robot {
  const slam = fields(state.dsn_slam);
  return {
    ...robot,
    mode: String(state.active_mode ?? robot.mode),
    estop: Boolean(state.estop ?? robot.estop),
    permitted: Boolean(state.companion_permitted ?? robot.permitted),
    busy: Boolean(slam.expansion_active ?? robot.busy),
    mapId: String(slam.map_uid ?? robot.mapId),
  };
}

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

class LanRobot implements PluginRuntime<Command> {
  private credentials?: Credentials;
  private session?: EffectScope;
  private ctrl?: Lane;
  private wheel?: Joystick;
  private stage?: Dispose;
  private foreground = true;
  private mapRequest = 0;
  private lastEstop = { holdUntil: 0, alert: new AbortController() };
  private navPending = false;

  constructor(private readonly ctx: PluginContext<State>) {}

  private patch(values: Partial<State>) {
    this.ctx.setState((prev) => ({ ...prev, ...values }));
  }

  async start() {
    const ctx = this.ctx;
    const saved = ctx.secrets?.get("gateway");
    if (saved) {
      this.credentials = JSON.parse(saved) as Credentials;
      this.patch({ gateway: this.credentials.url, fingerprint: this.credentials.fingerprint });
    }
    this.patch({ ble: Boolean(ctx.body?.status().connected) });
    ctx.body?.subscribeStatus(({ connected }) => {
      if (connected && !ctx.getState().ble) this.release(true);
      this.patch({ ble: Boolean(connected) });
    });
    ctx.stage?.onHostExit(() => {
      this.release(true);
      this.stage?.();
      this.stage = undefined;
    });
    ctx.onAppForegroundChange((active) => {
      this.foreground = active;
      if (!active) this.disconnect();
      else if (this.credentials && !this.session) void this.connect();
    });
    ctx.ai?.interceptUserTurn(({ channel, text }) => {
      if (channel !== "voice" || !voiceStop(text) || !this.ctrl || !ctx.getState().robot?.online) return;
      return this.voiceEstop();
    });
    ctx.ai?.useContribution({
      voiceTools: [
        {
          name: "lan_robot_pulse",
          description:
            "仅在局域网遥控页按明确指令短暂移动已配对的机器人一次。速度和转向为 -1 到 1，时长为 100 到 500 毫秒。",
          parametersJsonSchema: {
            type: "object",
            required: ["speed", "turn"],
            properties: {
              speed: { type: "number", minimum: -1, maximum: 1 },
              turn: { type: "number", minimum: -1, maximum: 1 },
              ttl_ms: { type: "integer", minimum: 100, maximum: 500 },
            },
          },
          execute: async ({ speed, turn, ttl_ms = 300 }, { signal }) => {
            const state = ctx.getState();
            if (
              signal.aborted ||
              !this.stage ||
              !this.wheel ||
              !state.robot?.permitted ||
              motionBlocked(state) ||
              state.driving ||
              Date.now() < this.lastEstop.holdUntil
            ) {
              throw new Error("robot.drive · ERR_CONTROL_UNAVAILABLE");
            }
            if (
              typeof speed !== "number" ||
              typeof turn !== "number" ||
              typeof ttl_ms !== "number" ||
              ![speed, turn, ttl_ms].every(Number.isFinite)
            )
              throw new Error("robot.drive · ERR_VECTOR");
            await this.wheel.pulse(state.robot.id, speed, turn, ttl_ms);
            return { sent: true };
          },
        },
      ],
    });
    if (this.credentials) void this.connect();
  }

  async stop() {
    this.foreground = false;
    this.disconnect();
    await this.stage?.();
    this.stage = undefined;
  }

  private disconnect(error = "") {
    if (!this.foreground) this.lastEstop.alert.abort();
    this.release(false);
    this.navPending = false;
    this.ctrl = undefined;
    this.wheel = undefined;
    void this.session?.dispose();
    this.session = undefined;
    this.mapRequest++;
    this.patch({ status: "offline", floor: null, pose: null, robot: null, navigating: false, notice: "", error });
  }

  private async connect(pair?: Extract<Command, { type: "pair" }>) {
    const { network, secrets } = this.ctx;
    if (!this.foreground || this.session) return;
    if (!network || !secrets) {
      this.patch({ error: "ws.connect · ERR_HOST_CAPABILITY · 缺少网络或凭据存储权限" });
      return;
    }
    const session = this.ctx.forkScope("gateway");
    this.session = session;
    this.patch({ status: "connecting", error: "", notice: "" });
    const redact = [pair?.pin, pair?.claimCode, this.credentials?.token];
    const failed = (error: unknown) => {
      if (!session.active) return;
      let reason = message(error);
      for (const secret of redact) {
        if (secret) reason = reason.replaceAll(secret, "••••");
      }
      this.disconnect(reason);
    };
    try {
      if (pair && this.credentials) throw new Error("ws.pair · 请先解除本机配对");
      if (pair && !/^\d{8}$/.test(pair.pin)) throw new Error("ws.pair · 请输入 8 位数字 PIN");
      const auth = pair ?? this.credentials;
      if (!auth) throw new Error("请先配对网关");
      const url = gatewayUrl("address" in auth ? auth.address : auth.url);
      const { transport, credentials, clientId, snapshot } = await openLane(network, session, "ctrl", url, auth);
      if (!session.active) return;
      // Commit address, device identity, pin and token atomically after a verified welcome.
      if (pair) secrets.set("gateway", JSON.stringify(credentials));
      redact.splice(0, redact.length, credentials.token);
      this.credentials = credentials;
      this.ctrl = transport;
      this.wheel = new Joystick(transport, failed);
      this.patch({ status: "online", gateway: url, fingerprint: credentials.fingerprint });
      void transport.listen((topic, data) => this.event(topic, data, clientId)).catch(failed);
      const ping = setInterval(() => void transport.rpc("sys.ping").catch(failed), 8000);
      session.onDispose(() => clearInterval(ping));
      const data = snapshot ?? (await transport.rpc("hub.snapshot"));
      if (session.active) this.snapshot(fields(data));
    } catch (error) {
      failed(error);
    }
  }

  private snapshot(data: Fields) {
    const robots = Array.isArray(data.robots) ? data.robots.map(fields) : [];
    const active = data.active_robot_id
      ? robots.find((r) => r.id === data.active_robot_id)
      : (robots.find((r) => r.is_active) ?? robots[0]);
    if (!active || typeof active.id !== "string") {
      this.setRobot(null);
      return;
    }
    this.setRobot(
      updateRobot(
        {
          id: active.id,
          name: String(active.name ?? active.id),
          online: active.connected === true,
          mode: "IDLE",
          estop: false,
          busy: false,
          permitted: true,
          mapId: "",
        },
        fields(active.state),
      ),
    );
  }

  private setRobot(robot: Robot | null) {
    const state = this.ctx.getState();
    const changed =
      state.robot?.online !== robot?.online ||
      robot?.id !== state.robot?.id ||
      robot?.mapId !== state.robot?.mapId ||
      !robot?.online;
    if (changed || (state.driving && motionBlocked({ ...state, robot }))) this.release(false);
    if (changed) this.mapRequest++;
    this.patch({ robot, ...(changed ? { floor: null, pose: null, navigating: false } : {}) });
    if (changed && this.stage && robot?.online) void this.loadMap();
  }

  private event(topic: string, data: Fields, clientId: string) {
    if (topic === "hub.snapshot") return this.snapshot(data);
    if (topic === "sys.snapshot_required") {
      this.setRobot(null);
      const lane = this.ctrl;
      void lane
        ?.rpc("hub.snapshot")
        .then((snapshot) => {
          if (lane === this.ctrl) this.snapshot(snapshot);
        })
        .catch((error) => this.report(lane, error));
      return;
    }
    const robot = this.ctx.getState().robot;
    if (!robot || (data.robot_id && data.robot_id !== robot.id)) return;
    const notice = leaseLoss(topic, data, clientId);
    if (notice) {
      this.release(false);
      this.patch({ notice, navigating: false });
    } else if (topic === "robot.state") {
      const state = fields(data.state);
      this.setRobot(updateRobot(robot, state));
      // After the RPC acknowledgement, let a fresh mode update take over the motion lock.
      if (typeof state.active_mode === "string" && this.ctx.getState().navigating && !this.navPending) {
        this.patch({ navigating: false });
      }
    } else if (topic === "robot.connection") {
      this.setRobot({ ...robot, online: data.connected === true });
    } else if (topic === "slam.status") {
      const status = fields(data.status ?? data);
      const slam = fields(status.status ?? status);
      this.setRobot(updateRobot(robot, { dsn_slam: { ...slam, map_uid: slam.map_uid ?? slam.active_map_uid } }));
    } else if (topic === "robot.mgmt_updated" && data.section === "floorplan") {
      this.patch({ floor: null });
      if (this.stage) void this.loadMap();
    }
  }

  private async loadMap() {
    const { robot } = this.ctx.getState();
    const { network } = this.ctx;
    if (!robot?.online || !network || !this.session || !this.credentials) return;
    const request = ++this.mapRequest;
    const session = this.session;
    let bulk: Lane | undefined;
    try {
      const opened = await openLane(network, session, "bulk", this.credentials.url, this.credentials);
      bulk = opened.transport;
      if (request !== this.mapRequest || !session.active) return;
      void bulk
        .listen(() => {})
        .catch((error) => {
          if (request === this.mapRequest) this.report(this.ctrl, error);
        });
      const result = await bulk.rpc("robot.map_snapshot", robot.id, { max_dim: 320 });
      if (request !== this.mapRequest || !session.active) return;
      const floor = result.floorplan;
      if (!isFloorplan(floor)) throw new Error("robot.map_snapshot · 网关未提供有效户型图");
      if ((robot.mapId && robot.mapId !== floor.map_uid) || (result.map_uid && result.map_uid !== floor.map_uid)) {
        throw new Error("robot.map_snapshot · ERR_MAP_CHANGED · 楼层已变化");
      }
      const pose = fields(result.robot_pose);
      this.patch({
        floor,
        error: "",
        pose:
          pose.valid && Number.isFinite(pose.x) && Number.isFinite(pose.y)
            ? [Number(pose.x), Number(pose.y)]
            : null,
      });
    } catch (error) {
      if (request === this.mapRequest) this.patch({ floor: null, pose: null, error: message(error) });
    } finally {
      await bulk?.close();
    }
  }

  private report(lane: Lane | undefined, error: unknown) {
    if (lane && lane === this.ctrl) this.patch({ error: message(error) });
  }

  private release(sendZero: boolean) {
    this.wheel?.release(sendZero);
    this.patch({ driving: false, reset: this.ctx.getState().reset + 1 });
  }

  private async voiceEstop() {
    const result = this.estop("voice_reflex");
    const request = this.lastEstop;
    // Allow immediate write failures through without waiting for a network round trip.
    const confirmed = await Promise.race([result, new Promise<undefined>((resolve) => setTimeout(resolve, 0))]);
    if (request.alert.signal.aborted) return { decision: "handled" as const };
    if (confirmed === undefined) {
      void this.warnIfEstopFailed(result);
      return { decision: "handled" as const, spokenReply: "急停尚未确认，请检查机器人。" };
    }
    return { decision: "handled" as const, spokenReply: confirmed ? "网关已确认急停指令。" : ESTOP_FAILURE };
  }

  private async warnIfEstopFailed(result: Promise<boolean>) {
    const { signal } = this.lastEstop.alert;
    const confirmed = await result;
    if (signal.aborted || confirmed || !this.ctx.scope.active || !this.foreground) return;
    try {
      // One-way announcements preserve live capture for retries and never request standby listening.
      const outcome = await this.ctx.ai?.proposeAnnouncement?.({
        id: `lan_robot_estop_${randomUUID()}`,
        category: "alert",
        contract: "user_explicit",
        urgencyHint: "critical",
        title: "机器人急停",
        rawSummary: ESTOP_FAILURE,
        followUpExpected: false,
        voiceOnly: true,
        signal,
        verbatim: true,
      });
      if (outcome?.error) throw outcome.error;
    } catch (error) {
      if (signal.aborted) return;
      const { stage, code, reason } = extractPluginFailure(error, "robot.estop.alert");
      const detail = [stage, code, reason].filter((part) => part !== undefined).join(" · ");
      this.patch({ error: [this.ctx.getState().error, detail].filter(Boolean).join(" · ") });
    }
  }

  private async estop(reason: string) {
    const lane = this.ctrl;
    const robot = this.ctx.getState().robot;
    if (!lane || !robot) return false;
    // The previous alert might already be queued in the host's voice session.
    this.lastEstop.alert.abort();
    const request = { holdUntil: Date.now() + 400, alert: new AbortController() };
    this.lastEstop = request;
    this.wheel?.release(false);
    const reply = lane.rpc("robot.estop", robot.id, { reason });
    this.patch({
      driving: false,
      reset: this.ctx.getState().reset + 1,
      navigating: false,
      notice: "急停尚未确认",
      error: "",
    });
    try {
      await reply;
      if (!request.alert.signal.aborted && lane === this.ctrl && this.ctx.getState().robot?.id === robot.id) {
        this.patch({ notice: "网关已确认急停指令" });
      }
      return true;
    } catch (error) {
      if (request.alert.signal.aborted) return false;
      const { stage, code, reason } = extractPluginFailure(error, "robot.estop");
      this.report(lane, [stage, code, reason].filter((part) => part !== undefined).join(" · "));
      return false;
    }
  }

  async handleCommand(cmd: Command) {
    const state = this.ctx.getState();
    const { robot, floor } = state;
    const lane = this.ctrl;
    if ("reset" in cmd && state.reset !== cmd.reset) return;
    switch (cmd.type) {
      case "pair":
        return this.connect(cmd);
      case "connect":
        return this.connect();
      case "forget":
        this.disconnect();
        this.ctx.secrets?.delete("gateway");
        this.credentials = undefined;
        this.patch({ gateway: "", fingerprint: "" });
        return;
      case "open":
        this.stage ??= this.ctx.stage?.usePresentation({
          active: true,
          facePosture: { kind: "split_left", widthRatio: 0.3 },
          capsulePlacement: "top_bar",
          drawerDetent: "closed",
          hideDefaultDock: true,
        });
        void this.loadMap();
        return;
      case "map":
        return this.loadMap();
      case "stop":
        void this.warnIfEstopFailed(this.estop("manual"));
        return;
      case "release":
        if (state.driving) this.release(true);
        return;
      case "joystick":
        if (!this.stage || !robot || !lane || motionBlocked(state) || Date.now() < this.lastEstop.holdUntil) return;
        if (!Number.isFinite(cmd.speed) || !Number.isFinite(cmd.turn)) {
          this.release(true);
          return;
        }
        if (cmd.speed === 0 && cmd.turn === 0) {
          // Crossing the dead zone stops movement without disarming the current touch.
          this.wheel?.release(true);
          this.patch({ driving: false });
          return;
        }
        this.wheel?.move(robot.id, cmd.speed, cmd.turn);
        if (!state.driving) this.patch({ driving: true, notice: "", error: "" });
        return;
      case "goto":
        if (!this.stage || !lane || !robot || motionBlocked(state) || state.driving || Date.now() < this.lastEstop.holdUntil)
          return;
        if (
          !floor ||
          cmd.mapId !== floor.map_uid ||
          cmd.revision !== floor.edit_rev ||
          !onFloor(floor, cmd.x, cmd.y)
        ) {
          throw new Error("robot.nav.goto · 请选择当前户型内的可通行点");
        }
        this.navPending = true;
        this.patch({ navigating: true, error: "", notice: "" });
        try {
          await lane.rpc("robot.nav.goto", robot.id, { x: cmd.x, y: cmd.y });
        } catch (error) {
          if (lane === this.ctrl) this.patch({ navigating: false, error: message(error) });
        } finally {
          if (lane === this.ctrl) this.navPending = false;
        }
        return;
      case "cancel":
        if (lane && robot && !state.ble) {
          await lane.rpc("robot.nav.cancel", robot.id, { reason: "plugin_cancel" });
          if (lane === this.ctrl) this.patch({ navigating: false });
        }
    }
  }
}

export default function definition(): PluginDefinition<State, Command> {
  return { manifest, initialState, create: (ctx) => new LanRobot(ctx) };
}
