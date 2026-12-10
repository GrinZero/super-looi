# Rust 跨工作树构建缓存

开发机安装 Kache 2.4.0 后，在包含仓库配置的工作树中照常执行 `pnpm build`、`pnpm dev:ios` 或 Cargo 命令。第一次编译填充本机缓存。同一台机器上新增工作树时，保留各自的 Cargo `target` 目录，Kache 会从用户缓存恢复匹配的产物。编译器版本、目标平台、特性和编译参数都会影响匹配。

## 安装

在仓库外执行以下命令，避免首次安装时 Cargo 已经开始查找仓库指定的编译器包装器。也可使用官方发布页对应平台的预编译包，将 `kache` 和 `kache-engine` 放在同一个 PATH 目录。

```sh
(cd "$(mktemp -d)" && cargo install kache --version 2.4.0 --locked)
kache --version
```

仓库根目录的 `.cargo/config.toml` 为两个 Cargo 工程设置 Rust 编译器包装器，并为使用 cc-rs 的宿主 C/C++ 构建配置编译器。交叉编译时由移动 SDK 选择目标编译器。NSH 启动脚本也把 Rust 包装器传给子进程，因此在仓库外构建锁定的 NSH CLI 时也能使用缓存。可用 shell 环境变量 `RUSTC_WRAPPER` 或 `CARGO_BUILD_RUSTC_WRAPPER` 显式选择其他 Rust 包装器。自定义宿主 C/C++ 编译器时设置 `HOST_CC` 和 `HOST_CXX`，cc-rs 会优先于通用的 `CC` 和 `CXX` 读取它们。

## 查看一次构建

| 目的 | 命令 |
| --- | --- |
| 在另一个终端观察并行编译与命中 | `kache monitor` |
| 查看近期命中、节省的编译时间和磁盘占用 | `kache stats --since 1h` |
| 导出最近一次构建会话的时间线，供 Perfetto 打开 | `kache stats --last-build --format trace -o /tmp/looi-kache-trace.json` |
| 排查 SQLite 绑定为何重新编译 | `kache explain libsqlite3_sys` |
| 查看跳过缓存的原因和涉及的 crate | `kache explain --all` |
| 检查工具链并用小型 Rust 库验证本地命中 | `kache doctor --probe` |
| 预览已删除工作树遗留的构建目录 | `kache clean --orphans --dry-run` |

Cargo 显示 `Fresh` 时直接使用当前工作树的已有产物。要测量跨树复用，在同一提交的两个新工作树中各执行一次下面的命令，让 Cargo 使用各树自己的空输出目录。第一次结束后先记录统计，再比较第二次增加的命中数。Kache 的一次统计会话可能包含多个 Cargo 命令。

```sh
cargo build --locked --manifest-path packages/quickjs-node-compat/rust/Cargo.toml \
  -p libsqlite3-sys
kache stats --since 1h
```

同机工作树共用本地缓存。跨开发机或 CI 共享需要单独配置远端存储，例如 S3，并管理凭据和读写权限。配置好后，可先用 `kache sync --manifest-path apps/nsh/Cargo.toml --pull --dry-run` 查看会为该工程拉取哪些产物。[Kache 官方文档](https://ninja.kunobi.com/docs/kache) · [2.4.0 发布包](https://github.com/kunobi-ninja/kache/releases/tag/v2.4.0)
