# 路由返回与切换性能

测试环境为 iPhone 16e 模拟器、iOS 26.3、NSH 开发宿主，框架固定为 `e626a8d`。通过 `--trace --fps` 记录引擎提交耗时，并在语音入口临时计时；探针未保留在业务代码中。原始数值见 [采样记录](artifacts/navigation-performance.json)。

| 路径 | 修改前单次提交 | 修改后单次提交 |
| --- | ---: | ---: |
| 首次进入管理空间 | 265.6ms | 25.9ms |
| 进入语音页 | 990.6ms | 5.2ms |
| 再次进入管理空间 | — | 16.6ms |
| 返回桌宠首页 | — | 2.5ms |
| 家居详情返回设备列表 | — | 6.7ms |

表中是引擎处理输入并生成原生视图更新的时间，取自对应交互的一次提交；160ms 视觉过渡由原生动画线程播放。它与网络加载完成时间分别计量。

## 原因与实现

`activeSpace` 的变化会同步触发语音待机生命周期。原来的 `setCaptureMode("kws")` 在同一调用中加载唤醒模型、创建音频设备；模拟器测得启动 875–888ms，停止 149–157ms。页面销毁、重新创建，以及 `llm()` 每次读取都遍历整个目录做翻译，进一步增加切换开销。

- 原生 `beginWake()` 同步预留请求代次，`startWake(ticket)` 在线程池加载模型，加载前后核对同一代次。退出页面、关闭唤醒或关闭运行时会使旧请求失效。
- KWS 工作线程收到停止信号后自行退出并释放模型。它只持有旧会话缓冲区，停止入口不再等待线程退出。
- iOS 先同步停止播放器、录音引擎并移除 tap、observer，再后台停用系统会话、还原原始类别。下次启动先等待旧还原任务，避免旧配置覆盖新会话。后台线程只接收字符串和数值，不传递 Objective-C 对象。[Apple 音频会话接口](https://developer.apple.com/documentation/avfaudio/avaudiosession/setactive(_:options:))。
- `localizedLlm` 由目录快照和当前语言共同驱动，一个快照只翻译一次；页面继续使用原来的 `store.llm()` 接口。
- `RetainedPage` 首次访问时创建页面，以后隐藏保留输入和滚动位置。代价是已访问管理页的视图继续占用内存；它免去了常用路由反复重建。底座离页停止控制，隐藏底座页销毁不干预其它来源发起的运动；桌宠隐藏时停止自身动画计时器。
- 页面进入使用 160ms、8pt 的原生淡入位移，遵循系统减少动态效果。重复点击当前一级路由不再重复请求，家居进入刷新由现有可见性 effect 统一持有。

## 验证证据

- NSH 测试：31/31，包含分层返回、路由输入保留、摄像头节点生命周期和 72 表情绘制。语音、模型列表、家居开关/摄像头及构建环境的 Node 用例通过。
- `pnpm --filter @super-looi/nsh typecheck`、`build`：通过。
- `pnpm --filter @super-looi/nsh test:wake:ios`：1/1，覆盖同一轮事件中启动后立即取消、正常 KWS、切换实时采集、复用和停止。
- 路由草稿保留测试覆盖 390×844 与 844×390，并在后一组开启减少动态效果；修改目录共享计算后，草稿测试和语言/外观持久化测试分别通过。
- 模拟器点击六个管理入口、首页往返、家居设备详情返回；测试用离线设备源已恢复为停用。
- 独立 review 核对了异步请求首次执行前取消、隐藏底座页停止副作用、iOS 会话还原顺序，并复核修正。

## 返回层级与隐藏绘制

App 根组件将系统返回注册到 `store.goBack()`，右上角返回使用同一入口：设备详情回设备列表，服务绑定取消进行中的登录并回设备列表，一级管理页回桌宠首页。首页返回 `false`，继续由系统处理；左上桌宠按钮始终直接回首页。无需维护第二份路由历史或新增导航依赖。

`RobotFace` 用页面是否可见的 computed 值统一控制呼吸、动画计时和 Canvas 绘制。隐藏时绘制绑定不再读取逐帧状态，重新显示时重新绘制当前表情。模拟器验证了管理页往返后的完整画布恢复。

分层返回用真实 App 的界面测试覆盖：原实现从服务绑定直接跳回首页，用例失败；修复后界面返回与 `app.back()` 均逐层返回。保留页面的行为测试继续覆盖竖屏、横屏和减少动态效果。

## Android 真机与上游修复

魅族 20 Pro 横屏、NSH 0.5.0 开发宿主。六次模型与语音页切换中，最慢帧从预定同步信号到绘制完成约 92 ms。Perfetto 抓到多次主线程 `Record View#draw()` 耗时 31–33 ms。展开、收起语音凭据表单也出现约 40 ms 的慢帧。窗口挂载约 2,700 个原生视图，包括访问后保留的页面。

| 上游方案 | 对 Super LOOI 的适用范围 |
| --- | --- |
| Android `NavStack` 保留返回目标页的绘制列表，并在滑动过渡中使用临时硬件层。从 0.6.0 起提供。Pixel 10 Pro 的 Gallery 实测，六种返回路径中最慢主线程帧从 21.8–35.9 ms 降至 1.8–4.6 ms。总议题仍在跟踪切页卡顿。 [议题 #519](https://github.com/longbridge/nsh/issues/519) · [修复 #2280](https://github.com/longbridge/nsh/pull/2280) | 可用于有明确入栈、返回语义的详情页。当前侧栏用 `RetainedPage` 逐页切换显示并播放淡入位移。上游的绘制列表保留与临时硬件层由 `StackBox` 管理。 |
| 0.7.0 降低大批子节点首次挂载的开销，缓存 Android 阴影，降低背景模糊的记录分辨率，并减少连续圆角裁切重复生成的遮罩。 [0.7.0 发布记录](https://github.com/longbridge/nsh/releases/tag/v0.7.0) · [阴影与模糊 #2716](https://github.com/longbridge/nsh/pull/2716) · [裁切 #3082](https://github.com/longbridge/nsh/pull/3082) | 改善对应的挂载和绘制路径。通过同一真机的打包版本对照测量页面切换和普通按钮的收益。 |
| 原生 `List` 按可见范围创建和复用行，支持列表头。 `Scroll + Each` 已支持按视口延迟创建。 [列表文档](https://nsh.dev/elements/list/) · [延迟创建 #1312](https://github.com/longbridge/nsh/pull/1312) | 模型页右栏可把配置区放在列表头，以现有模型 ID 保存选中项。可测量复用行对视图数量和帧耗时的增益。 |

对照测量顺序为 0.7.0 Android 打包基线、单独去掉管理页整页透明度动画、单独虚拟化模型列表。用 `gfxinfo framestats` 和 Perfetto 比较相同操作的慢帧。NSH trace 用于读取事件处理时间和挂载操作数，测试驱动关闭视口裁剪与分帧挂载。 [NSH 测试与跟踪](https://nsh.dev/docs/testing-and-trace/) · [测试驱动差异](https://github.com/longbridge/nsh/issues/519#issuecomment-6925018728)

### NSH 0.7.0 真机复测

2026-11-26，魅族 20 Pro，横屏 2400 × 1080。本轮分别测试 0.7.0（`3f8ecd8`）开发宿主和独立 ARM64 APK，两者均加载「陪伴待机」首页。每个版本测三轮，每轮六次语音表单展开或收起、六次模型与语音页切换。交互采样的帧间隔约 8.3 ms。

| 操作 | 0.5.0 开发宿主 P95 | 0.7.0 开发宿主 P95 | 0.7.0 独立 APK P95 |
| --- | ---: | ---: | ---: |
| 模型 ↔ 语音切页 | 53 ms | 24–32 ms | 7–15 ms |
| 语音表单展开或收起 | 40 ms | 31–42 ms | 10–22 ms |

开发宿主切页采到的最慢帧从 92 ms 降到 64 ms。表单结果仍有波动，0.7.0 开发宿主最慢采到 49 ms。旧开发会话与新开发会话在管理页分别挂载了 2,703 和 1,341 个原生视图。独立 APK 使用设备已有配置，模型目录未加载且选中豆包语音，窗口挂载 221 个视图。表中差异包含已访问页面、模型数据量、配置和构建类型的影响。

### Android 开发宿主单变量对照

2026-11-26，在同一台魅族 20 Pro 上覆盖安装相同包名和签名的三个 NSH 0.7.0 开发宿主变体。三个变体连接同一个 NSH 开发服务器，保留原应用数据，管理页均挂载 311 个原生视图。每个变体三轮，每轮六次切页和六次表单展开或收起。

| 变体 | 模型 ↔ 语音切页 P95 | 语音表单 P95 | Perfetto 中最慢 `Record View#draw()` |
| --- | ---: | ---: | ---: |
| 原开发宿主 | 48–57 ms | 38–65 ms | 30.86 ms |
| 仅将五个 NSH Rust crate 改为 `opt-level=1` | 48–53 ms | 34–48 ms | 30.44 ms |
| 仅将 `android:debuggable` 改为 `false` | 8 ms | 12–17 ms | 6.30 ms |
| 最后回装原开发宿主 | 48–61 ms | 42–48 ms | — |

`nsh run --release` 压缩脚本。Android 开发宿主仍启用 `android:debuggable`，原生库也沿用开发编译配置。关闭调试标志的 APK 与原开发宿主使用同一 Java DEX 和 Rust 原生库。单独优化 Rust 的结果与原包重叠。调试包的 CPU 采样可见 Android ART `CheckJNI`。此对照测量的是 Android 调试标志对该交互的整体影响。 [NSH 0.7.0 Android 构建源码](https://github.com/longbridge/nsh/blob/v0.7.0/crates/nsh-cli/src/rust_app.rs) · [Android JNI 扩展检查](https://developer.android.com/ndk/guides/jni-tips#extended_checking)

关闭调试标志后，真机仍可连接开发服务器。保存探针 TSX 后，同一宿主进程接收整包更新并显示新文案。建议将脚本重载与 Android 原生调试权限分开配置。日常界面联调用低开销开发宿主，需要附加原生调试器时启用 `debuggable`。实现成本集中在 Android 开发宿主的 manifest 与现有打包入口。

## TSX 与 Rust 的边界

迁移 Expo 时，应用选用 NSH TSX 重建双端界面，并保留已有的 TypeScript 业务与 Pi SDK。音频、蓝牙、相机、凭据和 SQLite 由原生模块承载。页面草稿与导航状态目前由 TSX 和应用 Store 管理。 [迁移调研](nsh-mobile-migration-research.md#1-结论与迁移条件) · [代码复用记录](plans/nsh-node-compat-and-pi-plan.md#61-现有模块处置矩阵保留-vs-迁移-vs-删除) · [运行时架构](nsh-runtime.md)

NSH 用同一个 Rust 引擎和 Android 原生视图承载 TSX 与 Rust 组件。把组件换成 Rust 可以省掉它的 JavaScript 执行，保持同一视图树和动画时，Android 主线程仍要记录相同的绘制指令。若 NSH trace 定位到某段 JavaScript 计算或渲染命令生成占用过高，可以通过带类型的接口单独迁入 Rust。重写整个 UI 还需迁移页面状态、交互测试与插件视图接线。 [NSH 架构](https://nsh.dev/docs/architecture/) · [Rust 组件接口](https://nsh.dev/docs/rust/#extending-a-rust-app-with-tsx)
