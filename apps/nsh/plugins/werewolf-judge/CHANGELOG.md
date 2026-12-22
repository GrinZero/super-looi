# Changelog

## [1.3.3] - 2026-12-22

- 修复扫码副屏遮牌防窥漏洞：将狼人自爆操作区 `explode-zone` 移入 `role-shield` 遮牌容器并严格受 `peekingRole` 控制，遮牌开启时完全隐藏且重新遮牌立即清空确认态；同时移除预言家遮牌文案中的“与查验笔记 / & Seer notes”提示，确保遮牌开启时不同阵营与角色视图无任何差异。
- Fixed LAN companion privacy shield leak: moved `explode-zone` inside `role-shield` and gated rendering on `peekingRole` so daytime self-explode stays hidden (and disarms) whenever shielded, and removed the Seer-only "& Seer notes" suffix from the shielded prompt so shielded views are identical across roles.

## [1.3.2] - 2026-12-13

- 适配 NSH 0.9.0 与新版横屏 UI 设计系统，优化设置面板分组折叠、分段切换与交互细节。

## [1.3.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载）。

## [1.3.0] - 2026-12-09

- 新增桌面空间导演（Spatial Director）与座位图编辑面板（`SeatMapPanel`）：支持结合 `vision-person-tracker` 360° 桌面环视扫描认座、手动调整座位方位，并新增「桌中转向（Center Pivot）」「进击停靠（Approach）」「纯眼神（Gaze Only）」三种具身主持动作模式。
- Added Tabletop Spatial Director and Seat Map Editor (`SeatMapPanel`): pairs with `vision-person-tracker` for 360-degree tabletop seat scanning, manual bearing calibration, and three embodied referee motion modes (Center Pivot, Approach, and Gaze Only).

## [1.2.1] - 2026-12-07

- 新增「天黑请闭眼」直达狼人杀对局大厅能力：说出或输入「天黑请闭眼」即可直接登上首屏进入对局大厅（复用已保存规则，已有暂停对局时直接恢复），无需二次确认；同步强化 `werewolf_open_lobby` 工具引导，避免带人数/板型口令触发多余追问。
- Added direct lobby entry on "天黑请闭眼": opens the Werewolf stage lobby immediately with saved defaults (or resumes a paused match) without asking for confirmation, and updated `werewolf_open_lobby` tool guidance for immediate launch.

## [1.2.0] - 2026-12-07

- 新增完整英文（`en-US`）国际化支持，无需重新发版 App 即可与 `v0.2.4` 宿主应用语言实时双向同步（覆盖角色、预设板型、阶段标题、法官语音台词、语音工具/AI 终局复盘、错误原因、战报回放与扫码副屏网页）。
- Full `en-US` internationalization following the active Super-LOOI host app locale (100% hot-installable on `v0.2.4`): covers roles, presets, phases, spoken judge announcements, voice tools, AI MVP commentary, LAN QR companion web UI (with automatic host locale sync + optional `EN / 中文` toggle), and replay views.

## [1.1.0] - 2026-12-07

- 重构发牌阶段与舞台交互，新增发牌人像舞台组件（支持实景预览、抓拍与重拍）及阶段氛围视觉体系。
- 增强主持与副屏联动：补充预言家历史查验记录、守卫上次守护记录、女巫解药状态与发言延时指令，并优化局域网副屏私有视图与语音状态同步。

## [1.0.0] - 2026-12-05

- 首次发布，支持 6–12 人线下聚会狼人杀 AI 法官主持：环视认座发牌、黑夜防窥主持、本机与扫码副屏双模及终局复盘。
