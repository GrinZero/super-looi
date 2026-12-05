# NSH Linux Shell 验证记录

## Debian 13.8 环境验证（2026-12-01 至 2026-12-03）

Debian 官方 `trixie-slim` ARM64 压缩层 SHA-256 为 `48fb00926fe468d83ca04ee6775f36350d17e0f328dfcb03aadb5de0c52ae3f6`。系统报告 Debian 13.8、glibc 2.41、arm64 与 apt 3.0.4。

- **Android 真机与打包（2026-12-01）**：开发 APK 通过 `apksigner` 签名验证，镜像内含 PRoot、Debian 13.8 根文件系统、CA 证书与移动端 `apt` 配置。魅族 20 Pro 在独立 ADB 测试目录调用 APK 内 PRoot 与 Debian 镜像执行 `/bin/sh`，输出 Debian 13.8、arm64、apt 3.0.4 与可读 CA 证书（本次覆盖 guest 启动，未经过 Android App 界面）。
- **iOS 16e 模拟器完整 App 升级与独立安装（2026-12-01，iOS 26.3）**：通过 `pnpm dev:ios` 启动横屏首页并运行临时探针。从旧 Alpine 根目录升级时，读取 `/etc/debian_version` 得 13.8（glibc 2.41），保留原有 Codex `0.172.0` 与 ChatGPT 登录态；`getent` 返回 IPv4 地址，`apt` 拉取三个 Debian 源共 10.2 MB 索引并安装 `tree 2.2.1-1`；真实 Codex `workspace-write` 任务输出 `DEBIAN_PLUGIN_OK` 并退出 0。移除测试目录重装后，新根目录生成 `debian-13.8-arm64` 标记，不再包含旧目录中的 `/root/.looi-codex`。

### iOS iSH 补丁与预置工具链验证（2026-12-03）

在 iPhone 16e 模拟器（iOS 26.3）通过 `xcrun simctl spawn` 运行链接 `apps/nsh/native/linux/ish_host.m` 与静态库（`libish.a`、`libish_emu.a`、`libfakefs.a`）的独立探针，验证以下三项 iSH 补丁与基础镜像：

- `ish-arm64-smov.patch`：补齐 `SMOV` 指令，解决 `Node.js v22.23.5` 内 `simdjson::arm64` 执行 `0x0e012d2c` 触发 `SIGILL` 的问题。
- `ish-debian-network.patch`：为 `netlink_stub_reply` 补充 `RTM_GETLINK`，将 netlink 批量包上限收紧至 1536 字节并增大 `SO_RCVBUF`/`SO_SNDBUF` 至 65536，解决 `getifaddrs()` 无限重试挂起。
- `ish-fakefsify-utf8.patch`：在 `tools/fakefsify.c` 启动时调用 `setlocale(LC_CTYPE, ...)` 启用 UTF-8 locale，修复 `ca-certificates` 非 ASCII 路径导致打包退出的问题。
- **镜像体积**：`sources.lock.json` 锁定 `jq`（`1.7.1-6+deb13u4`）与 `curl`（`8.14.1-2+deb13u7`）共 26 个 `.deb`（5,072,552 字节）后，根文件系统归档为 38 MiB（iOS 为 37 MiB）；合入 `python3`（`3.13.5-1`）、`python3-pip`（`25.1.1+dfsg-1`）、`python3-venv`（`3.13.5-1`）、`ca-certificates`（`20250419+deb13u1`）与 `openssl`（`3.5.9-1~deb13u1`）共新增 22 个 `.deb`（合计 48 个，16.33 MiB）后，根文件系统归档为 53.50 MiB（iOS 为 52.01 MiB）。

| 验证命令（全新镜像，未运行 apt 安装） | 退出码 | 耗时 | 实测结果 |
| --- | --- | --- | --- |
| `/workspace/arm64-smov` | 0 | 无 | 输出 `ARM64 smov PASS` |
| `dpkg --audit && apt-get check` | 0 | 0.17s | 零损坏或未配置软件包 |
| `jq --version` 与 `jq '.a \| add'` | 0 | 无 | `/usr/bin/jq` 输出 `jq-1.7` 与求和结果 `6` |
| `curl -fsSL https://api.github.com/zen` | 0 | 无 | `curl 8.14.1` 返回 HTTP 200 文本 |
| `python3 --version && pip --version && pip3 --version` | 0 | 24.52s | 输出 `Python 3.13.5` 与 `pip 25.1.1` |
| `python3` `TLSv1.3` 握手与 `urllib.request` 请求 | 0 | 2.89s / 6.04s | `TLS_AES_128_GCM_SHA256` 握手成功；`urllib` 首次出现单次 20s 超时（24.40s），重试返回 `200 1.10.0` |
| `python3 -m venv /tmp/testvenv` | 0 | 65.68s | 创建隔离环境并输出 `Python 3.13.5` 与虚拟环境 `pip` 路径 |
| `pip install --no-cache-dir requests` 与 `pydantic` | 0 | 50.45s / 66.36s | 免 PEP 668 拦截安装 `requests 2.34.2` 与 `pydantic 2.14.4`（无需 `gcc`，直接使用 `pydantic-core 2.50.5` wheel） |
| 独立测试官方 `Node.js v22.23.5`（未打入基础镜像） | 0 | 0.35s–27.52s | `os.networkInterfaces()` 返回 9 个接口，`npm`/`npx` 均输出 `10.9.9`；`fetch` 访问 npmmirror/npmjs/feishu 返回 200（`api.github.com` 在测试网络下两次出现 `ECONNRESET`）；`npx skills` 首次 27.52s，缓存命中 12.02s |

## PRoot 基线验证与自动化测试（2026-11-09）

以下基线于 2026-11-09 在魅族 20 Pro（Android 14 ARM64，Wi-Fi ADB `192.168.3.123:5555`）采集，当时的 guest 镜像为 Alpine，现行镜像已升级至 Debian 13.8。

| 检查 | 结果 |
| --- | --- |
| `nsh-node-compat` Rust 测试 | 8 项通过，覆盖 UTF-8、原子尾块、槽位释放和工作区链接 |
| 桌面 QuickJS 兼容层全套 | 通过，含 Pi SDK 七工具、Durable 崩溃恢复与资源期限 |
| `NshExecutionEnv` 四种回执 | 旧 ETIMEDOUT、新 timedOut、取消、显式 `exit 124` 均通过 |
| Agent 定向 Shell 测试 | 5 项通过，覆盖流式输出、取消尾部、超时、`local_auto` 与链接产物扫描 |
| 运行时与 NSH 集成测试 | 运行时 85 项通过；NSH 类型检查、应用构建与 26 项集成测试通过 |
| Android 签名前插件与真机 CompatProbe | 通过，覆盖原 SDK 七个默认工具、原生音频与凭据测试槽 |

Android PRoot 专项探针在独立测试数据目录通过以下断言：

- 默认 `PATH`、`HOME=/root`、自定义 `HOME` 与中文环境变量覆盖；文件工具与 guest 双向即时读写（独立 stdout/stderr 与退出码 7），guest 无法访问宿主 `/home/agent` 测试账本。
- `yes work | head -c 50000` 恰输出 50,000 字节且退出码为 0；中文双流无乱码；正常根命令退出后，后台 `sleep`、`setsid` 后代与中间父进程提前退出的后代均在 3 秒内回收。
- 手动取消保留 SIGTERM 回执及双流各 24,010 字节尾部内容；单命令超时返回 `status=124,timedOut=true` 且后续命令恢复，命令自行 `exit 124` 不标记为超时。
- 内置 `rg` 访问工作区绝对软链接、相对软链接与 PRoot `.l2s.*` 硬链接读写一致，工作区外链接由文件工具拒绝。
- `local_auto` 审批后安装包工具并验证执行，应用执行 `force-stop` 重启后原有工具环境与持久化内容保持可用。

详细输出：[Linux 专项](artifacts/nsh-linux-shell/android-linux.log)、[完整兼容层](artifacts/nsh-linux-shell/android-compat.log)、[重启持久化](artifacts/nsh-linux-shell/android-persistence.txt)。

![真机命令输出](artifacts/nsh-linux-shell/android-output.png)

## 构建与后续验证

构建、使用与对应源码说明见 [NSH Linux Shell](nsh-linux-shell.md)。iPhone 真机运行 `test:ios --device <UDID>` 与 `test:linux:ios --device <UDID>` 的剩余验证由根目录 [todo.md](../todo.md) 跟踪。
