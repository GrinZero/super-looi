# Changelog

## [1.1.2] - 2026-12-26

- 播放器使用 Host API v12 新增的 `media.web_player` 权限。使用旧版应用的用户需先升级应用，再安装或更新插件。

## [1.1.1] - 2026-12-09

- 适配双 VM 隔离运行时（Host API v9），采用双入口签名插件包格式（`runtime.mjs` 与 `ui.mjs` 分离加载），并将 `MediaWebPlayerHost` 直挂 Runtime VM #2。

## [1.1.0] - 2026-12-09

- 播放音乐期间自动切换 LOOI 为闭眼小憩打瞌睡表情，唤醒时立即睁眼恢复倾听状态。
- 新增语音 `dismiss_voice` 动作，支持说“去歇着 / 没事了”自动退出唤醒并恢复全音量。

## [1.0.0] - 2026-12-08

- 首次发布，支持在 Super LOOI 应用内后台播放 YouTube / YouTube Music，支持 YouTube 账号登录、播放队列、语音播放与切歌工具、播放时自动进入语音待机以及唤醒自动降音。
