#!/usr/bin/env node
/**
 * Local CLI for desktop Agents and scripts to inspect/control a paired Super LOOI mobile device
 * via the running Orca plugin's loopback RPC server (~/.super-looi/orca-bridge.json).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const USAGE = `Super LOOI Orca Bridge CLI

Usage:
  super-looi-bridge status
  super-looi-bridge embodied status
  super-looi-bridge camera snap [--facing front|back] [--dim 320|640|1280] [--fresh] [--out <file.jpg>]
  super-looi-bridge camera stream start [--facing front|back] [--dim 320|640|1280] [--fps <1-15>]
  super-looi-bridge camera stream stop
  super-looi-bridge body move <forward|backward|turn_left|turn_right|move> [--ms <50-5000>] [--speed <-127..127>] [--turn <-127..127>]
  super-looi-bridge body head (<degrees> | up | center | down)
  super-looi-bridge body light (on [--brightness <0-100>] | off)
  super-looi-bridge body drive --speed <-127..127> --turn <-127..127> [--ttl <100-2000>]
  super-looi-bridge body stop
  super-looi-bridge motion heading [--reset <deg>]
  super-looi-bridge schedules list
  super-looi-bridge schedules runs [--rule <ruleId>] [--limit <n>]
  super-looi-bridge schedules create [--file <spec.json>] [--id <id>] --title <title>
      (--prompt <text> | --prompt-file <path>)
      (--interval <seconds> | --cron <expr> | --once <iso>)
      [--policy check_only|authorized_action] [--disabled]
      [--precheck-entry <relPath>] [--precheck-file <localPath>]
      [--precheck-runtime python3|sh] [--precheck-timeout <seconds>] [--precheck-desc <text>]
      [--stop-on-match] [--dedupe-key <key>] [--expires-at <iso>]
  super-looi-bridge schedules update <ruleId> [--file <patch.json>] [--title <title>]
      [--prompt <text> | --prompt-file <path>]
      [--interval <seconds> | --cron <expr> | --once <iso>]
      [--policy check_only|authorized_action] [--enable | --disable]
      [--precheck-entry <relPath>] [--precheck-file <localPath>] [--clear-precheck]
  super-looi-bridge schedules enable <ruleId>
  super-looi-bridge schedules disable <ruleId>
  super-looi-bridge schedules run <ruleId>
  super-looi-bridge schedules delete <ruleId>
  super-looi-bridge schedules sync
  super-looi-bridge rpc <method> [jsonParams]

Environment:
  SUPER_LOOI_BRIDGE_INFO_PATH  Override discovery file (default ~/.super-looi/orca-bridge.json)
`;

function resolveDiscoveryPath() {
  const override = process.env.SUPER_LOOI_BRIDGE_INFO_PATH?.trim();
  if (override) return path.resolve(override);
  return path.join(os.homedir(), ".super-looi", "orca-bridge.json");
}

function readDiscovery() {
  const filePath = resolveDiscoveryPath();
  if (!fs.existsSync(filePath)) {
    throw new Error(
      `[stage=bridge.cli.discover code=ERR_BRIDGE_NOT_RUNNING] Discovery file not found at ${filePath}. Make sure the Super LOOI plugin is active in Orca.`,
    );
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch (error) {
    throw new Error(
      `[stage=bridge.cli.discover code=ERR_INVALID_DISCOVERY] Failed to parse ${filePath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (!parsed?.rpcUrl || !parsed?.token) {
    throw new Error(
      `[stage=bridge.cli.discover code=ERR_INVALID_DISCOVERY] Discovery file ${filePath} is missing rpcUrl or token`,
    );
  }
  return parsed;
}

async function callRpc(name, input) {
  const info = readDiscovery();
  let res;
  try {
    res = await fetch(info.rpcUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${info.token}`,
      },
      body: JSON.stringify({ name, ...(input !== undefined ? { input } : {}) }),
      signal: AbortSignal.timeout(35_000),
    });
  } catch (error) {
    const isTimeout = error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
    throw new Error(
      `[stage=bridge.cli.fetch code=${isTimeout ? "ERR_BRIDGE_TIMEOUT" : "ERR_BRIDGE_UNREACHABLE"}] Failed to reach ${info.rpcUrl}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new Error(`[stage=bridge.cli.response code=ERR_INVALID_JSON] HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  if (!res.ok || json.ok === false) {
    const msg = json?.error?.message || `HTTP ${res.status} RPC error`;
    const code = json?.error?.code || "ERR_RPC_FAILED";
    throw new Error(msg.includes("[stage=") ? msg : `[stage=bridge.cli.rpc code=${code}] ${msg}`);
  }
  return json.output;
}

const BOOLEAN_FLAGS = new Set([
  "disabled",
  "disable",
  "enable",
  "stop-on-match",
  "clear-precheck",
  "fresh",
]);

function parseFlags(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--") || arg === "--") {
      if (arg === "--") {
        positionals.push(...argv.slice(i + 1));
        break;
      }
      positionals.push(arg);
      continue;
    }
    const eqIdx = arg.indexOf("=");
    if (eqIdx > 2) {
      const key = arg.slice(2, eqIdx);
      const val = arg.slice(eqIdx + 1);
      flags[key] = BOOLEAN_FLAGS.has(key) ? val !== "false" && val !== "0" : val;
      continue;
    }
    const key = arg.slice(2);
    if (BOOLEAN_FLAGS.has(key)) {
      flags[key] = true;
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined) {
      throw new Error(`[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Flag --${key} requires a value`);
    }
    flags[key] = next;
    i += 1;
  }
  return { positionals, flags };
}

function buildTriggerFromFlags(flags) {
  if (flags.interval !== undefined) {
    const sec = Number(flags.interval);
    if (!Number.isFinite(sec)) {
      throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] --interval must be a number of seconds");
    }
    return { kind: "interval", everySeconds: sec };
  }
  if (flags.cron !== undefined) {
    return { kind: "cron", expr: String(flags.cron) };
  }
  if (flags.once !== undefined) {
    return { kind: "once", runAt: String(flags.once) };
  }
  return undefined;
}

function readTextFileOrThrow(filePath, flagName) {
  const abs = path.resolve(filePath);
  try {
    return fs.readFileSync(abs, "utf8");
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "ERR_FILE_READ";
    throw new Error(
      `[stage=bridge.cli.args code=${code}] Failed to read ${flagName} (${abs}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function readJsonFile(filePath) {
  const text = readTextFileOrThrow(filePath, "--file");
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(
      `[stage=bridge.cli.args code=ERR_INVALID_JSON] Invalid JSON in --file (${filePath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function buildSchedulePayloadFromFlags(flags, isUpdate) {
  const base = typeof flags.file === "string" ? readJsonFile(flags.file) : {};
  const payload = { ...base };
  if (!isUpdate && typeof flags.id === "string") payload.id = flags.id;
  if (typeof flags.title === "string") payload.title = flags.title;
  if (typeof flags["prompt-file"] === "string") {
    payload.prompt = readTextFileOrThrow(flags["prompt-file"], "--prompt-file");
  } else if (typeof flags.prompt === "string") {
    payload.prompt = flags.prompt;
  }
  const trigger = buildTriggerFromFlags(flags);
  if (trigger) payload.trigger = trigger;
  if (typeof flags.policy === "string") payload.executionPolicy = flags.policy;
  if (flags.disabled === true || flags.disable === true) payload.enabled = false;
  if (flags.enable === true) payload.enabled = true;
  if (flags["stop-on-match"] === true) payload.stopOnMatch = true;
  if (typeof flags["dedupe-key"] === "string") payload.dedupeKey = flags["dedupe-key"];
  if (typeof flags["expires-at"] === "string") payload.expiresAt = flags["expires-at"];

  if (flags["clear-precheck"] === true) {
    payload.precheck = null;
  } else if (typeof flags["precheck-entry"] === "string" || typeof flags["precheck-file"] === "string") {
    const entry =
      typeof flags["precheck-entry"] === "string"
        ? flags["precheck-entry"]
        : path.basename(String(flags["precheck-file"]));
    payload.precheck = {
      kind: "script",
      entry,
      ...(typeof flags["precheck-runtime"] === "string" ? { runtime: flags["precheck-runtime"] } : {}),
      ...(flags["precheck-timeout"] !== undefined ? { timeoutSeconds: Number(flags["precheck-timeout"]) } : {}),
      ...(typeof flags["precheck-desc"] === "string" ? { description: flags["precheck-desc"] } : {}),
    };
    if (typeof flags["precheck-file"] === "string") {
      payload.precheckScript = readTextFileOrThrow(flags["precheck-file"], "--precheck-file");
    }
  }
  return payload;
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 0 || argv.includes("--help") || argv.includes("-h")) {
    process.stdout.write(USAGE);
    return;
  }
  const { positionals, flags } = parseFlags(argv);
  const [group, sub, arg3] = positionals;

  let result;
  if (group === "status") {
    const bridge = await callRpc("bridge.state");
    let overview = null;
    let overviewError;
    if (bridge?.status === "connected") {
      try {
        overview = await callRpc("mobile.overview.get");
      } catch (error) {
        overviewError = error instanceof Error ? error.message : String(error);
      }
    }
    result = { bridge, overview, ...(overviewError ? { overviewError } : {}) };
  } else if (group === "rpc") {
    if (!sub) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: rpc <method> [jsonParams]");
    let params;
    if (arg3 !== undefined) {
      try {
        params = JSON.parse(arg3);
      } catch (error) {
        throw new Error(
          `[stage=bridge.cli.args code=ERR_INVALID_JSON] Invalid jsonParams: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    result = await callRpc(sub, params);
  } else if (group === "embodied") {
    if (sub === "status" || !sub) {
      const info = readDiscovery();
      const status = await callRpc("mobile.embodied.status");
      const tokenQ = info.cameraToken ? `?token=${encodeURIComponent(info.cameraToken)}` : "";
      result = {
        ...status,
        localEndpoints: {
          cameraStreamUrl: `${info.cameraStreamUrl ?? `${info.baseUrl}/api/camera/stream`}${tokenQ}`,
          cameraLatestUrl: `${info.cameraLatestUrl ?? `${info.baseUrl}/api/camera/latest.jpg`}${tokenQ}`,
        },
      };
    } else {
      throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_SUBCOMMAND] Unknown embodied command: ${String(sub)}`);
    }
  } else if (group === "camera") {
    if (sub === "snap") {
      const frame = await callRpc("mobile.camera.latest", {
        ...(typeof flags.facing === "string" ? { facing: flags.facing } : {}),
        ...(flags.dim !== undefined ? { maxDimension: Number(flags.dim) } : {}),
        ...(flags.fresh === true ? { fresh: true } : {}),
      });
      let savedTo;
      if (typeof flags.out === "string" && flags.out.trim()) {
        const targetPath = path.resolve(flags.out.trim());
        try {
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, Buffer.from(frame.jpegBase64, "base64"));
          savedTo = targetPath;
        } catch (error) {
          const code = error && typeof error === "object" && "code" in error ? String(error.code) : "ERR_FILE_WRITE";
          throw new Error(
            `[stage=bridge.cli.save code=${code}] Failed to write snapshot to ${targetPath}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      const { jpegBase64, ...meta } = frame;
      result = savedTo ? { ...meta, savedTo } : { ...meta, jpegBase64Length: jpegBase64.length };
    } else if (sub === "stream") {
      if (arg3 === "start") {
        const info = readDiscovery();
        const stream = await callRpc("mobile.camera.stream.start", {
          ...(typeof flags.facing === "string" ? { facing: flags.facing } : {}),
          ...(flags.dim !== undefined ? { maxDimension: Number(flags.dim) } : {}),
          ...(flags.fps !== undefined ? { maxFps: Number(flags.fps) } : {}),
        });
        const tokenQ = info.cameraToken ? `?token=${encodeURIComponent(info.cameraToken)}` : "";
        result = {
          stream,
          streamUrl: `${info.cameraStreamUrl ?? `${info.baseUrl}/api/camera/stream`}${tokenQ}`,
          latestUrl: `${info.cameraLatestUrl ?? `${info.baseUrl}/api/camera/latest.jpg`}${tokenQ}`,
        };
      } else if (arg3 === "stop") {
        result = await callRpc("mobile.camera.stream.stop");
      } else {
        throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: camera stream <start|stop>");
      }
    } else {
      throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_SUBCOMMAND] Unknown camera command: ${String(sub ?? "")}`);
    }
  } else if (group === "body") {
    if (sub === "move") {
      if (!arg3) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: body move <forward|backward|turn_left|turn_right|move>");
      result = await callRpc("mobile.body.pulse", {
        action: arg3,
        ...(flags.ms !== undefined ? { durationMs: Number(flags.ms) } : {}),
        ...(flags.speed !== undefined ? { speed: Number(flags.speed) } : {}),
        ...(flags.turn !== undefined ? { turn: Number(flags.turn) } : {}),
      });
    } else if (sub === "head") {
      if (!arg3) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: body head (<degrees>|up|center|down)");
      const payload =
        arg3 === "up"
          ? { action: "head_up" }
          : arg3 === "center"
            ? { action: "head_center" }
            : arg3 === "down"
              ? { action: "head_down" }
              : { action: "head_set", headDegrees: Number(arg3) };
      result = await callRpc("mobile.body.pulse", payload);
    } else if (sub === "light") {
      if (arg3 !== "on" && arg3 !== "off") {
        throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: body light <on|off> [--brightness <0-100>]");
      }
      const payload =
        arg3 === "on" && flags.brightness !== undefined
          ? { action: "light_set", brightness: Number(flags.brightness) }
          : { action: arg3 === "on" ? "light_on" : "light_off" };
      result = await callRpc("mobile.body.pulse", payload);
    } else if (sub === "drive") {
      result = await callRpc("mobile.body.servo.drive", {
        speed: Number(flags.speed),
        turn: Number(flags.turn),
        ...(flags.ttl !== undefined ? { ttlMs: Number(flags.ttl) } : {}),
      });
    } else if (sub === "stop") {
      result = await callRpc("mobile.body.stop");
    } else {
      throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_SUBCOMMAND] Unknown body command: ${String(sub ?? "")}`);
    }
  } else if (group === "motion") {
    if (sub === "heading" || !sub) {
      result = await callRpc("mobile.motion.heading", {
        ...(flags.reset !== undefined ? { resetHeadingDeg: Number(flags.reset) } : {}),
      });
    } else {
      throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_SUBCOMMAND] Unknown motion command: ${String(sub)}`);
    }
  } else if (group === "schedules") {
    if (sub === "list") {
      result = await callRpc("mobile.schedules.snapshot");
    } else if (sub === "runs") {
      const ruleId = typeof flags.rule === "string" ? flags.rule : arg3;
      const limit = flags.limit !== undefined ? Number(flags.limit) : 40;
      result = await callRpc("mobile.schedules.runs.list", { ...(ruleId ? { ruleId } : {}), limit });
    } else if (sub === "create") {
      const input = buildSchedulePayloadFromFlags(flags, false);
      result = await callRpc("mobile.schedules.create", input);
    } else if (sub === "update") {
      if (!arg3) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: schedules update <ruleId> [flags]");
      const patch = buildSchedulePayloadFromFlags(flags, true);
      result = await callRpc("mobile.schedules.update", { ruleId: arg3, patch });
    } else if (sub === "enable" || sub === "disable") {
      if (!arg3) throw new Error(`[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: schedules ${sub} <ruleId>`);
      result = await callRpc("mobile.schedules.setEnabled", { ruleId: arg3, enabled: sub === "enable" });
    } else if (sub === "run") {
      if (!arg3) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: schedules run <ruleId>");
      result = await callRpc("mobile.schedules.runNow", { ruleId: arg3 });
    } else if (sub === "delete") {
      if (!arg3) throw new Error("[stage=bridge.cli.args code=ERR_INVALID_PARAMS] Usage: schedules delete <ruleId>");
      result = await callRpc("mobile.schedules.delete", { ruleId: arg3 });
    } else if (sub === "sync") {
      result = await callRpc("mobile.schedules.sync");
    } else {
      throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_SUBCOMMAND] Unknown schedules command: ${String(sub ?? "")}`);
    }
  } else {
    throw new Error(`[stage=bridge.cli.args code=ERR_UNKNOWN_COMMAND] Unknown command: ${String(group)}`);
  }

  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
