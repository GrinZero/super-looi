# Linux Shell third-party sources

- iSH ARM64: OpenMinis/ish-arm64, commit `0fd17a135e78b7a0cf08a4f5831217bbb76ed22f`. Copyright notices and authors: `ish-GPL-3.0.md`. License: GPLv3 and `LICENSE.IOS`.
- PRoot: OpenMinis/proot, commit `8b31a69345730692f2f49a88694fdcaec78b2031`. Copyright STMicroelectronics and contributors. License and authors: `proot-GPL-2.0.txt`.
- Termux PRoot loader: proot 5.1.107-70, supplied by OpenMinis commit `1a71df0f381cefde80bf912b723de6f9831bc177`; exact SHA-256 is in `sources.lock.json`.
- talloc 2.4.2: Copyright Andrew Tridgell (2004), Stefan Metzmacher (2006), Samba contributors. LGPLv3 or later; see `LGPL-3.0.txt`. Source: https://download.samba.org/pub/talloc/talloc-2.4.2.tar.gz
- Debian 13.8 arm64 slim: per-package licenses in /usr/share/doc/*/copyright. Pre-installs official Debian `jq`, `curl`, `python3`, `python3-pip`, and `python3-venv` packages and their required dependencies (exact pinned versions and SHA-256 digests in `sources.lock.json`, per-package copyright notices included in `/usr/share/doc/*/copyright` inside the rootfs). Matching Debian archive: https://snapshot.debian.org/archive/debian/20261123T000000Z/ . Mozilla CA certificates from Debian ca-certificates 20250419+deb13u1: https://sources.debian.org/src/ca-certificates/ .
- The Codex plugin downloads the official Linux ARM64 CLI from npm when installed. Copyright OpenAI. Apache-2.0. See `codex-Apache-2.0.txt`.

The Super LOOI iSH host bridge is `apps/nsh/native/linux/ish_host.m`. Complete application source and build instructions are described in `docs/nsh-linux-shell.md`.
