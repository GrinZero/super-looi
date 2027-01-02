# Rust 跨工作树构建与缓存（huacnlee/cargo）

Super LOOI 使用 [huacnlee/cargo](https://huacnlee.github.io/cargo/) 作为推荐的 Rust 跨 worktree（工作树）与跨项目编译加速方案，替代原先的编译器包装器方案。

仓库刻意**不在** `.cargo/config.toml` 中强绑任何特定缓存工具：
- 未安装 `huacnlee/cargo` 的开发机使用标准 `cargo`（`rustup` 默认代理）即可零报错、零警告开箱编译；
- 安装 `huacnlee/cargo` 后，同一开发机上所有 worktree、两个仓内 Rust 工程（`apps/nsh`、`packages/nsh-node-compat/rust`）以及锁定的外部 NSH CLI 源码会自动共享依赖产物并启用自动垃圾回收（GC）。

## 安装与校验

### 本地开发机（macOS / Linux）

```sh
curl -fsSL https://huacnlee.github.io/cargo/install.sh | sh
cargo -V
```

安装完成后，`cargo -V` 输出应包含 `huacnlee/cargo`，例如：

```text
cargo 1.102.0 (50f80389b 2026-12-25) (huacnlee/cargo 0.103.0-6, https://huacnlee.github.io/cargo/)
```

安装脚本会把原 `rustup` 的 `cargo` 备份为 `~/.cargo/bin/cargo.rustup`，并默认安装防覆盖守护（macOS `launchd` / Linux `systemd --user`），避免 `rustup update` 悄悄把 `cargo` 覆盖回标准代理。

### 卸载与恢复标准 Cargo

```sh
curl -fsSL https://huacnlee.github.io/cargo/install.sh | sh -s -- --uninstall
```

## 工作原理与注意事项

1. **统一目标目录与跨 worktree 共享**：中间构建产物写入 `~/.cargo/targets/<name>-<hash>/`，外部依赖（registry crate、git 依赖等）按编译配置共享在 `~/.cargo/targets/shared-deps/`；各 worktree 内的 `./target` 仅保留轻量投影。
2. **忽略自定义目标目录**：`huacnlee/cargo` 会主动忽略 `--target-dir`、`CARGO_TARGET_DIR`、`build.target-dir` 和 `build.build-dir` 并打印提示。仓内构建脚本（`resolve-nsh.ts`、`prepare-dev-cli.mjs`、`packages/nsh-node-compat/scripts/verify.ts`）均通过 `cargo build --message-format=json-render-diagnostics` 解析真实的 `compiler-artifact.executable` 路径，同时兼容 `huacnlee/cargo` 与标准 `cargo`。
3. **自动更新行为**：本地开发机每天至多在后台检查一次更新（日志见 `~/.cargo/.fork-update.log`）；当存在 `CI` 环境变量（如 GitHub Actions）时会自动关闭后台更新。

## 自动 GC 与 `[build.gc]` 可选配置

`huacnlee/cargo` 在每次构建完成后（默认至多每小时一次）会自动清理过期编译单元并控制磁盘占用，无需手工跑 `cargo clean`。

如需自定义体积上限或过期时间，请在**用户全局** `~/.cargo/config.toml` 中配置（不要写入仓库级 `.cargo/config.toml`，否则标准 `cargo` 会输出 `unused config key` 警告）：

```toml
# ~/.cargo/config.toml
[build.gc]
max-size = "auto"              # 或指定上限，如 "15 GiB"、"none"
shared-max-size = "50 GiB"     # ~/.cargo/targets/shared-deps 上限
projects-max-size = "50 GiB"   # 所有工程目录合计上限
max-unused = "1 day"           # 工程过期清理周期
shared-max-unused = "7 days"   # 共享依赖过期清理周期
frequency = "1 hour"           # 自动 GC 触发最小间隔
```

## GitHub Actions CI 接入说明

仓内所有涉及 Rust/Cargo 的工作流（`mobile-check.yml`、`mobile-build.yml`、`plugin-build.yml`）统一通过 `.github/actions/setup-huacnlee-cargo/action.yml` 安装与校验 `huacnlee/cargo`：
- 使用官方 `install.sh --no-guard`（CI 一次性环境无需守护进程，且 `CI=true` 自动禁用后台更新）；
- 将 `$HOME/.cargo/bin` 写入 `GITHUB_PATH` 并断言 `cargo -V` 包含 `huacnlee/cargo`；
- 在 runner 的 `~/.cargo/config.toml` 写入受控的 `[build.gc]` 上限（默认 `max-size = "4 GiB"`、`shared-max-size = "4 GiB"`、`projects-max-size = "2 GiB"`），避免 GitHub Actions 缓存体积膨胀；
- 配合 `actions/cache` 跨 run 缓存 `~/.cargo/targets`、`~/.cargo/registry/cache` 与 `~/.cargo/git/db`。
