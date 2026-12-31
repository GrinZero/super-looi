# Super-LOOI NSH 设计规范 (Design System & UI Standards)

目标平台：原生 iOS 与 Android（仅支持横屏运行与验收；`headless` 作为行为测试宿主）。所有表现层颜色、圆角与状态样式统一由 [`theme.json`](theme.json) 的语义 Token（设计令牌）驱动（由 `pnpm check:guards` 机械拦截组件内硬编码色值）。

---

## 手机操控

横屏设置沿用系统权限卡片的按钮按压反馈。开启、申请授权和接管使用系统对话框的进退场，跟随系统减少动态效果设置。执行结果原位更新，后台副屏任务运行时主屏眼睛继续当前动画。

## 1. 核心设计原则：双舞台体验对齐与 OLED 省电基底

Super-LOOI 由 **前台桌宠主页（Frontstage Companion）** 与 **后台管理空间（Backstage Utility）** 两层组成，彻底摒弃高饱和霓虹青科幻 HUD（平视显示器）风格，统一采用温润、克制的低饱和器物语言：

1. **主页（桌宠陪伴页）常驻深色省电底**：
   - 作为长时间吸在底座上常亮运行的桌面伙伴，主页在**浅色（白天）与深色（夜间）模式下均保持深色基底**，兼顾 OLED 屏幕省电、防烧屏与隐藏物理屏幕黑框的无界感。
   - 白天与暗黑模式在主页上的差异，直接体现在**深色基底的深浅度**与**暖米色眼眸的色温/发光亮度**上（白天清朗抗环境反光，夜间沉入纯黑零功耗并压低眩光）。
2. **后台（管理设置页）采用明暗双主题工具界面**：
   - 后台承载 API Key 输入、OAuth 授权、家居连接与任务检视，遵循日常高频工具软件的阅读习惯：**白天（Light）采用方案 B「暖石日光（Warm Stone）」**，**暗黑（Dark）采用方案 A「中性锌灰（Neutral Zinc）」**。

---

## 2. 语义 Token 体系（单一事实来源：[`theme.json`](theme.json)）

全部精确色阶、圆角与字阶值直接以 [`theme.json`](theme.json) 为唯一事实来源，本文档不再手抄十六进制色表。双舞台的视觉分工如下：

- **前台桌宠舞台（`stage-*`、`eye-*`、`face-*`）**：浅色与深色均保持深炭/纯黑 OLED 底色，仅切换暖米发光眼眸（`eye-core` / `eye-halo`）与低饱和状态点缀（`stage-sage-*` / `stage-amber-*` / `stage-mist-*` / `stage-rose-*`）；72 表情扩展色见 [`super-looi-72-expressions-design.md`](../../docs/super-looi-72-expressions-design.md)。
- **后台管理与通用控件（`background`、`sidebar`、`card`、`popover`、`muted`、`accent`、`border`、`primary`、`verified`、`warning`、`destructive`）**：Light 采用「暖石日光（Warm Stone）」，Dark 采用「中性锌灰（Neutral Zinc）」。文本对比度全量校准满足 WCAG AA `>= 4.5:1`，并提供成对语义浅底/描边令牌（`verified-bg`/`verified-border`、`warning-bg`/`warning-border`、`destructive-bg`/`destructive-border`、`lighting-bg`/`lighting-border`）与舞台专属交互令牌（`stage-ring`、`stage-hover-bg`、`stage-popover`、`stage-popover-border`）。

---

## 3. 前台桌宠主页规范（`App.tsx` + `ui/RobotFace.tsx`）

### 3.1 纯净平面自发光圆眼渲染纪律
- 单一原生 `Canvas` 在居中的 `620 × 340` 逻辑坐标系内绘制：背景 `39 × 21` 微点阵、底部地平线微光、双圆眼、条件眉弧与表情嘴型。
- 背景纹理覆盖整屏；表情的缩放与中心位置根据系统安全区实时计算，横屏时避开两侧的摄像头挖孔或刘海。
- **严禁拟真眼球化（Uncanny Valley 防护）**：
  - 圆眼采用**纯净暖米色平面自发光（`eye-core`）或 `<=8%` 极轻微柔化**，搭配外圈柔和同色微光晕（`eye-halo`）。
  - **禁止绘制左上角亮白高光圆斑（Specular Glint），禁止绘制底部深黑立体阴影框**，杜绝“潮湿假眼珠/白翳反光”观感。
  - 圆眼半径必须等比缩放，严禁压扁为椭圆；`neutral` 与 `speaking` 状态严禁绘制眉弧。
- **表情嘴型**：聆听和说话时保持微笑，嘴型不随麦克风或播放音量切换；思考、休眠与警觉使用各自的表情嘴型。

### 3.2 外围三区轻量胶囊
- **左上（状态呼吸区）**：状态圆点（LIVE 通话中为 `verified`，其余为 `eye-core`）+ `12pt` 状态短语（`陪伴待机` / `实时聆听中` / `Agent 思考中` / `LOOI 说话中`）。
- **右上（主控胶囊组）**：轻量声波圆形胶囊（`testID="voice-toggle"`，通过四柱声波纹、连接三点与播放中断方标及语义色表达实时通话状态，不叠加冗长文字）、`对话`（展开顶栏下方内联输入栏 `askBar`）、`连接`（`testID="connection-settings"`，一键进入全屏后台管理空间）。
- **底部（唤醒引导 / 字幕胶囊）**：待机未关闭引导前显示对称 7 阶声波纹与 `( 说 Hey LOOI 唤醒我 · 轻触开启 LIVE 对话 )`；有活跃转写或回复时切换为字幕胶囊。长回复在有高度上限的正文区域内上下滑动，轻触胶囊从头查看完整回复。

---

## 4. 后台管理空间规范（「结构 3」· `ManagementShell`）

后台取代多层模态弹窗堆叠，将「文本模型」「实时语音」「决策模型」统一收口至一级导航 **`模型`** 下的同一现代化分栏工作台，并与 **`家居`**、**`底座`**、**`任务`**、**`定时`**、**`插件`**、**`设置`** 共同构成七个一级模块。

### 4.1 三段式横屏空间骨架（`ManagementShell`）

各区域背景铺到屏幕边缘，安全区只约束内容：导航轨向左侧挖孔区延伸，内部导航保持 `80pt` 宽；顶部操作栏背景和底部分隔线延伸到右边缘，控件避开右侧安全区；导航轨背景与竖向分隔线贯穿到底部，工作区内容避开底部安全区。Android 额外上报的挖孔补偿与系统安全区一并在这些区域内部消费。
- **第一段：左侧极窄导航轨（`80pt` 宽，`bg-sidebar` + 右侧 `1px` `border-border`）**
  - **顶部返回锚点**：`44 × 44pt` 微缩桌宠按钮，内部固定采用 `stage-bg` 深色底与两枚 `eye-core` 暖米圆点（唯一保留前台深色桌宠特征的门户按钮），点击即刻返回全屏桌宠主页。
  - **中部模块导航**：垂直排列 `模型`、`家居`、`底座`、`任务`、`定时`、`插件`、`设置` 7 个一级入口（触控热区 `>= 44 × 44pt`；底座吸合就绪或家居在线、存在活跃定时规则时显示 `verified` 绿点，存在 `unconfirmed` 定时规则或待审批调度交互时优先显示 `warning` 黄点）。
  - **底部状态点**：展示本机运行时就绪状态。
- **第二段：顶部横向上下文栏（`48pt` 高，`bg-card` + 底部 `1px` `border-border`）**
  - 承载当前模块的顶级子视图切换、轻量状态摘要与右侧 `返回` 按钮，避免多层大胶囊上下堆叠挤占 `390pt` 矮横屏纵向工作区：
    - **`模型`（统一工作台 · 文本 / 语音 / 决策）**：顶栏左侧使用 NSH 原生 `<Tabs>` 弹簧滑块分段器切换 **`文本模型`**、**`语音模型`** 与 **`决策模型`**（`h-11` 触控热区、同心圆角 `bg-card` 滑块指示器及各自就绪圆点），顶栏右侧仅在当前激活子空间存在已生效配置时展示克制的单行状态摘要胶囊。下方工作区遵循「左暖石底（`bg-background`）+ 右纯白工作区（`bg-card`）+ `1px` `border-border` 分割线」：
      - **文本模型**：采用「角色分配（主 / 子 / 小三层与显式回退）」+「提供商连接（默认仅内置自定义 API，安装 `provider-*` 插件后扩展各厂商通道）」二级结构（详见 §10.2）。
      - **语音模型**：左 `flex-[4.2]` `bg-background` 对话舞台（状态徽章、15 柱声波条、2xl 会话大标题、双行转写与同页对话动作）+ 右 `flex-[5.8]` `bg-card` 配置检视器（`语音服务` 流式网格选择器支持 `doubao`/`moss`/`openai`/`cascaded`、官方指南链接、钥匙串凭据抽屉、`音色` 试听与 `Hey LOOI 自动唤醒` 开关）。
      - **决策模型**：左 `160pt` 暖石底服务商清单（`TypeSafe · Jev`、`OpenAI`、`Google`、`自定义`）+ 右 `flex-1` 纯白单一聚焦配置面板。
    - **`家居`**：顶栏使用共享 `ModelSegmentedTabs` 切换 `我的设备` 与 `服务绑定`（右侧按子页按需提供刷新图标按钮或 `停用家居` 轻操作按钮）；服务绑定页内按 `米家直连`、`Home Assistant`、`离线演示` 三源切换，采用原生 `<Menu>` 与 `ToggleSwitch`。
    - **`底座`**：顶栏使用共享 `ModelSegmentedTabs` 切换 `蓝牙底座` 与 `模拟体验`，右侧提供 `扫描附近底座` 图标按钮；忘记已保存底座须经原生 `AlertDialog` 二次确认；前台桌宠主页不叠加任何“底座已吸合 / 急停”胶囊，保持 100% 桌宠沉浸感。
    - **`任务`**：通过顶部胶囊分段器切换 **「清单（Checklist）」**（默认）、**「会话（Sessions）」** 与 **「文件（Files）」** 三个保活双栏子页（详见 §7）。
    - **`定时`**：顶栏 `SchedulesContextBar` 左侧切换 `规则 · N` 与 `勿扰时段`（实时处于勿扰中附带状态圆点），右侧放置 `自动跟进` 开关胶囊与 `+ 新建规则` / `+ 添加时段` 主按钮。规则与勿扰均采用横屏双栏独立 `<Scroll>`（详见 §9）。
    - **`插件`**：目录态在首行并排紧凑搜索框与凹槽分类选择器，下方响应式两栏（`< 960pt`）或三栏（`>= 960pt`）卡片网格；详情态在顶栏展示面包屑返回、图标/版本徽章、启用开关及 `⋯` 更新/卸载原生 `<Menu>`。
    - **`设置`**：展示 `通用设置` 标题，分卡片承载外观、系统权限、多语言、任务审批模式与长期记忆开关。
- **第三段：下方平衡双栏工作区（`flex-1 min-w-0 min-h-0`）**
  - 左栏与右栏分担当前模块的表单、状态与列表内容；`底座` 页严禁展示 UUID、dBm 数值、GATT 寄存器地址或握手日志，右栏采用双内嵌卡片承载 **360° 无极变向摇杆轮盘**、**纵向头部俯仰连续滑杆（`25°–85°`）**与底部**补光灯开关及无极亮度滑杆（`0%–100%`）**。
  - 外层窗口严禁整体滚动；横屏 `390pt` 视口下保持紧凑表单密度使主操作首屏完整可见，列表或长内容仅在所属卡片内部独立挂载 `Scroll`。

### 4.2 产品专属视觉与审批准则

通用 NSH 组件规范（平面色阶边界、整块填充禁用侧条、44pt 触控热区、单区域最多 1 个 `primary` 按钮及无障碍降级）遵循 NSH Design Guides；产品特有补充约束如下：

- **字体分工**：系统 UI 字体用于常规文案，`font-mono` 专用于 API Endpoint、Model ID、OAuth 设备码、命令回执与 SHA-256 摘要。
- **高危审批门禁**：模态 `Dialog` 仅用于短促关键决策（`approval`、`question`、完整长回复）；高危审批必须列出操作类型、目标路径或命令参数（文件写入展示完整待写入内容），单次允许仅对当次会话有效。

### 语音服务官方文档入口

- 「语音服务」标题右侧提供「官方文档 ↗」，目标随当前服务商切换，未配置凭证时也可打开；通过系统浏览器访问对应实时语音指南。
- 使用共享 `ExternalLink`，保留 link 无障碍语义、键盘激活与至少 48pt 触控热区；浅色、深色均使用语义颜色。
- 动效：hover / pressed 背景沿用 muted 色阶，使用 150ms 颜色过渡；切换服务商立即更新链接目标及无障碍名称。

---

## 5. 横屏可变形首屏舞台规范（Morphable First-Screen Stage · `ui/stage/MorphableStage.tsx`）

当具身前台插件（如桌游裁判、视觉伴随、空间协作）通过 `ctx.stage.usePresentation(...)` 请求首屏舞台租约时，前台主页在不卸载单实例 `<RobotFace />` 的前提下完成空间连续变形：

1. **五种姿态（`FaceStagePosture`）与单实例连续性**：
   - `full`：默认全屏陪伴态，圆眼居中铺满安全区。
   - `floating_top`：缩放至 `0.20–0.36`（`pill` 默认 `0.32`，`frameless` 支持缩至 `0.20–0.24` 嵌入顶栏中央净空区，不额外挤压下方 `StageCanvas` 纵向空间），自动避让右上角主控胶囊组，支持 `pill`（`elevated-glass` + `stage-pill-border`）或 `frameless` 外框。
   - `docked_corner`：缩放至 `0.20–0.42`（默认 `0.28`）停靠于顶栏下方的 `top_left` 或 `top_right` 安全区角落，绝不与顶栏系统控制柄重叠。
   - `split_left`：左栏保留伴随表情（比例 `0.28–0.52`，默认 `0.38`），右栏让渡给插件 `StageCanvas` 交互画布；当插件提供 `StageCompanion` 槽位时，左栏表情中心上移为 `leftCompanion` 区域让出表情正下方伴随文案与胜负主标题空间。
   - `minimized_pill`：极简胶囊态（缩放 `0.22`）悬浮于顶部中央，为底部大抽屉或画布留出最大纵向交互空间。
2. **四类插件插槽、顶栏单行化与故障熔断隔离**：
   - `StageCanvas`（`zIndex: 10`）、`StageCompanion`（`split_left` 左栏下方，复用 `StageCanvas` 边界隔离）、`StageCapsule` 与四档位 `StageDrawer`（`closed` / `peek` / `medium` / `large`，`zIndex: 25`）分别包裹在独立 `<ErrorBoundary>` 内；任一插件视图抛错立即触发 `exitPluginStage` 自动复位至 `{ kind: "full" }` 并弹出轻量提示，保障 LOOI 主表情永不崩溃。
   - 当 `PluginStagePresentation.capsulePlacement === "top_bar"` 时，`<StageCapsule />` 直接替换顶栏左侧通用状态文字，避免顶栏与悬浮胶囊双行堆叠；当 `drawer` 处于 `large` 遮挡 `StageCanvas` 时自动隐藏底层画布防止半透明重影。
3. **宿主安全不变量（Unblockable Host Safety Bar）**：
   - 顶栏右侧主控胶囊组（`退出舞台`、`LIVE 语音`、`对话`、`连接设置`）固定处于最高栈层（`zIndex: 40`），外层布局容器统一使用 `pointerEvents: "box-none"`，确保插件画布可正常点按且任何插件视图均无法遮挡或拦截宿主退出与安全控制。
   - 在 `hideDefaultDock: true` 或 `StageDrawer` 展开期间，宿主 Layer 40 底部 `ResponsePreview`（`subtitle-capsule`）一律保持隐藏，严禁在插件交互面板底部盖上全局字幕胶囊或吞掉触控。

### 5.1 首屏舞台动效清单（Motion Inventory）

| 触发场景（Trigger） | 动画属性（Animated Channels） | 曲线 / 弹簧参数（Curve / Spring） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- | :--- |
| `FaceStagePosture` 五态空间切换 | 单实例表情层 `translateX`、`translateY`、`scale` 与胶囊外框（零宽高重排） | 位移与缩放使用原生 `AnimatedValue.spring`（`stiffness: 280, damping: 30, mass: 1`，近似临界阻尼无回弹）；胶囊外框 `opacity` 使用 `AnimatedValue.timing (180ms easeOut)` | 跳过动画直接 `.set(target)` 瞬时到位 |
| `StageDrawer` 档位切换与手势松手吸附 | 抽屉 FLIP `translateY` + 底部同色连续延展裙边（结合 `PanEvent.velocity.y` 速度投射与 `cancelled` 回弹） | 原生 `AnimatedValue.spring`（`stiffness: 320, damping: 32, mass: 1`） | 跳过弹簧直接 `.set(0)` 瞬时吸附 |
| `StageCanvas` / `StageCompanion` / `StageCapsule` 挂载入场 | 容器 `opacity` | `createMotion({ enter: "fadeIn", duration: 180 })` 原生淡入 | 自动跳过淡入瞬时呈现 `opacity: 1` |
| 顶栏 `退出舞台` 胶囊点击反馈 | 按压态透明度 `active:opacity-75` | 系统即时触控反馈 | 保留即时明度对比反馈 |
| 回复正文更新、滑动及打开详情 | 正文位置、胶囊按压态 | 正文实时更新，滑动沿用原生 `Scroll`，点击沿用 `active:opacity-75`，详情沿用 `Panel` 的即时切换 | 保留原生滚动及即时触控反馈 |

---

## 6. 具身桌游舞台与防窥交互规范（Embodied Tabletop Stage · `werewolf-judge`）

面向 6–12 人线下桌面聚会，LOOI 作为居中具身法官承载 **本机首屏触控** 与 **局域网手机扫码副屏** 双模体验，所有视图严格受控于 `844 × 390` 横屏安全区与 `theme.json` 语义令牌：

### 6.1 双舞台色彩分工、顶栏一体与线性图标系统
- **前台首屏插槽（`StageCapsule` / `StageCompanion` / `StageCanvas` / `StageDrawer`）**：采用不透明哑光深炭舞台面板（`stage-panel`、`stage-tile`、`stage-pill-border`、`stage-fg`、`stage-pill-fg`、`stage-muted`）配合 `1px` 细分割线消除层层套卡。主行动提交按钮统一使用暖米实心填充（`bg-eye-core text-stage-bg`，或女巫毒杀态使用 `bg-eye-core text-stage-rose-ink`）。阵营与牌局状态仅在关键判断处点缀低饱和舞台令牌：已入座/已投票/好人使用 `stage-sage-bg` / `stage-sage-border` / `face-sage-core`，警徽与当前发言/选中项使用 `stage-amber-bg` / `stage-amber-border` / `face-amber-core`，神职技能提示使用 `stage-mist-bg` / `stage-mist-border` / `face-mist-core`，狼人/毒药/出局/告警使用 `stage-rose-bg` / `stage-rose-border` / `face-rose-core`，且每项状态均同时具备文字或矢量图标标识（绝不只靠颜色区分）。
- **顶栏一体化胶囊（`capsulePlacement: "top_bar"`）**：全阶段在宿主顶栏左侧单行展示语义状态圆点、阶段短标、必要副信息（如 `存活 X/N` 或预设名）与右侧紧凑圆形快捷图标按钮（重播 `replay`、语音播报/静音 `speaker_on`/`speaker_off`、更多菜单 `more_dots`），将 `390pt` 矮横屏纵向工作区全部还给游戏面板。`狼人自爆`、已绑定副屏座位 `#k 解绑`、`提前结算（未投记弃票）`、`规则与配牌设置`、`终止本局` 与 `退出狼人杀` 统一收口于 `[⋯]` 原生 `<Menu>`，破坏性动作由原生 `AlertDialog` 二次确认。
- **矢量线性图标（`WerewolfIcons`）**：通过 `<Canvas>` 统一绘制 8 角色线性图标及舞台常用图标（防窥闭眼盾、长按手势、毒药烧瓶、声波纹、勾选圆标、等待时钟、Wi-Fi 弧线、匿名头像剪影），严禁在 JSX 中堆砌大面积高饱和 Emoji 替代图标。
- **扫码二维码表面（`<QrCodeCanvas />`）**：共享于 [`ui/QrCodeCanvas.tsx`](ui/QrCodeCanvas.tsx)（支持 ISO/IEC 18004 Versions 1–9 至 230 字节 UTF-8 载荷及 BCH 版本块，由狼人杀局域网副屏与飞书一键扫码绑定共用），固定使用 `token("face-ivory-core")` 绘制 4 模块静区浅底、`token("stage-bg")` 绘制深色码点，保证浅色与深色系统外观下均维持高反差深码浅底极性，手机相机与微信／飞书扫一扫无需反色识别即可秒扫；默认作为语义 `<Button>` 触发器，轻点后弹出居中横屏 `<Dialog>`（`rounded-2xl` 容器、`maxHeight` 安全区封顶、右栏内置 `<Scroll>` 兜底），`844 × 390` 横屏下码面尺寸为 `256 × 256pt`，点击遮罩/放大码面/`Esc`/返回键或「收起二维码」即可关闭。
- **飞书连接器配置页（`FeishuSettingsView`）**：严格沿用横屏双卡片独立 `<Scroll>` 骨架与 `theme.json` 语义令牌；左栏主路径为「扫码一键绑定」（区域选择 → `LoadingIndicator` 请求态 → `<QrCodeCanvas />` + 同机「在飞书中打开」/「复制链接」/「取消」→ 授权成功/过期/拒绝态结构化反馈），已有应用手动配置 `App ID` / `App Secret` 收纳于默认折叠的 `min-h-11` 展开行内；同一决策区至多 1 个 `primary` 按钮，动效遵循 `reduceMotion()`（`LoadingIndicator` 静止、`Dialog` 使用 `"none"`、`transition-colors duration-150`）。
- **后台配置页（`WerewolfSettingsView`）**：严格沿用 `ManagementShell`（左侧 `80pt` 导航轨）与 `PluginsContextBar`（顶部面包屑、图标、版本徽章、视觉追踪就绪胶囊、启用开关）以及左右双卡片独立 `<Scroll>` 布局（`background`、`card`、`muted`、`border`、`foreground`、`muted-foreground`），融入角色线性图标、阵营配比摘要（`X 狼 · Y 神 · Z 民`）、单边框分隔行与扁平 `SwitchRow variant="flat"`。

### 6.2 防窥门禁（Hold-to-Reveal Privacy Shield）与键盘/无障碍双通道
- 发牌看牌（`dealing`）与本机黑夜行动面板（`night_guard` / `night_wolf` / `night_witch` / `night_seer`）默认覆盖不透明防窥门禁层，未解锁前底层不渲染敏感目标信息。
- **触屏按住防窥**：基于语义 `<Button>` 的 `onPressDown` 与 `onPressUp` 实现——手指按住（持续 `>= 220ms`）期间揭开底牌或夜晚技能盘；手指抬起或滑出瞬间 **`0ms` 瞬时闭合遮罩**，杜绝递手机或闭眼瞬间的余光泄密。
- **键盘与辅助功能等价路径**：轻点或键盘 `Enter` / `Space` 激活（`< 220ms`）切换至显式展开态并提供独立 `44 × 44pt`「隐藏底牌 / 锁定遮罩」按钮；点击「记住了，下一位」或提交夜晚技能时同步强制归零门禁状态。

### 6.3 狼人杀舞台完整动效清单（Motion Inventory）

设置页的「历史对局」沿用 `ActionButton` 的按压与焦点反馈。历史页使用全屏 `Dialog` 淡入淡出，开启减少动态效果时即时切换。空态插画随页面一起出现，顶栏返回和空态主按钮使用舞台色令牌，按压反馈为不透明度变化。关闭后回到原设置页。

有已结算记录时，历史页在同一深色舞台中按结束时间倒序显示列表。横屏卡片从左到右呈现日期与时间、板子与胜负、公开名场面。列表随页面进入，内容更新时就地显示。

| 状态变化类别（Category & State Change） | 原生动效工具与令牌参数（Tool & Motion Tokens） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- |
| **1. 按压与悬停（Press & Hover）**：座位砖块、操作按钮、预设胶囊、分段项与二维码触发卡 | 悬停/边框色阶过渡 `transition-colors duration-120`；按压反馈 `transition-transform duration-180 active:scale-[0.97]` + 明度加深，禁用态屏蔽按压缩放 | `motion-reduce:active:scale-100`，仅保留即时明度与边框色阶切换 |
| **2. 图标与标签切换（Glyph & Label Swap）**：顶栏阶段状态点、播报/静音图标切换、计时器「暂停 / 继续」、`StageCompanion` 法官台词更新 | 倒计时 `01:00` 与 `X / N` 计数采用 `tabular-nums` 等宽数字防抖动；左栏 `StageCompanion` 文案及语音状态角标采用 `180ms` 淡入切换 | 瞬时更新数字与图标，无闪烁 |
| **3. 选中态滑动（Sliding Selection）**：开局准备载体切换（`本机防窥 | 手机副屏`） | 单一选中背景滑块通过 `createAnimatedValue` `timing(targetX, { duration: 240, easing: "easeInOut" })` 在等宽槽位间平滑滑动 | 直接 `.set(targetX)` 瞬时落位 |
| **4. 内容入场与离场（Arriving & Leaving Content）**：阶段画布切换、副屏扫码座位就绪打勾、终局全员底牌揭晓 | 画布容器 `createMotion({ enter: "fadeIn", duration: 180 })`；扫码座位就绪与终局底牌网格采用 `180ms–240ms` 轻量淡入（列表/网格上限封顶） | 跳过淡入动画，阶段面板与全部座位/底牌瞬时呈现 |
| **5. 浮层与防窥盾开合（Opening & Closing Surface）**：长按防窥盾揭开/闭合、`[⋯]` 原生 `<Menu>`、狼人自爆确认 `<Dialog>`、二维码点击放大 `<Dialog>`、原生 `AlertDialog` | 揭开防窥盾时内容层 `180ms easeOut` 呈现；**松手遮蔽时 `0ms` 瞬时闭合遮罩（安全优先）**；`<Menu>` 从顶栏按钮锚点展开/收起；`<Dialog animation={reduceMotion() ? "none" : "fade"} />` | 揭开、遮蔽、菜单与弹窗均为 `0ms` 瞬时显隐（`motion-reduce:active:scale-100`） |
| **6. 用户触发的布局变形（Layout Change）**：阶段推进驱动 `floating_top`（顶栏微缩眼眸）↔ `split_left`（左伴随右画布）↔ `full`（副屏闭眼守夜）连续过渡 | 复用宿主 `MorphableStage` 单实例 `AnimatedValue.spring`（`stiffness: 280, damping: 30, mass: 1`） | 宿主自动 `.set(target)` 瞬时切换姿态 |
| **7. 拖拽与松手释放（Drag & Release）**：`lan_companion` 夜间闭眼态可拖动的底部 `StageDrawer` peek 提示条 | 拖拽过程 `1:1` 跟随手指，松手按 `PanEvent.velocity.y` 投射吸附至最近档位（`stiffness: 320, damping: 32`） | 松手直接瞬时吸附目标档位 |
| **8. 加载与进度（Loading & Progress）**：终局 AI 法官复盘后台生成中、暗票收集横向进度条 | AI 复盘生成中复用共享 `<LoadingIndicator />` 旋转圆弧进度环；暗票进度条随收到票数比例平滑更新宽比 | `<LoadingIndicator />` 自动停转静止展示，进度条直接落位 |
| **9. 实时连续状态（Live & Continuous）**：白天/警上发言 `<Canvas>` 环形倒计时弧、发牌前摄人脸对准环 | `<Canvas>` 进度弧随剩余秒数连续绘制，最后 `10s` 切换 `token("warning")` 语义色；人脸对准就绪时外环切换 `token("verified")` | 倒计时弧按整秒离散步进更新，不播放呼吸脉冲 |
| **首夜倒计时** | 全员领牌后，等宽数字原位逐秒更新。「上一位」沿用按压反馈，入夜沿用阶段切换动效。 | 数字直接更新，阶段即时切换。 |

### 历史与逐轮复盘动效

| 触发 | 样式与反馈 | 减少动态效果 |
| --- | --- | --- |
| 历史卡、轮次、名场面、展开和返回按钮 | 150ms 明度、底色与选中描边过渡，焦点环即时显示 | 即时更新样式 |
| 打开历史或终局复盘 | 复用全屏 Dialog 淡入淡出，列表与详情切换时保留列表滚动 | 即时切换 |
| 切换轮次、翻开一夜、查看票型 | 新内容 150ms 淡入，标记对应选中轮次和展开状态 | 即时显示内容 |
| 卡片菜单、删除确认 | 锚定菜单，复用 Dialog 淡入淡出，删除后同一列表重新布局 | 菜单及确认即时开合 |
| 加载详情、生成点评、出现错误 | 复用 LoadingIndicator，结果及错误在同一区域更新 | 进度图标静止 |

## 7. 任务界面（清单、会话与文件）设计规范与动效清单

任务空间（`nav-tasks`）采用横屏双栏主从视图（宽屏 `>=600pt`），通过顶部胶囊栏共享 [`ModelSegmentedTabs`](ui/ModelPrimitives.tsx) 切换 **「清单（Checklist）」**（默认落点）、**「会话（Sessions）」** 与 **「文件（Files）」** 三个保活子页：

1. **「清单（Work Items Checklist）」**（[`WorkItemsSpaceView`](ui/WorkItemsSpaceView.tsx)、[`WorkItemDetailPane`](ui/WorkItemDetailPane.tsx)、[`WorkItemDialogs`](ui/WorkItemDialogs.tsx)）：
   - 左侧 `flex-[3.8]` 使用 `bg-background` 作为浏览列表区：顶部 4 枚单行横向过滤胶囊（`全部` / `进行中` / `待确认` / `已完成`，数字使用 `tabular-nums`，`待确认 > 0` 附带 `bg-warning` 小圆点），列表行采用完整圆角背景块选中（`rounded-xl border border-border bg-card`），**禁用左侧竖条**；行内紧凑展示状态点+标签、创建时间（右侧 `tabular-nums`）、标题、`completed/total` 标准进度、云端环境名或阻塞提示。
   - 右侧 `flex-[6.2]` 使用 `bg-card` 承载固定顶栏 + 独立滚动详情体 + 固定底部推进栏：
     - 顶栏含标题（`role="header"`）、状态机下拉选择器（`SelectField`，支持 `todo | in_progress | waiting_cloud | needs_user | done | cancelled`）与 `[⋯]` 原生 `<Menu>`（编辑 / 删除，删除经 `AlertDialog.show` 二次确认）。
     - 若处于 `needs_user` 或存在 `blocker`，顶栏下方显式呈现 `border-warning` 阻塞横幅；其余状态展示下一步动作提示。
     - 详情体按用户核心认知顺序纵向排布：**完成标准清单**（单行整卡点击勾选 + 内联快速新增）、**关联会话入口**（`agent_run` 直跳「会话」子页定位链路、`main_chat` 切回主会话、`schedule_rule` 跳转定时规则、`codex_cloud`/`agy_cloud` 复制线程 ID 或打开链接）、**活动记录时间线**（支持可选技术细节按行展开与等宽字体查看）。
     - 底部固定推进栏支持输入补充指令或一键**「由 LOOI 继续推进」**（命中唯一 `primary` 主按钮），若含云端会话则旁置只读云端状态刷新图标按钮；同步处理 `insets().bottom` 与 `keyboardFrame().height` 避让。
   - 左侧栏 `nav-tasks` 徽标遵循最高优先级信号：`needs_user` 亮 `bg-warning`，否则有 `in_progress` / `waiting_cloud` 亮 `bg-verified`。
2. **「会话（Sessions）」**（[`TasksSpaceView`](ui/TasksSpaceView.tsx)）：完整保留既有执行记录分页与全链路观测详情（总览 / 执行 / 回执）。

3. **「文件（Files）」**：左侧按修改时间展示工作区与导出文件，按虚拟路径选中，右侧独立滚动预览。iOS 在预览顶栏提供系统分享，刷新时向「文件」App 写入副本。

### 任务与工作项动效清单

| 触发 | 样式与反馈 | 减少动态效果 |
| --- | --- | --- |
| 切换「清单 / 会话 / 文件」顶部标签 | `ModelSegmentedTabs` 原生弹簧白卡指示器滑动，双层 `RetainedPage` 保活滚动与草稿 | 指示器与页面直接切换 |
| 文件行悬停、按压与选中 | 整行底色过渡 150ms，按压降低透明度，焦点显示描边 | 即时变色 |
| 加载文件、切换预览、同步状态变化 | 列表和预览保持双栏位置，文字与计数就地更新，避免阅读位置随过渡移动 | 同左 |
| 刷新、分享与复制 | 沿用按钮按压反馈与忙碌态，分享面板交由 UIKit 呈现及关闭 | 按钮即时反馈，面板遵循系统设置 |
| 点击过滤胶囊（`全部` / `进行中` / `待确认` / `已完成`） | `150ms` 轻微缩放（`active:scale-[0.97]`）+ 选中实心主色填充切换 | `motion-reduce:active:scale-100`，即时变色 |
| 选中工作项或会话列表行 | 整块圆角底色（`bg-card` / `bg-muted`）在 `120ms` 内过渡，行高与左列宽保持稳定 | 直接切换底色 |
| 勾选完成标准复选框 | 选框底色（`bg-card` ↔ `bg-primary`）与文本色 `150ms` 过渡，`completed/total` 原地等宽数字更新 | 即时完成勾选与数值更新 |
| 展开活动明细 / 弹出新建编辑弹窗 / 卡片菜单 / 删除确认 | 活动明细就地展开；`<Dialog>` 使用 `180ms` 淡入与键盘高度让位；`<Menu>` 与 `AlertDialog` 从锚点开合 | `<Dialog animation="none" />`，菜单与明细瞬时显隐 |
| 云端刷新 / 执行回执与状态到达 | `LoadingIndicator` 提示刷新进度，状态、活动项与关联会话在当前面板就地增量更新 | 进度指示静止展示，内容即时更新 |

---

## 8. 监控视频全屏视图与动效清单

面向智能家居摄像头的实时监控查看，采用独立内聚组件 [`CameraMonitor`](ui/CameraMonitor.tsx) 统一管理内联预览与全屏观看状态：

1. **单实例原生视频交接（Zero-Reconnect Surface Handoff）**：
   - 当存在活跃 `sessionId` 时，内联视口整块作为单一语义 `<Button>` 热区（右下角叠加 `pointerEvents: "none"` 的 `bg-glass-bg` + `border-stage-pill-border` 放大角标，严禁嵌套交互控件）。
   - 进出全屏不销毁底层会话，严格保证同一时刻全树仅挂载 1 个 `<CameraVideo>` 实例（非全屏挂载内联节点，全屏挂载 `<Dialog>` 内节点）。
2. **全屏承载层与深色舞台 HUD**：
   - 使用 `<Dialog presentation="fullScreen" statusBar={{ hidden: true, animated: true }} android={{ statusBarTranslucent: true }} closeOnEscape={true} closeOnSwipe={false} closeOnBackdropPress={false} />`，基底采用 `bg-stage-bg`（OLED 深炭/纯黑底），视频铺满 `absolute inset-0` 并维持原始宽高比居中渲染。
   - 顶部左/右胶囊（状态/摄像头名称/分辨率、重连、退出全屏）与底部状态及可选云台四向控制盘（`136 × 136pt`）统一遵循模态内部 `safeAreaInsets()` 安全区避让，颜色全部取自 `theme.json` 语义令牌（`stage-bg`、`stage-panel`、`stage-tile`、`glass-bg`、`elevated-glass`、`stage-pill-border`、`stage-pill-fg`、`stage-pill-muted`、`stage-fg`、`stage-muted`、`eye-core`、`verified`、`warning`、`destructive`、`ring`）。
   - 正在流畅播放且未操作云台时，HUD（Heads-Up Display，平视叠层控件栏）在 4 秒无交互后自动隐藏；轻触画面可即时显隐，连接中、缓冲中、断流出错或云台转动期间锁定显示。

### 8.1 全屏监控动效清单（Motion Inventory）

| 状态变化类别（Category & State Change） | 原生动效工具与令牌参数（Tool & Motion Tokens） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- |
| **1. 按压与悬停（Press & Hover）**：内联全屏触发卡与放大角标、全屏 HUD 重连/退出/恢复按钮、全屏云台方向按钮 | 内联触发卡使用 `transition-opacity duration-150 active:opacity-80`；HUD、恢复与云台按钮统一使用 `transition duration-150 active:scale-[0.95]` 与悬停底色提升，禁用态保持静止 | `motion-reduce:active:scale-100`，仅保留即时明度/边框反馈 |
| **2. 图标与标签切换（Glyph & Label Swap）**：全屏顶部状态圆点与播放/缓冲/异常文案、分辨率 `tabular-nums` 等宽数字、云台转动中提示 | 文本与状态点在固定容器高度内就地更新，数字使用 `tabular-nums` 防止横屏抖动 | 瞬时更新状态点与文案 |
| **3. 选中态滑动（Sliding Selection）**：本视图无 | 无 | 无 |
| **4. 内容入场与离场（Arriving & Leaving Content）**：无流占位（加载/错误）与实时画面切换 | 容器随 `sessionId` 条件就地切换，状态文案与操作按钮稳定居于视觉中心 | 瞬时切换状态内容 |
| **5. 浮层开合（Opening & Closing Surface）**：全屏 `<Dialog>` 开合、全屏 HUD 控制栏显隐（点击画布或 4 秒无操作自动收起） | 全屏 `<Dialog animation={reduceMotion() ? "none" : "fade"} />`；HUD 容器绑定单一 `AnimatedValue` 驱动 `opacity`：`timing(1, { duration: 180, easing: "easeOut" })` 展开、`timing(0, { duration: 150, easing: "easeIn" })` 收起 | `<Dialog>` 使用 `"none"`；HUD `opacity` 直接 `.set(0 / 1)` 瞬时切换 |
| **6. 布局变形（Layout Change）**：本视图无（通过互斥单实例交接而非宽高变形过渡） | 无 | 无 |
| **7. 拖拽与松手释放（Drag & Release）**：本视图无（禁用模态下拉误关） | 无 | 无 |
| **8. 加载与进度（Loading & Progress）**：连接视频中、缓冲中、云台转动提示 | 复用共享 `<LoadingIndicator stage={true} />` 旋转圆弧进度环（全屏顶部/左下角使用 `inline={true}` 紧凑样式） | `<LoadingIndicator />` 自动停转静止展示 |
| **9. 实时连续状态（Live & Continuous）**：`CameraVideo` 原生硬解码视频帧渲染 | 原生层（iOS `AVSampleBufferDisplayLayer` / Android `TextureView` + `EGLSurface`）按视频流帧率渲染，切换画布时立即重绘最新保留帧避免黑屏 | 视频实流按原生解码帧率正常播放，HUD 与辅助提示无闪烁 |

---

## 9. 「定时（Schedules）」空间与多任务审批队列规范（`ui/SchedulesSpaceView.tsx`）

1. **多任务交互审批队列（`pendingInteractions`）**：
   - 取代单槽交互状态，按 `(taskId, id)` 维护队列并优先展示 `"foreground"` 前台任务交互，其次展示 `"schedule"` 后台定时规则交互。
   - 任一任务结算或取消时仅通过 `clearInteractionsForTask(taskId)` 移除该任务对应交互，严禁清空并发运行中其他任务的待审批弹窗。
   - 全局审批 `Panel` 顶部在排队数量 `> 1` 或来源为 `"schedule"` 时展示归属条（如 `定时任务 · <ruleTitle>`）与等宽排队计数徽章（`1 / N`，`fontVariant: ["tabular-nums"]`），拒绝/停止按目标 `taskId` 精准路由至 `respondTask` 或 `cancelTask`。
2. **布局与视觉约束**：
   - 全部颜色读取 `theme.json` 语义令牌（零硬编码色值、常规卡片零阴影、圆角填充选中态禁止单侧边条、`>= 44 × 44pt` 触控热区）。
   - 横屏规则子视图左列表 / 右检视器按 `42% / 58%` 比例划分并各自挂载独立 `<Scroll>`；勿扰子视图左栏配置 / 右栏多时段列表；数字与时间统一使用 `tabular-nums`。

### 9.1 「定时」空间动效清单（Motion Inventory）

| 状态变化类别（Category & State Change） | 原生动效工具与令牌参数（Tool & Motion Tokens） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- |
| **1. 按压与悬停（Press & Hover）**：规则行、筛选胶囊、按钮、星期选择器 | `active:opacity-70 transition-colors duration-150 motion-reduce:transition-none`；列表行加深背景（`hover:bg-secondary` / `bg-muted`），`ActionButton` 与胶囊统一使用透明度按压反馈 | `motion-reduce:transition-none`，色阶与按压反馈瞬时响应 |
| **2. 图标与标签切换（Glyph & Label Swap）**：状态点、规则数、`立即运行` 图标、下次触发时间 | 计数与时间使用 `tabular-nums` 防抖动；`立即运行` 加载态复用 `IconButton` 原生 `createMotion` 旋转动效 | 立即切换文案与静态图标，停转 |
| **3. 选中态切换（Sliding / Selection）**：顶栏 `规则 / 勿扰时段`、来源筛选、规则列表行、触发类型与策略切换 | 整块圆角填充色在 `transition-colors duration-150 motion-reduce:transition-none` 内平滑过渡，行高与对齐轴稳定，禁止使用单侧边条 | `motion-reduce:transition-none` 瞬时切换选中填充 |
| **4. 内容到达与离场（Arriving & Leaving Content）**：子视图、执行记录、通知交付轻提示 | 规则与勿扰子视图按标签切换就地挂载，新执行记录与提示就地更新 | 瞬时呈现 |
| **5. 浮层开合（Opening & Closing Surface）**：新建/编辑规则与勿扰 `Dialog`、删除 `AlertDialog` | `Dialog` 使用 `animation={reduceMotion() ? "none" : "fade"}` 并适配 `keyboardFrame().height`；删除走原生 `AlertDialog` | `0ms` 瞬时开合（`"none"`） |
| **6. 布局变化（Layout Change）**：条目增删、跨午夜提示显隐、Cron 预览展开 | 在所属 `<Scroll>` 容器内稳定重排，外层无整页跳动 | 瞬时更新 |
| **7. 拖拽与手势（Drag & Release）**：列表与表单滚动 | 仅使用原生 `<Scroll>` 滚动物理回弹，无自定义拖拽 | 原生滚动 |
| **8. 加载与进度（Loading & Progress）**：规则 `running` 状态 | 规则运行态徽章使用 `LoadingIndicator inline` 旋转圆弧 | 静止圆弧展示 |
| **9. 实时连续状态（Live & Continuous）**：勿扰生效态指示、下次触发时间倒计时 | 按分钟边界离散刷新（仅基于 `scheduleClockTick` 与 `scheduleSettings` 计算），无高频闪烁 | 同样离散刷新 |

### 任务详情的执行轨迹

执行过程默认定位任务根。语音会话路径可以展开，上下文、模型、工具和用户输入分别使用绿、紫、琥珀和蓝色标签。节点以调用关系缩进，首行列出目标与结果；选择节点展开参数、回执、错误与耗时。时间概览使用同一时间域绘制各类调用，模型区分等待和生成。触控横向框选后聚焦对应区间，恢复全程可返回原视图。范围变化直接同步列表与时间刻度；按钮沿用控件按压过渡，节点折叠沿用 Accordion，实时结果就地更新且保留阅读位置。

开发版桌宠主页在右上角操作组的首位使用终端图标进入全屏开发调试工作区。首页列出调试功能，点选「工具注册表」后进入独立页面。注册表支持刷新，左侧选择通道及工具，右侧展示注册说明和输入参数。返回键逐级退出。按钮沿用顶栏按压反馈，关闭工作区后恢复原舞台。

## 10. 模型空间（文本 / 语音 / 决策）动效清单（Motion Inventory）

| 状态变化类别（Category & State Change） | 原生动效工具与令牌参数（Tool & Motion Tokens） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- |
| **1. 按压与悬停（Press & Hover）**：分段 Tab、左轨服务商行、通道/协议选项组、可用模型列表行、保存与粘贴按钮 | 统一使用 `transition-colors duration-120 motion-reduce:transition-none`，配合 `active:opacity-75` / `active:bg-accent` 与轻柔悬停洗底（`hover:bg-muted` / `hover:bg-accent`） | `motion-reduce:transition-none` 瞬时切换色阶与按压明度，无位移抖动 |
| **2. 图标与标签切换（Glyph & Label Swap）**：顶栏当前生效模型摘要、凭证状态徽章（`已保存凭证` / `使用中` / `待配置`）、模型激活态标签、语音音色状态 | 状态圆点颜色与状态文本在固定高度轨道内就地切换，状态文字严格单行省略（`numberOfLines: 1`）防止版面跳动 | 瞬时更新状态点与标签文本 |
| **3. 选中态滑动（Sliding Selection）**：顶栏 `文本模型 / 语音模型 / 决策模型`、自定义决策网关 `OpenRouter / Vercel / 手动配置`、认证方式 `OAuth / API Key` | 采用 NSH 原生 `<Tabs>` + `indicatorClass="inset-y-1 rounded-lg bg-card border border-border"`，在 UI 线程通过原生弹簧 (`spring_move`) 平滑滑动白块指示器 | NSH `<Tabs>` 自动跳过弹簧，指示器 `0ms` 瞬时落位目标 Tab |
| **4. 内容到达与离场（Arriving & Leaving Content）**：切换文本 / 语音 / 决策 `RetainedPage`、轻量 Toast 提示 | `RetainedPage` 使用 `createMotion` 轻量淡入上浮（`opacity: [0.92, 1]`, `translateY: [8, 0]`, `160ms easeOut`）并保留滚动位置与草稿 | 跳过 `motion.play`，保持 `opacity: 1, translateY: 0` 瞬时切换 |
| **5. 浮层开合（Opening & Closing Surface）**：手动决策协议 `SelectField`、语音音色 `SelectField` | 复用共享 `SelectField` 底部安全区弹出层与 `backdrop` 遮罩淡入 | 浮层即时开合 |
| **6. 布局变化（Layout Change）**：切换支持多通道的服务商、展开 `兼容 API` 协议字段、切换 OAuth 与 API Key、切换自定义决策网关 | 在各自独立的 `<Scroll>` 容器内稳定重排，不牵动顶栏与左轨外框，不触发整页跳动 | 瞬时重排 |
| **7. 拖拽与手势（Drag & Release）**：服务商左轨、文本配置面板、可用模型列表、语音/决策检视器滚动 | 仅使用原生 `<Scroll>` 物理回弹滚动 | 原生滚动 |
| **8. 加载与进度（Loading & Progress）**：在线可用模型刷新、保存凭证锁定、OAuth 轮询状态、端侧语音模型下载 | 模型刷新/保存按钮在请求期间置为禁用降明度态；OAuth 与级联语音模型下载复用共享 `<LoadingIndicator inline />` 旋转圆弧 | `<LoadingIndicator>` 自动停转静止展示，禁用按钮保留静态状态 |
| **9. 实时连续状态（Live & Continuous）**：语音模型左侧 15 柱实时通话声波条 | `VoiceStagePane` 随音频电平平滑缩放声波柱高（音频电平采样更新） | `reduceMotion()` 下波形维持静态基线高度，仅以语义色与文字标签传达对话阶段 |

### 10.1 ChatGPT Pro 两步一键配置弹窗（`ui/OpenAiSetupGuide.tsx`）动效清单

- **触发与入口显隐**：顶栏入口胶囊与 OpenAI 页内提示卡仅在文本 / 语音 / 决策尚未全部配置时渲染；全部就绪后随布局就地收起，不遮挡主舞台。
- **弹窗开合**：`<Dialog animation={reduceMotion() ? "none" : "fade"} presentation="fullScreen" />`，验证提交期间锁定逃逸/遮罩误关，`reduceMotion()` 下 `0ms` 瞬时开合。
- **步骤与控件反馈**：左侧两步选择器沿用整块圆角填充（`bg-card border border-border`）+ `transition-colors duration-120 motion-reduce:transition-none`，绝不使用单侧边条；步骤圆标、状态点和徽章在固定尺寸容器内就地更新（`bg-verified` / `bg-border`）。
- **加载与校验**：Step 1 复用 `ModelsOAuthSection` 的 `<LoadingIndicator inline />`，Step 2 验证按钮在请求期间置为禁用降明度态并切换为「验证中…」，`reduceMotion()` 下跳过动画静止展示。
- **浏览器授权**：点击登录后呈现系统浏览器界面，授权回调到达后关闭 iOS 浏览器界面并继续现有加载和步进反馈。启动失败使用授权区原有的行内告警。
- **拖拽与连续状态**：本弹窗无自定义拖拽与连续动画，表单区仅使用原生 `<Scroll>`。

### 插件权限弹窗

首页与管理空间共用宿主 Panel。左侧二维码保留浅色静区，右侧展示受影响的操作、权限和复制按钮。弹出与关闭沿用全局 Panel 的即时切换，关闭后焦点回到原页面；复制成功在原按钮内反馈。

---

### 10.2 三层文本模型配置与按需模型插件（`ModelTiersPanel` / `ModelProviderConnectionPanel` / `TaskModelUsageCard`）动效清单

- **视图分层与横屏结构**：文本模型子空间采用「角色分配（主 / 子 / 小）」与「提供商连接」二级结构，所有常规卡片严禁投影，仅使用 `theme.json` 语义背景与 1px `border-border` 边界；选中态使用圆角填充块（`bg-card border border-border`），禁止单侧高亮条。
- **动态默认推荐与双向跨层自动回退**：未手动固定绑定时，主 / 子 / 小三层实时跟随已连接提供商声明的推荐模型（并支持一键恢复「自动推荐」）；尚未连接凭据但已安装提供商插件时，角色槽位展示推荐模型预览及「前往连接」入口，消除空白焦虑。三层默认开启双向跨层自动回退（主 → 子 → 小、子 → 主 → 小、小 → 子 → 主），显式备选优先于自动回退，各层均可通过开关关闭且绝不跨越同提供商的认证/计费类型边界。
- **层级切换与跨服务商绑定**：主 / 子 / 小三层槽位卡片与显式回退开关支持 `transition-colors duration-120 motion-reduce:transition-none`；模型选择使用共享 `SelectField` 底部弹出层或就地列表，触控热区不小于 `44 × 44pt`。
- **模型选择开合**：角色绑定和添加回退模型使用原生 `Sheet` 滑入、滑出，减少动态效果时由系统即时开合。「取消」固定在列表上方，关闭后保留原有配置。
- **插件未安装提示与停用影响弹窗**：当已绑定槽位对应的提供商插件尚未安装或已停用时，槽位卡片与详情页显示「插件未安装」角标；禁用/卸载影响已绑定槽位时弹出原生 `<AlertDialog>`，`reduceMotion()` 下 `0ms` 瞬时开合。
- **单轮手动覆盖入口与任务用量展示**：对话舞台顶栏/输入区提供单轮模型 `<Menu>` 菜单（默认「自动路由」），发送一轮后自动复位；任务详情用量卡与轨迹节点标签使用 `tabular-nums` 等宽数字展示主 / 子 / 小调用次数与 Token 数，Provider 未上报时固定显示 `未上报` 而不伪造 `0`。

---

## 11. 统一原语体系、三档视觉层级与作用域 Toast 规范

### 11.1 基础原语与领域边界（`ui/primitives/`）
- 基础 UI 原语统一收口于 [`ui/primitives/`](ui/primitives/)：`Button.tsx`（`ActionButton`、`IconButton`、`ExternalLink`）、`Field.tsx`（`TextField`、`ToggleSwitch`、`SwitchRow`、`CheckboxChip`、`CheckboxRow`）、`Select.tsx`（`SelectField`）、`Overlay.tsx`（`AppDialog`、`Panel`、`LightToast`、`LoadingIndicator`、`ToastDiagnosticDialog`）、`Slider.tsx`（`VerticalPitchSlider`、`HorizontalValueSlider`）、`Icon.tsx`（`UiIcon` 统一矢量 `<Canvas>` 图标）、`display-cutout.ts`（Android/iOS 横屏挖孔安全区工具）。
- 领域专属控件归位至所属领域目录：`ui/stage/StageChrome.tsx`、`ui/body/SteplessWheel.tsx`、`ui/body/BodyDockIcons.tsx`、`ui/home/*`、`ui/schedules/*`。[`ui/Controls.tsx`](ui/Controls.tsx) 仅作轻量兼容导出桶。
- 仓库门禁（`pnpm check:guards`）对 `apps/nsh/ui` 与 `apps/nsh/plugins/*/ui` 下所有 `.ts` / `.tsx` 强制校验：禁止硬编码色值、禁止原始 Tailwind 色板类（`bg-white`/`bg-zinc-*` 等）、禁止在列表行使用单侧高亮竖条（`w-0.5 bg-primary`）。

### 11.2 三档视觉层级（Visual Hierarchy）
- **L1 · Primary CTA**：每独立面板或弹窗至多 1 个主行动按钮（`bg-primary text-primary-foreground`），仅用于提交、保存、创建、开启等核心推进动作；系统权限授权、筛选胶囊与次级动作降级为 L3 轻按钮。
- **L2 · Selected Surface**：左侧导航栏、顶部 `ModelSegmentedTabs`、家居房间栏、模型左轨与任务/规则列表行统一使用克制的托底选中态（`bg-card border border-border` 或 `bg-accent border border-ring`），严禁将高反差 `bg-primary` 大实心块用作导航或列表选中态。
- **L3 · Quiet / Secondary**：常规次级按钮、辅助工具与状态标签使用 `bg-muted`/`bg-card` + `border-border` 搭配低饱和语义浅底（`verified-bg`/`warning-bg`/`destructive-bg`）。

### 11.3 作用域 Toast 与错误透明诊断弹窗

- Orca 任务通知沿用设置页选择器和复选项的按压反馈。伴侣主屏在顶栏下方展示一条可轻触的提示，淡入后在 4.5 秒内淡出，表情随提示复位。轻触打开详情弹窗，提示到期时保留已打开的详情。减少动态效果时直接显隐。
- `store` 为 Toast 附带作用域（`"face" | "management" | "global"`）：前台与后台通知互不跨舞台残留，仅硬件底座吸合等跨舞台系统事件使用 `"global"` 作用域。
- 非诊断短提示采用 `pointerEvents: "none"` 轻浮层停靠安全区底端（插件舞台激活时停靠顶栏下方），绝不遮挡眼眸或拦截点击；含诊断信息（`stage` / `code` / `reason` / 长错误详情）的 Toast 支持轻触打开居中只读 [`ToastDiagnosticDialog`](ui/primitives/Overlay.tsx) 检视并一键复制完整原始内容，兼顾界面克制与错误透明红线。
- 所有表单与确认类模态弹窗统一基于 `AppDialog`（固定头部 + 内部独立 `<Scroll>` + 底部粘性操作栏 + 挖孔与软键盘安全区避让），`reduceMotion()` 下弹窗切换为 `animation="none"`，全站微交互统一附带 `motion-reduce:transition-none` 与 `focus-visible:ring-2 focus-visible:ring-ring`。

---

## 12. 体验打磨八项准则与增量动效清单（UX Craftsmanship）

在既有设计系统与双舞台骨架之上，全端交互统一遵循八项体验准则：

1. **自解释（Self-Explanatory）**：禁用非必要内部行话（如「能量门降级」「YOLO」「Zipformer 旁路」），以用户可理解的状态描述与 `<Popover>` 轻解释替代；前台待机、空态、筛选零命中与受限权限均明示原因与下一步路径。
2. **渐进式披露（Progressive Disclosure）**：单轮模型切换显式说明「仅对本次消息生效」；模型显式回退、决策预设自定义端点、OAuth 手动回调、级联语音高级参数、视觉追踪实时坐标、定时规则技术字段与历史明细默认折叠，按需展开。
3. **空间连续性（Spatial Continuity）**：跨空间快捷跳转维护受控 `returnStack`（以及插件依赖详情栈 `pluginInspectStack`），点击返回可精确回到来源页或上一个插件；`ModelsSpaceView` 与 `SchedulesSpaceView` 子页使用 `<RetainedPage>` 保活滚动与草稿；所有下拉 `<Menu>` / `<SelectField>` 与 `<Sheet>` 具备锚点过渡与下拉关闭手势。
4. **乐观更新（Optimistic UI）**：高频开关、房间一键全开/全关、卡片重排/缩放、模型/语音/决策保存、任务清单与定时规则编辑全部先本地瞬时反馈，异步提交失败时自动回滚并透明透传真实 `stage` / `code` / `reason`；家居滑块在拖拽期间维护 `sliderDrafts` 本地草稿，杜绝回弹抖动。
5. **撤销优于确认（Undo over Confirmation）**：停用插件、重置角色槽位、移除回退模型、停用家居、房间批量开关、删除工作项、删除非运行态定时规则与勿扰时段一律先即时执行并提供 5 秒可撤销 Toast（`scheduleUndoableAction`）；仅注销账号、清空凭证、卸载插件、删除 ~200MB 离线语音模型、清除已保存底座、重置硬件耗材计时器与停止运行中定时规则使用原生 `AlertDialog` 二次确认。
6. **边缘状态的同等打磨（Equal Polish for Edge States）**：启动失败横幅与一键重试、网络/离线加载态（`<LoadingIndicator>`）、受限权限（`denied` / `read_only` / `write_only`）直跳系统设置、下载未知进度切换不定态动画、密钥输入框支持眼睛图标显隐切换、错误态回复带语义色与原地「重试」按钮。
7. **上下文感知（Context-Aware）**：前台输入栏随能力配置动态给出示例提示、未配模型时原地给出「配置对话模型」入口、软键盘弹起时回复胶囊自动收敛为单行引用；任务进行中时发送键无缝变形为「停止 / 引导」；「定时」顶栏仅在规则子页展示「自动跟进」开关；「家居」单设备房间隐藏「编辑布局」。
8. **意图驱动（Intent-Driven）**：空态直接提供高频意图模板（15 分钟提醒、每日 09:00 日程汇报、夜间/午休勿扰预设、语音舞台一键下载离线识别包、插件页直达对应提供商连接页、回复详情一键「继续追问」与阻塞横幅「回复并解除阻塞」）。

### 12.1 增量微动效清单（Motion Inventory Additions）

| 触发场景（Trigger） | 动画属性与实现（Channels & Tool） | 曲线 / 时长（Curve / Duration） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- | :--- |
| `LightToast` 入场（含 Undo 动作按钮） | `createMotion` 驱动 `opacity: 0 → 1`、`translateY: 10 → 0` | `180ms easeOut` | 跳过动画瞬时落位 |
| `StageComposeBar` 展开入场 | `createMotion` 驱动 `opacity: 0 → 1`、`translateY: 8 → 0` | `180ms easeOut` | 跳过动画瞬时呈现 |
| `RetainedPage` 子页/空间重新激活 | `createMotion` 驱动 `opacity: 0.92 → 1`、`translateY: 6 → 0`（保留滚动与草稿） | `150ms easeOut` | 跳过动画直接 `opacity: 1` |
| `ActionButton` 提交中 `busy` 态 | 内联 `14 × 14` `<Canvas>` 旋转加载弧（仅 `lifecycle() === "active"` 运转） | 持续匀速旋转 | 静止展示圆弧，不播放旋转 |
| `SelectField` / `<Menu>` 弹层开合 | `popupStartingClass` / `popupEndingClass` 缩放淡入淡出（`opacity-0 scale-95`） | `150ms` | `motion-reduce:transition-none` 瞬时开合 |
| 家居房间侧栏折叠与布局编辑切换 | `LayoutAnimation.configureNext(easeInOut)` | `180ms` | `reduceMotion()` 下跳过布局过渡 |
| `Sheet` 选项面板手势关闭 | 原生 `closeOnSwipe={true}` + 顶部 `grabber` 指示条 | 系统原生弹簧 | 系统原生降级 |

---

## 13. C 端旗舰伴生控制甲板（Obsidian Living Deck）与极简信息密度规范

为彻底消除管理后台割裂感与文字堆砌，全端 UI 统一升级为面向 C 端消费者的 **「一体化器物控制甲板」**：

1. **双主题器物色阶与氛围光晕（`theme.json` + `ui/primitives/AmbientAura.tsx`）**：
   - **深色「曜石器物（Obsidian Instrument）」**：深炭黑基底（`#0B0B0E`）与前台 OLED 桌宠无缝衔接，主行动按钮采用暖米发光色（`#EFE6D5`）呼应 LOOI 眼眸；
   - **浅色「精密暖瓷（Precision Porcelain）」**：柔和陶石底（`#F3F1EC`）搭配纯暖瓷表面（`#FCFBF9`）与深炭墨主按钮（`#1A1917`）；
   - 新增语义光晕与甲板令牌：`deck-surface`、`deck-elevated`、`deck-hairline`、`deck-aura-primary`、`deck-aura-live`、`deck-aura-warn`、`deck-aura-ambient`。
2. **悬浮纯图标胶囊坞（`ManagementShell` 48pt Floating Concentric Capsule Dock）**：
   - 取消全高实心侧边栏与竖向割裂线，让主背景与顶部贯通式 GPU `<Shader>` 氛围地平线光晕（空闲/离屏/减少动态效果下自动 `paused`）自然铺满整屏；
   - 左上角 `44 × 44` 圆形 LOOI 双瞳回前台入口与顶栏控件、返回按钮严格同水平中线对齐，并在边缘内嵌微光运行态 LED；下方浮起 `48pt` 宽同心圆角纯图标胶囊（外圆角 `24pt` = 内选中圆 `18pt` + `6pt` 内边距），单一 `AnimatedValue.spring` 圆形选中光斑在 7 枚 `18pt` 矢量图标间顺滑滑动，分栏空间收进统一的 `14pt` 齐边悬浮圆角工作区卡片。
3. **文字密度与渐进式披露红线**：
   - **严禁三明治复述**：控件或选项已表达当前状态时，禁止叠加卡片副标题解释和底部「当前生效：X」复述行；
   - **严禁工程规格文案上屏**：删除跨层代付声明、沙盒状态机描述、双麦半平面参数、钥匙串加密说明等长句；
   - **统一 `DeckDisclosure` 折叠原语**：模型回退链、级联语音高级引擎与模型包、任务 Trace/Receipts、定时预检与去重键、全部插件的 CLI/Webhook/IMAP 高级配置与原始执行日志默认折叠，按需展开。

### 13.1 控制甲板与光晕动效清单（Motion Inventory）

| 触发场景（Trigger） | 动画属性与实现（Channels & Tool） | 曲线 / 时长（Curve / Duration） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- | :--- |
| 左侧导航坞切换一级空间 | 单一选中背景胶囊 `translateY` 通过 `createAnimatedValue` 驱动 | `AnimatedValue.spring`（`stiffness: 340, damping: 32, mass: 1`） | 直接 `.set(targetY)` 瞬时落位 |
| 控制甲板顶栏氛围光晕（活跃/告警态） | GPU WGSL `<Shader>` 水平极光波纹（`renderScale={0.5}`） | 连续平滑时间域（`nsh.time`），空闲态 `paused={true}` 静止渲染 | `paused={true}` 静止微光，不播放流转 |
| 语音舞台实时声场光晕（聆听/说话态） | GPU WGSL `<Shader>` 径向音频响应光环，绑定 `audioLevel` 动画 uniform | 实时声强映射（`renderScale={0.5}`），待机 `paused={true}` | `paused={true}` 静止底晕 |
| `DeckDisclosure` 高级抽屉展开与收起 | `LayoutAnimation.configureNext(easeInEaseOut)` + 箭头图标切换 | `180ms` | 跳过 `LayoutAnimation`，瞬时展开/收起 |
| 导航按钮与主控圆钮按压反馈 | `transition duration-150 active:scale-[0.95]` + 底色微洗 | `150ms` | `motion-reduce:transition-none motion-reduce:active:scale-100` |

---

## 14. 首屏宿主动态交互面板（Intelligent UI · `ui/stage/intelligent-ui/`）

面向对话或语音触发的临时试算、调参、比较与选择任务，宿主在 `MorphableStage` 原画布层（`zIndex: 10`）挂载独立的 OLED 深色面板，零 WebView，不伪装插件租约（插件视图激活时互斥让出）：

1. **前台 OLED 深色语义令牌与层次（浅色/深色系统均保持深色）**：
   - 外框面板固定采用 `stage-panel`（`rounded-2xl`、内边距 `12pt`、边框 `1px` `stage-pill-border`），内部 `Card` 分组采用 `stage-tile`（`rounded-xl`），主字 `stage-fg`、辅助 `stage-muted`、焦点环 `stage-ring`；
   - 主提交按钮与主按钮使用 `eye-core` 实心底 + `stage-bg` 文字；成功/已生成态使用 `stage-sage-bg` / `stage-sage-border`，进行中/调整中态使用 `stage-amber-bg` / `stage-amber-border`，错误态使用 `stage-rose-bg` / `stage-rose-border` 并配文字与图标标识；
   - 色温与亮度随 `theme.json` 白天/夜间舞台令牌平滑切换，**严禁复用管理区 `background`/`card` 浅色板或硬编码十六进制色值**。
2. **横屏空间骨架、触控热区与窄屏降级**：
   - 首个可用树接纳后复用 `posture-geometry.ts` 取 `{ kind: "split_left", widthRatio: 0.32 }`、`hasDrawer: false`、`drawerDetent: "closed"`、`hasCapsule: false`、`hasCompanion: true`（左下 companion 显示限两行口语摘要，点击打开完整回复）；
   - 右区可用宽度 `< 360pt` 时自动降级为 `floating_top`（`chrome: "frameless"`, `scale: 0.18`），避开顶栏安全区与右上控制组；
   - 固定标题栏（`28pt`）+ 状态徽章，单一纵向 `<Scroll>` 正文（`flex-1 min-w-0 min-h-0`），以及固定底部提交区（`48pt`，仅含 `submit` 动作按钮时渲染，上方展示可见选项摘要，按钮文案宿主强制锁定本地化「提交给 LOOI」；无提交按钮时释放底部空间）；
   - `Row` 最多 2 列，单列宽 `< 160pt` 或大字模式实测不足时自动折列；`Segments` 在窄屏优雅切换为纵向单选按钮组；`List` 直接在当前 `<Scroll>` 内使用 `<Each>` 避免嵌套纵向滚动；
   - **触控热区 `>= 48 × 48pt`**（宿主顶栏 `testID="exit-intelligent-ui"` 关闭按钮及面板内所有可点击按钮/滑块/开关/分段项），所有交互控件具备独立可访问名称、读屏值、焦点环与禁用反馈，外层不透明拦截手势防止穿透至 `RobotFace`。
   - **动效参数与降级**：严格沿用单实例 `RobotFace` 的 `spring(280, 30, 1)` 与面板挂载 `180ms` 入场淡入（连续增量更新不重播入场）；用户按压反馈 `120–150ms`（`active:opacity-75` / `active:scale-[0.97]`）；`reduceMotion()` 或 `inactive` 态跳过动画立即到位。

### 14.1 Intelligent UI 动效清单（Motion Inventory）

| 触发场景（Trigger） | 动画属性与实现（Channels & Tool） | 曲线 / 时长（Curve / Duration） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- | :--- |
| 面板首帧接纳 / 关闭退出 | 复用 `MorphableStage` 单实例表情 `translateX`/`translateY`/`scale` | `AnimatedValue.spring`（`stiffness: 280, damping: 30, mass: 1`） | 直接 `.set(target)` 瞬时切换 |
| 面板容器首次挂载入场 | 容器 `opacity`（流式补丁更新不重播入场） | `createMotion({ enter: "fadeIn", duration: 180 })` | 跳过淡入瞬时呈现 `opacity: 1` |
| 按钮 / 分段 / 关闭热区按压 | 透明度与色阶过渡（`transition duration-150 active:opacity-75 active:scale-[0.97]`） | `120–150ms` | `motion-reduce:transition-none motion-reduce:active:scale-100` |
| `Slider` 拖动草稿与 `Switch`/`Segments` 切换 | 原生 `nsh/base` 控件反馈；草稿优先显示至 `end` 确认 | 系统原生即时反馈 | 跳过多余过渡，立即呈现目标值 |
| `Bars` 柱状图与 `Progress` 更新 | 数据变化时重绘 `Canvas`（全零绘基线）与更新百分宽 | 仅数据变化重画，零轮询 | 即时重画与落位 |

---

## 15. Orca 桌面任务通知与 Decision API 体验规范（`plugins/orca-bridge/ui/`）

面向 Mac 端 Orca Agent 的任务结果与确认请求，LOOI 采用「**表情零干扰 + Decision API 智能语音提醒 + 双模式详情面板**」三层协同体验：

1. **表情零干预不变量**：
   - `orca-bridge` UI 模块声明 `floatingBannerPreservesFace: true`，`MorphableStage` 挂载其 `FloatingBanner` 时不触发 `bannerOffsetY` 下压与 `bannerScaleMul` 缩放，主屏 `<RobotFace />` 保持 `scale: 1, translateY: 0` 原貌；
   - `TaskNotifier` 不申请 `face` 租约、不覆盖 LOOI 当前表情。
2. **主屏微雕悬浮条（`TaskNotificationBanner`）**：
   - 严格控制在单行紧致高度（`min-h-12`），悬浮于顶栏正下方安全净空区，距下方正圆大眼保持充裕留白；
   - 左侧 `32 × 32pt` 语义柔底圆角徽章使用 `<Canvas>` 矢量图标（`completed` / `needs_input` / `failed`），中间主行展示任务标题与克制决策/语音微标（`智能研判` / `语音播报中` / `已语音提醒` / `智能静默`），副行单行呈现状态与摘要；右侧仅保留 2 枚 `44 × 44pt` 独立热区圆钮（一键语音朗读/停止与一键收起），禁止嵌套按钮；
   - 语音播报或决策研判期间在底部边缘呈现 `2px` 语义微光细条。
3. **双模式详情面板与克制设置项**：
   - 点击主屏通知条主体打开原生 `<Dialog>`（`OrcaTaskDetailDialog`），采用 `popover` / `card` / `background` 语义令牌完整适配 **Light 暖石日光** 与 **Dark 中性锌灰** 双模式，结构化呈现任务列表、Decision API 决策依据（动作、模型名 `font-mono`、置信度 `tabular-nums`、语音稿与真实错误）及底部确定性操作栏（至多 1 个 `primary` 按钮）；
   - 插件设置页取消零碎复选框堆砌，统一使用 `ModelSegmentedTabs` 三段弹簧滑块切换 **「智能提醒 / 仅轻提示 / 关闭」**，默认启用「智能提醒（Decision API）」。

### 15.1 Orca 任务通知动效清单（Motion Inventory）

| 触发场景（Trigger） | 动画属性与实现（Channels & Tool） | 曲线 / 时长（Curve / Duration） | 无障碍降级（`reduceMotion()`） |
| :--- | :--- | :--- | :--- |
| 新通知到达 / 浮条入场 | `createMotion()` 驱动容器 `opacity`（`0 → 1`）与 `translateY`（`-8 → 0`），同 ID 状态刷新不重播入场 | `opacity: 180ms easeOut`；`translateY: 220ms easeOut` | 瞬时 `.set(1)` / `.set(0)` 到位 |
| 语音播报 / 停止 / 收起圆钮按压与悬停 | `transition-colors duration-150` + `hover:bg-stage-hover-bg` + `active:opacity-75` + 焦点环 | `150ms` | `motion-reduce:transition-none`，保留即时色阶反馈 |
| 决策状态微标与底部 `2px` 语音指示条切换 | 在固定高度轨道内就地切换语义底色与矢量图标，不引起外框高度跳变 | 即时状态对齐 | 即时切换 |
| 打开 / 关闭任务与决策详情 `<Dialog>` | NSH 原生 `<Dialog animation={reduceMotion() ? "none" : "fade"} />` | 原生淡入淡出 | `"none"` 瞬时开合 |
| 设置页三段提醒模式切换 | 复用 `ModelSegmentedTabs` 原生 `<Tabs>` 弹簧白卡指示器滑动 | 原生弹簧滑动 | 指示器瞬时落位目标分段 |
