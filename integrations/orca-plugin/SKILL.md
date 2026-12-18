---
name: super-looi-embodied
description: Observe the physical workspace through a paired Super LOOI phone camera (on-demand JPEG snapshots) and control the LOOI robotic base (move, turn, head pitch, fill light, continuous servo drive, emergency stop, IMU heading) or inspect/close active WebRTC live sessions via the local super-looi-bridge CLI.
---

# Super LOOI Embodied CLI

Use `node integrations/orca-plugin/bin/super-looi-bridge.mjs` (or add an alias `super-looi-bridge`) to capture phone camera snapshots, inspect WebRTC session state, and drive the LOOI robotic base through the active Orca plugin (`~/.super-looi/orca-bridge.json`).

For real-time live H.264 video, bidirectional Opus audio talkback, and unordered WebRTC DataChannel teleop, open the **Super LOOI Workbench -> Embodied** tab inside Orca.

## Prerequisites

1. The Super LOOI Orca plugin is running on Mac.
2. The paired Super LOOI mobile app is in the foreground with **Remote Embodied Mode** enabled in **Orca Desktop Bridge** settings.

## Commands

All commands print JSON to stdout and preserve real `[stage=... code=...] reason` errors on stderr.

```bash
# 1. Check embodied mode, camera hardware, WebRTC session state, base telemetry, and IMU heading
node integrations/orca-plugin/bin/super-looi-bridge.mjs embodied status

# 2. Capture a single JPEG frame on demand (front|back, 320|640|1280)
node integrations/orca-plugin/bin/super-looi-bridge.mjs camera snap --facing front --dim 640 --out /tmp/looi-frame.jpg

# 3. Inspect or close an active WebRTC live session
node integrations/orca-plugin/bin/super-looi-bridge.mjs webrtc status
node integrations/orca-plugin/bin/super-looi-bridge.mjs webrtc close --reason cli_cleanup

# 4. Bounded discrete base motions (auto-brake after --ms, 50..5000ms)
node integrations/orca-plugin/bin/super-looi-bridge.mjs body move forward --ms 450
node integrations/orca-plugin/bin/super-looi-bridge.mjs body move turn_left --ms 300
node integrations/orca-plugin/bin/super-looi-bridge.mjs body move move --speed 35 --turn -20 --ms 500

# 5. Head pitch (0..90 deg or up|center|down) and fill light
node integrations/orca-plugin/bin/super-looi-bridge.mjs body head 35
node integrations/orca-plugin/bin/super-looi-bridge.mjs body head up
node integrations/orca-plugin/bin/super-looi-bridge.mjs body light on --brightness 80
node integrations/orca-plugin/bin/super-looi-bridge.mjs body light off

# 6. Continuous differential drive with watchdog auto-stop (--ttl 100..2000ms, default 600ms)
node integrations/orca-plugin/bin/super-looi-bridge.mjs body drive --speed 30 --turn -10 --ttl 500

# 7. Immediate emergency stop (always allowed, even if mode is off)
node integrations/orca-plugin/bin/super-looi-bridge.mjs body stop

# 8. Read or reset phone IMU heading angle
node integrations/orca-plugin/bin/super-looi-bridge.mjs motion heading
node integrations/orca-plugin/bin/super-looi-bridge.mjs motion heading --reset 0
```

## Safety Rules

- Always check `embodied status` before issuing base motions; inspect `body.cliffState.anyTriggered` to avoid driving near table edges.
- Prefer short discrete `body move --ms ...` pulses for LLM observation loops; call `body stop` immediately if anything looks unexpected.
- Close unused WebRTC sessions (`webrtc close` or in the Workbench UI) when done to save phone battery and release the camera/audio hardware.
