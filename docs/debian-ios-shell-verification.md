# Debian 13 ARM64 在 iOS 模拟器中的 Shell 验证

2026-12-01，iPhone 16e 模拟器，iOS 26.3。通过 `xcrun simctl spawn` 运行链接项目 `ish_host.m` 和现有 iSH 模拟器静态库的独立探针。Debian 与 Alpine 各用独立 fakefs 根目录，探针通过 `looi_ish_boot`、`looi_ish_start` 和 `looi_ish_poll` 执行命令与读取退出码。测试覆盖原生执行层，App 首页、首次解包、登录与任务执行未测。

Debian 官方 trixie-slim ARM64 压缩层 SHA-256 为 `48fb00926fe468d83ca04ee6775f36350d17e0f328dfcb03aadb5de0c52ae3f6`。系统报告 Debian 13.8、glibc 2.41、arm64、apt 3.0.4。

| 命令或操作 | 实测结果 |
| --- | --- |
| Shell 执行外部命令并写入 /workspace/proof | 退出 0，宿主可读取文件 |
| 执行已有 Linux ARM64 Codex CLI | 输出 codex-cli 0.167.2，退出 0 |
| 现有 iSH 执行 apt-get update | 退出 100。HTTP 辅助进程握手失败。单独运行同一辅助进程可输出 100 Capabilities 并退出 0 |
| 实验性修正 pselect 空信号掩码参数后重试 | HTTP 辅助进程进入域名解析，三个 Debian 索引均获取失败，apt 退出 100 |
| 修正后的 apt 安装本地 hello_2.10-5_arm64.deb | dpkg 完成安装，hello 打印 Hello, world!，退出 0。apt 另报告 posix_openpt ENOENT |
| 同一模拟器使用 223.5.5.5 解析 deb.debian.org | Alpine 的 nslookup 返回 IPv4 地址。Debian 的 getent ahostsv4 退出 2。强制 apt 使用 IPv4 后仍失败 |

apt 3.0.4 的 Worker::Start 使用 WaitFd 和 ReadMessages 等待辅助进程。iSH 的 sys_pselect 会读取空的第六参数；临时让该分支直接进入 select_common 后，握手错误消失。此改动仅链接进实验探针。Debian 地址解析探针的系统调用记录包含 netlink 空应答，单独禁用 iSH 的 netlink 模拟也未恢复 apt 域名解析。在线安装的阻塞原因仍须进一步定位。

## DNS 故障定位与在线安装对照

沿用同一 Debian 根文件系统、模拟器、DNS 服务器与 pselect 实验修正。跟踪系统调用时，跳过地址配置筛选的 glibc 查询创建了 IPv4 UDP socket，随后 setsockopt(IPPROTO_IP, IP_RECVERR) 返回 EINVAL（22），在发送查询前退出。glibc 的 resolv/res_send.c 在启用 ICMP 错误报告失败时关闭 socket。默认地址查询还会经 netlink 枚举接口，当前 iSH 对该请求只返回空列表。

| iSH 实验条件 | getent ahostsv4 deb.debian.org | 同命令加 --no-addrconfig |
| --- | --- | --- |
| IP_RECVERR 返回 ENOPROTOOPT，保留空接口应答 | 2 | 2 |
| IP_RECVERR 返回 ENOPROTOOPT，关闭 netlink 模拟 | 2 | 2 |
| 临时接受 IP_RECVERR，保留空接口应答 | 2 | 0 |
| 临时接受 IP_RECVERR，关闭 netlink 模拟 | 0 | 0 |

最后一组实验从 Debian 官方仓库获取 10.2 MB 索引。默认索引缓存从 24 MiB 扩至 25 MiB 时，mremap(MREMAP_MAYMOVE) 返回 ENOMEM（12）。将父进程 APT::Cache-Start 设为 96 MiB 后，update 通过，在线安装 tree 2.2.1-1 并执行 tree --version，最终退出 0。安装子进程 apt-extracttemplates 未继承父命令的缓存选项，仍报告缓存扩容失败；伪终端日志仍报告 posix_openpt ENOENT。实验接受 socket 选项仅用于因果对照，没有实现 Linux 异步错误队列。正式 App 的默认运行环境未改动。

## 完整 App 升级验证

2026-12-01，使用 pnpm dev:ios 构建开发包并启动独立的 iPhone 16e 模拟器（iOS 26.3）。起始数据来自已有 App 的 Alpine 私有根目录。App 首页以横屏加载。临时测试入口使用正常 NodeCompat Shell 与 Codex 插件执行器，测试入口未打入交付版本。

| 验证项 | App 内执行结果 |
| --- | --- |
| 首次解包与用户目录升级 | 读取 /etc/debian_version 得到 13.8，glibc 2.41。旧 App 的 Codex 安装与 ChatGPT 登录态可用 |
| 默认网络与包管理 | getent 返回仓库 IPv4 地址。apt 从三个 Debian 源获取 10.2 MB 索引，安装 tree 2.2.1-1，tree --version 正常 |
| Codex 插件探测和登录状态 | 插件执行器报告 codex-cli 0.172.0，登录状态已登录，两次退出码均为 0 |
| 真实 Codex 任务 | 通过插件的 workspace-write 会话收到 DEBIAN_PLUGIN_OK 与 turn.completed，退出 0 |

App 内的 iSH 通过 getifaddrs 返回实际接口地址。glibc 的 DNS 请求可以使用已连接的 UDP socket。对于 IP_RECVERR，适配层允许设置该选项，Linux 扩展 ICMP 错误队列仍未实现。APT::Cache-Start 与 Dpkg::Use-Pty 写入 guest 系统配置，apt 子进程继承同一配置。

Android 开发 APK 通过 apksigner 签名验证。解包确认 ARM64 PRoot 与 Debian 13.8 根文件系统已打入 APK，镜像含 CA 证书和移动端 apt 配置。Android 本次只完成打包验证，尚未上机运行。

## Debian 独立安装验证

iPhone 16e 模拟器保留旧 Alpine 根目录，移开测试用 Debian 目录后，通过 `pnpm dev:ios` 重新构建并启动。横屏首页加载成功，新根目录带有 `debian-13.8-arm64` 标记。旧目录中的 `/root/.looi-codex` 没有出现在新环境。

魅族 20 Pro 在独立的 ADB 测试目录使用 APK 内的 PRoot 和 Debian 镜像执行 `/bin/sh`。系统报告 Debian 13.8、arm64 和 apt 3.0.4，CA 证书可读。此次真机检查覆盖 guest 启动，未经过 Android App 界面。

## 预置 jq/curl 与 Node.js / npm / npx 实测

2026-12-03，iPhone 16e 模拟器（iOS 26.3），通过 `xcrun simctl spawn` 使用重编后的 `libish.a`、`libish_emu.a`、`libfakefs.a` 与全新生成的 `ios/debian-88b4c6c8f16d5088.tar.gz` 独立探针验证：

- **镜像体积**：`sources.lock.json` 锁定 Debian 13.8 官方 `jq`（`1.7.1-6+deb13u4`）与 `curl`（`8.14.1-2+deb13u7`）共 26 个 `.deb`（5,072,552 字节），由 `debian-rootfs.py` 离线合并后，`debian-88b4c6c8f16d5088.tar.gz` 为 38 MiB（原 32 MiB），`ios/debian-88b4c6c8f16d5088.tar.gz` 为 37 MiB（原 31 MiB）。
- **iSH 补丁验证**：
  - `ish-arm64-smov.patch` 补齐 `SMOV` 指令（此前 `Node.js v22.23.5` 内 `simdjson::arm64` 执行 `0x0e012d2c` 触发 `SIGILL`），独立汇编回归 `arm64-smov` 输出 `ARM64 smov PASS`，退出 0。
  - `ish-debian-network.patch` 为 `netlink_stub_reply` 补充 `RTM_GETLINK`（`RTM_NEWLINK`），并将 `netlink` 批量包上限从 4096 收紧为 1536 字节、增大 `SO_RCVBUF`/`SO_SNDBUF` 至 65536，解决了 glibc `getifaddrs()`（`os.networkInterfaces()`）因缺失链路索引引起的无限 `sendto` 重试挂起。

| 验证命令（全新镜像，未运行 apt 安装） | 退出码 | 耗时 | 实测结果 |
| --- | --- | --- | --- |
| `/workspace/arm64-smov` | 0 | — | 输出 `ARM64 smov PASS` |
| `jq --version && printf '{"a":[1,2,3]}\n' \| jq '.a \| add'` | 0 | — | `/usr/bin/jq`，输出 `jq-1.7` 与 `6` |
| `curl -fsSL https://api.github.com/zen` | 0 | — | `curl 8.14.1`，返回 HTTP 200 文本 |
| `dpkg --audit && apt-get check` | 0 | — | 零损坏或未配置软件包 |
| `node -v`（官方 `v22.23.5` Linux ARM64） | 0 | 0.35s | 输出 `v22.23.5` |
| `node -e 'Object.keys(require("os").networkInterfaces())'` | 0 | 0.93s | 返回 9 个网络接口（`lo0`、`en0` 等） |
| `npm -v` / `npx --version` | 0 | 1.83s / 1.62s | 均输出 `10.9.9` |
| `node -e 'fetch("https://registry.npmmirror.com/skills/latest")...'` | 0 | 4.63s | 返回 `STATUS: 200 1.10.0` |
| `node -e 'fetch("https://registry.npmjs.org/skills/latest")...'` | 0 | 5.26s | 返回 `npmjs 200` |
| `node -e 'fetch("https://open.feishu.cn/lark-cli/skills/regular")...'` | 0 | 3.80s | 返回 `feishu-skills 200` |
| `node -e 'fetch("https://api.github.com/zen")...'` | 1 | 6.97s | 当前测试网络下两次遇到 TLS `ECONNRESET` |
| `npx --yes --registry=https://registry.npmmirror.com skills --version` | 0 | 27.52s | 首次远程拉包并输出 `1.10.0` |
| `npx --yes --registry=https://registry.npmmirror.com skills --help` | 0 | 12.02s | 命中缓存后打印帮助信息 |

注：当前仅把 `jq` 和 `curl` 合入基础 Debian 镜像；官方 `Node.js v22.23.5` 压缩包为 29 MiB（解压后 207 MiB），本次作为独立验证数据，未默认打入基础镜像。

## 预置 Python 3 / pip / venv 实测

2026-12-03，iPhone 16e 模拟器（iOS 26.3），通过 `xcrun simctl spawn` 使用 `apps/nsh/native/linux/ish_host.m`、静态链接 `libish.a`、`libish_emu.a`、`libfakefs.a` 与全新生成的 `ios/debian-f0539173a1d5f1b9.tar.gz` 独立探针验证：

- **镜像体积**：`sources.lock.json` 在原有 26 个包（5,072,552 字节）基础上合入 Debian 13.8 官方 `python3`（`3.13.5-1`）、`python3-pip`（`25.1.1+dfsg-1`）、`python3-venv`（`3.13.5-1`）及强依赖（含 `ca-certificates 20250419+deb13u1` 与 `openssl 3.5.9-1~deb13u1`）新增 22 个 `.deb`（12,052,520 字节），总计 48 个 `.deb`（17,125,072 字节 / 16.33 MiB）。由 `debian-rootfs.py` 离线合并后（同时写入 `/usr/lib/ssl -> /etc/ssl`、`/usr/local/lib/python3.13/dist-packages`、`/etc/python3/debian_config` 与开启 `break-system-packages = true` 的 `/etc/pip.conf`），`debian-f0539173a1d5f1b9.tar.gz` 为 56,094,629 字节（53.50 MiB，原 38 MiB），`ios/debian-f0539173a1d5f1b9.tar.gz` 为 54,537,684 字节（52.01 MiB，原 37 MiB）。
- **构建工具补丁**：`ish-fakefsify-utf8.patch` 在 `tools/fakefsify.c` 启动时调用 `setlocale(LC_CTYPE, ...)` 启用 UTF-8 locale，解决了 `ca-certificates` 内含非 ASCII 路径（`NetLock_Arany_=Class_Gold=_Főtanúsítvány.crt`）导致 `fakefsify` 在默认 `"C"` locale 下报错退出的问题。

| 验证命令（全新镜像，未运行 apt 安装） | 退出码 | 耗时 | 实测结果 |
| --- | --- | --- | --- |
| `dpkg --audit && apt-get check` | 0 | 0.17s | 零损坏或未配置软件包 |
| `jq --version && curl --version \| head -n 1` | 0 | 0.52s | `jq-1.7` 与 `curl 8.14.1` |
| `python3 --version && pip --version && pip3 --version` | 0 | 24.52s | `Python 3.13.5` 与 `pip 25.1.1 from /usr/lib/python3/dist-packages/pip (python 3.13)` |
| `python3 -c 'import subprocess, json; out=subprocess.check_output(["curl", "-fsSL", "https://registry.npmmirror.com/skills/latest"], text=True); print(json.loads(out)["version"])'` | 0 | 4.24s | 输出 `1.10.0` |
| `python3 -c '... socket.create_connection + ssl.wrap_socket("registry.npmmirror.com", 443) ...'` | 0 | 2.89s | `tcp connect 0.11s`、`create_default_context 0.18s`、`TLSv1.3` 握手 `0.83s`（`TLS_AES_128_GCM_SHA256`） |
| `python3 -c 'import json, ssl, urllib.request, sqlite3, datetime; r=urllib.request.urlopen("https://registry.npmmirror.com/skills/latest", timeout=20); print(r.status, json.loads(r.read().decode())["version"])'` | 0（首次 1） | 6.04s（首次 24.40s） | 首次出现单次 20s TLS 握手超时（`TimeoutError: _ssl.c:1012`）；重试返回 `200 1.10.0` |
| `python3 -m venv /tmp/testvenv && /tmp/testvenv/bin/python --version && /tmp/testvenv/bin/pip --version` | 0 | 65.68s | 创建隔离环境，输出 `Python 3.13.5` 与 `/tmp/testvenv/lib/python3.13/site-packages/pip` |
| `pip install --no-cache-dir requests && python3 -c 'import requests; r=requests.get("https://registry.npmmirror.com/skills/latest", timeout=20); print(requests.__version__, r.status_code)'` | 0 | 50.45s | 免 PEP 668 拦截安装 `requests 2.34.2`（含 `charset_normalizer` `manylinux2014_aarch64` wheel）并返回 `2.34.2 200` |
| `pip install --no-cache-dir pydantic && python3 -c 'import pydantic; print(pydantic.__version__, pydantic.BaseModel)'` | 0 | 66.36s | 无需 `gcc` 直接安装含 Rust 扩展的 `pydantic-core 2.50.5`（`manylinux2014_aarch64` wheel），输出 `2.14.4 <class 'pydantic.main.BaseModel'>` |
