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
