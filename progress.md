# 当前进度

## 飞书代理人模式

- [x] 核对个人身份授权、个人消息搜索和原消息回复接口。
- [ ] 接入个人授权、代理开关、收信与署名代发。
- [ ] 验证收信范围、关闭行为与插件集成，完成独立评审。

## 狼人杀环视认座、内置具身视觉插件与底座发牌（2026-11-22）

- [x] Milestone 0A — 插件边界重划分 + IMU 纯 Rust 主机 + 相机/头像缓存/底座原语基座
  - [x] Step 1：编写技术方案 [docs/plans/werewolf-embodied-vision-and-base-plan.md](docs/plans/werewolf-embodied-vision-and-base-plan.md) 与 `progress.md` 步骤清单。
  - [x] Step 2：扩展 `PluginManifest.builtinCore`、`"sensor.motion"`、`PluginHost` 核心强制启用语义、`PluginsSpaceView` 只读核心徽标及 `vision-person-tracker`（`1.1.0`, `builtinCore: true`）。
  - [x] Step 3：实现纯 Rust Android NDK (`libandroid.so`) + iOS `DeviceMotion.m` 六轴重力轴航向主机、`DeviceMotionHost`、`MotionBroker` 与 `PluginContext.motion`。
  - [x] Step 4：扩展 `DeviceCameraHost`（Rust / iOS / Android）与 `VisionBroker`：`hfovDeg`、`capturedMonotonicMs` / `facesMonotonicMs`、无 JPEG `capture_faces`、单人头像 `<sys.data_dir>/portraits/*.jpg` 裁剪落盘与 `delete_portrait`。
  - [x] Step 5：扩展 `BodySupervisor.onRawNotification` 与 `BodyRuntime`（`FED9 01` 四路悬崖传感器解析、`acquireServo().setDriveVector` Latest-Wins 合并）。
  - [x] Step 6：补全并运行 Rust `cargo test --lib`、iOS ObjC 语法检查、`looi-driver` 构建与单测、`nsh` 类型检查与插件/具身/狼人杀单测。
- [ ] Milestone 0B — 真机实验性旋转标定（Experimental Calibration）与无磁闭环扫视原语
  - [ ] Step 1：在 `vision-person-tracker` 实现微步试转标定（视觉-IMU 比例增益 $k$、开环角速度曲线、死区补偿）与持久化。
  - [ ] Step 2：实现 IMU + 视觉偏移闭环角位移控制与悬崖安全中断原语并在真实 LOOI 底座实测收敛度。
- [ ] Milestone 1 — 360° 环视认座、重开局 `"对齐 1 号"` 与底座发牌（`on_device` 单机版）
  - [ ] Step 1：360° 扫视提取桌面玩家方位表，单人面孔触发磁盘头像裁剪缓存与确认界面联动。
  - [ ] Step 2：重开新局支持 `"对齐 1 号"` 零点重校准；接入 `setDealingTarget` 仅转向发牌与夜间纯听写禁令、语音/长按冻结电机。
- [ ] Milestone 2 — 双机协同分层、白天可选眼神复用与 Stage 2 轮差/防跌落回归
  - [ ] Step 1：`lan_companion` 与 `on_device` 能力分层、白天自由发言复用座位角度表与夜间严格封禁验证。
  - [ ] Step 2：左右轮差标定、`FED9` 实时悬崖急停回归与 `docs/arch/index.html` 架构图同步。
