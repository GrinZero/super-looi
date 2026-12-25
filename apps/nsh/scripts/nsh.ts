import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir, networkInterfaces } from "node:os";
import { developmentKeys } from "./development-plugins.js";
import { resolveNsh, revision } from "./resolve-nsh.js";
import { resolve } from "node:path";
import { parseEnv } from "node:util";
import {
  nativePluginEnvironment,
  patchIosApp,
  verifyAndroidReleaseApk,
} from "./native-plugins.mjs";
import { buildRuntime } from "./build-runtime.js";
import { isIosSimulatorBuild, isLangfuseRunning, pickBuildVariables } from "./build-env.mjs";
import { prepareLinuxShell } from "./prepare-linux-shell.mjs";
import { prepareSherpaKws } from "./prepare-sherpa-kws.mjs";
import { prepareAndroidRuntime, prepareDevCli } from "./prepare-dev-cli.mjs";
import { isIosSimulatorDevice, runIosDevice } from "./ios-device.mjs";

const app = resolve(import.meta.dirname, "..");
const repo = resolve(app, "../..");

const config = existsSync(resolve(repo, ".env"))
  ? parseEnv(readFileSync(resolve(repo, ".env"), "utf8"))
  : {};
// NSH also runs Cargo in its external CLI checkout and generated host projects.
process.env.CARGO_BUILD_RUSTC_WRAPPER ??= "kache";
let binary = resolveNsh(config);
const [command = "check", ...args] = process.argv.slice(2);
const option = (name: string) => {
  const index = args.indexOf(name);
  return index < 0
    ? args.find((arg) => arg.startsWith(`${name}=`))?.slice(name.length + 1)
    : args[index + 1];
};
const target = option("--target");
const isIos = command.endsWith("-ios") || target === "ios" || target === "ios-simulator";
const isAndroid = command.endsWith("-android") || target === "android";
const iosDevice = target === "ios" ? option("--device") : undefined;
const iosSimulator = isIosSimulatorBuild(command, target, iosDevice) ||
  (command === "run" && !!iosDevice && !args.includes("--help") && isIosSimulatorDevice(iosDevice));
// NSH's interactive run host requires a live development server. A signed
// package can start offline and keep running after the terminal exits.
const standaloneIos = command === "run" && target === "ios" && !iosSimulator &&
  Boolean(option("--device")) && !args.includes("--help") &&
  (process.env.IOS_ATTACH_CONSOLE ?? config.IOS_ATTACH_CONSOLE) !== "1" &&
  args.every((arg, i) => ["--device", "--target", "--sign", "--profile"].includes(args[i - 1] ?? "") ||
    /^--(device|target|sign|profile)(=|$)/.test(arg) || arg === "--release");
process.env.LOOI_PLUGIN_PUBLIC_KEY = (process.env.LOOI_PLUGIN_PUBLIC_KEY || config.LOOI_PLUGIN_PUBLIC_KEY || "").trim();
delete process.env.LOOI_PLUGIN_DEV_URL;
delete process.env.LOOI_BUNDLED_PLUGIN_SOURCE;
if ((command === "dev" || command === "run") && !args.includes("--help")) {
  const keys = developmentKeys(binary);
  process.env.LOOI_PLUGIN_PUBLIC_KEY = readFileSync(resolve(keys, "root.pub"), "utf8").trim();
  const addresses = Object.values(networkInterfaces()).flat();
  const host = process.env.LOOI_PLUGIN_DEV_HOST ?? config.LOOI_PLUGIN_DEV_HOST ??
    (iosSimulator || isAndroid || (command === "dev" && target === "ios") ? "127.0.0.1" : addresses.find(a => a?.family === "IPv4" && !a.internal)?.address ?? "127.0.0.1");
  const port = process.env.LOOI_PLUGIN_DEV_PORT ?? config.LOOI_PLUGIN_DEV_PORT ?? "38371";
  if (isAndroid && host === "127.0.0.1") {
    const serial = option("--device");
    const forwarded = spawnSync("adb", [...(serial ? ["-s", serial] : []), "reverse", `tcp:${port}`, `tcp:${port}`], {encoding:"utf8"});
    if (forwarded.status !== 0) throw new Error(`plugin.dev.adb: ${forwarded.error ?? forwarded.stderr}`);
  }
  process.env.LOOI_PLUGIN_DEV_URL = `http://${host}:${port}`;
  console.log(`[plugin.dev] ${process.env.LOOI_PLUGIN_DEV_URL}`);
  const watcher = spawn(process.execPath, ["--import","tsx","scripts/watch-plugins.ts"], {
    cwd: app, env: {...process.env, LOOI_PLUGIN_DEV_PORT:port, NSH_CLI_PATH:binary}, stdio:["ignore","inherit","inherit","ipc"],
  });
  process.env.LOOI_BUNDLED_PLUGIN_SOURCE = await new Promise<string>((done,reject) => {
    watcher.once("message", (source: string) => done(source));
    watcher.once("error", reject);
    watcher.once("exit", code => reject(new Error(`plugin.dev server exited: ${code}`)));
  });
  process.once("exit", () => watcher.kill());
  watcher.unref();
  watcher.channel?.unref();
}
if (command === "package" && !(/^[A-Za-z0-9+/]{43}=$/.test(process.env.LOOI_PLUGIN_PUBLIC_KEY) && Buffer.from(process.env.LOOI_PLUGIN_PUBLIC_KEY, "base64").toString("base64") === process.env.LOOI_PLUGIN_PUBLIC_KEY)) {
  throw new Error("Mobile packages require a 32-byte base64 LOOI_PLUGIN_PUBLIC_KEY");
}
const androidRelease = command === "package" && target === "android" && !args.includes("--help");
let signingPassword: string | undefined;
if (androidRelease) {
  const directory = resolve(homedir(), ".config/super-looi/android-release");
  const keystore = option("--keystore") ?? process.env.ANDROID_RELEASE_KEYSTORE ?? resolve(directory, "release.p12");
  if (!existsSync(keystore)) throw new Error(`Android release keystore missing: ${keystore}`);
  if (!option("--keystore")) args.push("--keystore", keystore);
  if (!option("--key-alias")) args.push("--key-alias", "super-looi");
  if (!option("--keystore-password")) {
    signingPassword = process.env.NSH_KEYSTORE_PASSWORD ?? readFileSync(resolve(directory, "password"), "utf8").trimEnd();
  }
}
const devToolchain = args.includes("--help") ? undefined : prepareDevCli(binary, revision);
if (devToolchain) binary = devToolchain.binary;
// Keep mobile host bundles compact during development and on-device tests;
// `dev` still hot-reloads the worker bundle via `bundled_dev_worker_path()` injected by `build.rs`.
if ((command === "dev" || command === "run" ||
    ((command === "test" || command.startsWith("ui-")) && (isIos || isAndroid))) &&
    !args.includes("--release")) {
  args.push("--release");
}
if (command === "dev" && target === "ios") {
  process.env.LOOI_SIMULATOR_PROXY = "";
}
const androidDevice = target === "android" ? option("--device") : undefined;
if (command === "run" && androidDevice) {
  const values = { ...config, ...process.env };
  const enabled = await isLangfuseRunning(values);
  process.env.LOOI_DEBUG_TELEMETRY = enabled ? "1" : "0";
  if (enabled) {
    const url = new URL(values.LANGFUSE_BASE_URL!);
    if (["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)) {
      const port = url.port || (url.protocol === "https:" ? "443" : "80");
      const result = spawnSync("adb", ["-s", androidDevice, "reverse", `tcp:${port}`, `tcp:${port}`], { encoding: "utf8" });
      if (result.status !== 0) throw new Error(`Langfuse Android port forwarding failed: ${result.stderr || result.error}`);
    }
  }
  console.log(`Langfuse 上报：${enabled ? "已自动开启" : "未开启（服务不可用或未配置凭据）"}`);
}
// Generated business code must be fresh even for a clean checkout's direct run.
const runtimeBuild = command !== "--help" && command !== "--version"
  ? await buildRuntime({ release: command === "package" || command.startsWith("release-"), developmentHost: (command === "run" && !standaloneIos) || command === "dev", debugTelemetry: command === "run" || command === "dev", development: command === "dev", simulator: iosSimulator })
  : undefined;
const buildVariables = pickBuildVariables(config);
if (command === "build" || command === "package" || target === "android" || target === "ios" || target === "ios-simulator" || command.endsWith("-android") || command.endsWith("-ios"))
  await prepareSherpaKws(target === "android" || command.endsWith("-android") ? "android" : target === "ios" || target === "ios-simulator" || command.endsWith("-ios") ? "ios" : "all");
if (isIos || isAndroid) await prepareLinuxShell(isAndroid ? "android" : "ios", { ...process.env, ...buildVariables });
const nativeEnvironment = nativePluginEnvironment(buildVariables, {
  android: command.endsWith("-android") || target === "android",
  ios: isIos,
  iosSimulator,
  iosDevelopment:
    command !== "package" &&
    (command.endsWith("-ios") || target === "ios" || target === "ios-simulator"),
});
if (androidRelease && signingPassword !== undefined) {
  nativeEnvironment.NSH_KEYSTORE_PASSWORD = signingPassword;
}
if (isAndroid && devToolchain) prepareAndroidRuntime(revision, command !== "package", nativeEnvironment);
if (command === "dev" || (command === "run" && !standaloneIos)) {
  const runtime = resolve(app, "generated/looi-runtime.dev.js");
  const uiShared = resolve(app, "generated/looi-ui-shared.dev.js");
  const workerBundle = resolve(app, "generated/looi-runtime-worker.dev.js");
  nativeEnvironment.NSH_DEV_RESOLVE_ALIAS = JSON.stringify({
    "./generated/looi-runtime.js": runtime,
    "../generated/looi-runtime.js": runtime,
    "../../generated/looi-runtime.js": runtime,
    "./generated/looi-ui-shared.js": uiShared,
    "../generated/looi-ui-shared.js": uiShared,
    "../../generated/looi-ui-shared.js": uiShared,
  });
  if (command === "dev") {
    nativeEnvironment.LOOI_RUNTIME_WORKER_PATH = workerBundle;
  }
  nativeEnvironment.LOOI_RUNTIME_WORKER_BUNDLE = workerBundle;
} else {
  nativeEnvironment.LOOI_RUNTIME_WORKER_BUNDLE = resolve(app, "generated/looi-runtime-worker.js");
}
if (isAndroid && option("--device")) {
  if (command === "package" && !args.includes("--run")) {
    const index = args.indexOf("--device");
    if (index >= 0) args.splice(index, 2);
    else args.splice(args.findIndex((arg) => arg.startsWith("--device=")), 1);
  } else {
    const requested = option("--device")!;
    const sdk =
      nativeEnvironment.ANDROID_HOME ??
      nativeEnvironment.ANDROID_SDK_ROOT ??
      process.env.ANDROID_HOME ??
      process.env.ANDROID_SDK_ROOT;
    const sdkAdb = sdk ? resolve(sdk, "platform-tools/adb") : undefined;
    const adbCommand = sdkAdb && existsSync(sdkAdb) ? sdkAdb : "adb";
    const probe = spawnSync(adbCommand, ["devices"], { encoding: "utf8" });
    if (probe.error) throw probe.error;
    const inventory = probe.stdout ?? "";
    const connected = inventory
      .split("\n")
      .map((line) => line.trim().split(/\s+/))
      .some((fields) => fields[0] === requested && fields[1] === "device");
    if (!connected) throw new Error(`Android device is not connected: ${requested}`);
  }
}
// NSH v0.10+ natively runs and tests on paired physical iOS devices with --sign and --profile.
if (
  isIos &&
  !iosSimulator &&
  command !== "package" &&
  option("--device") &&
  !args.includes("--help")
) {
  const identity =
    option("--sign") ?? config.IOS_SIGN_IDENTITY ?? process.env.IOS_SIGN_IDENTITY;
  const profile =
    option("--profile") ??
    config.IOS_PROVISIONING_PROFILE ??
    process.env.IOS_PROVISIONING_PROFILE;
  if (!identity || !profile) {
    throw new Error(
      "Set IOS_SIGN_IDENTITY and IOS_PROVISIONING_PROFILE in .env (or pass --sign and --profile) for physical iOS device runs",
    );
  }
  if (!option("--sign")) args.push("--sign", identity);
  if (!option("--profile")) args.push("--profile", resolve(profile));
}
const uiTarget = command.endsWith("-android") ? "android" : "ios";
const standardUiSteps =
  [
    'await app.waitFor("connection-settings", {timeout:15000})',
    'await app.press("compose")',
    'await app.waitFor("发送")',
    'await app.press("compose")',
    'await app.press("connection-settings")',
    'await app.waitFor("文本模型")',
    'const hadSubscription = app.texts().includes("已连接订阅账号") && !app.texts().some((t) => t.includes("OAuth refresh failed"))',
    'if (hadSubscription) await app.waitFor("gpt-6.1-sol")',
    'if (app.texts().includes("使用 ChatGPT 订阅登录")) { await app.press("oauth-start-btn"); await app.waitFor("系统浏览器登录授权"); }',
    'await app.press("back-to-face")',
    'await app.waitFor("connection-settings")',
    'await app.press("connection-settings")',
    'await app.waitFor("文本模型")',
    'await app.press("nav-settings")',
    'await app.waitFor("通用设置")',
    'await app.press("appearance-light")',
    'await app.waitUntil(() => Boolean(app.accessibility("appearance-light")?.selected))',
    'await app.press("nav-models")',
    'await app.waitFor("文本模型")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-light.png`))})`,
    'await app.press("nav-body")',
    'await app.waitFor("方向轮盘")',
    'await app.press("body-mode-sim")',
    'await app.waitFor("已吸合就绪")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-body-light.png`))})`,
    'await app.press("back-to-face")',
    'await app.waitFor("connection-settings")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-face-light.png`))})`,
    'await app.press("connection-settings")',
    'await app.waitFor("文本模型")',
    'await app.press("models-subtab-providers")',
    'await app.waitFor("brand-custom")',
    'await app.press("back-to-face")',
    'await app.waitFor("connection-settings")',
    'await app.press("connection-settings")',
    'await app.waitFor("文本模型")',
    'await app.press("nav-settings")',
    'await app.waitFor("通用设置")',
    'await app.press("appearance-dark")',
    'await app.waitUntil(() => Boolean(app.accessibility("appearance-dark")?.selected))',
    'await app.press("nav-models")',
    'await app.waitFor("文本模型")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings.png`))})`,
    'await app.press("models-subtab-providers")',
    'await app.waitFor("brand-custom")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-zai.png`))})`,
    'await app.press("model-tab-voice")',
    'await app.waitFor("语音服务")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-voice.png`))})`,
    'await app.press("nav-body")',
    'await app.waitFor("方向轮盘")',
    'await app.press("body-mode-sim")',
    'await app.waitFor("已吸合就绪")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-body.png`))})`,
    'await app.press("nav-home")',
    'await app.waitFor("我的设备")',
    'await app.press("home-tab-services")',
    'await app.waitFor("米家服务区域")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-home.png`))})`,
    'await app.press("nav-tasks")',
    'await app.waitFor("新建任务")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-settings-tasks.png`))})`,
    'await app.press("back-to-face")',
    'await app.waitFor("connection-settings")',
    `await app.screenshot(${JSON.stringify(resolve(repo, `docs/artifacts/nsh-node-compat/${uiTarget}-face.png`))})`,
  ].join("\n") + "\n";
const bilingualUiSteps = [
    "await app.waitFor(\"connection-settings\", {timeout:20000})",
    "await app.press(\"connection-settings\")",
    "await app.waitFor(\"nav-settings\", {timeout:10000})",
    "await app.press(\"nav-settings\")",
    "await app.waitFor(\"language-select\", {timeout:10000})",
    "await app.press(\"language-select\")",
    "await app.press(\"English\")",
    "await app.waitFor(\"General settings\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-settings-en.png"))})`,
    "await app.press(\"nav-models\")",
    "await app.waitFor(\"Models\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-models-en.png"))})`,
    "await app.press(\"models-subtab-providers\")",
    "await app.press(\"brand-custom\")",
    "await app.waitFor(\"custom-base-url\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-custom-en.png"))})`,
    "await app.press(\"model-tab-voice\")",
    "await app.waitFor(\"Voice service\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-voice-en.png"))})`,
    "await app.press(\"nav-home\")",
    "await app.waitFor(\"My Devices\")",
    "await app.press(\"home-tab-services\")",
    "await app.waitFor(\"Xiaomi Home region\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-home-en.png"))})`,
    "await app.press(\"nav-tasks\")",
    "await app.waitFor(\"New chat\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-tasks-en.png"))})`,
    "await app.press(\"nav-settings\")",
    "await app.press(\"language-select\")",
    "await app.press(\"简体中文\")",
    "await app.waitFor(\"通用设置\")",
    "await app.press(\"language-select\")",
    "await app.press(\"English\")",
    "await app.waitFor(\"General settings\")",
    "await app.press(\"back-to-face\")",
    "await app.waitFor(\"Chat\")",
    `await app.screenshot(${JSON.stringify(resolve(repo, "docs/artifacts/multilingual/ios-face-en.png"))})`,
].join("\n") + "\n";
const uiSteps = command === "ui-bilingual-ios" ? bilingualUiSteps : command.startsWith("ui-miot-") ? [
  'await app.waitFor("陪伴待机", {timeout:15000})',
  'await app.press("connection-settings")',
  'await app.waitFor("文本模型")',
  'await app.press("nav-home")',
  'await app.waitFor("我的设备")',
  'await app.press("home-tab-services")',
  'await app.waitFor("米家服务区域")',
  'await app.press("home-miot-region")',
  'await app.press("新加坡")',
  'await app.press("home-miot-login")',
  'await app.waitFor("米家登录已取消", {timeout:120000})',
  'await app.press("back-to-face")',
  'await app.waitFor("陪伴待机")',
].join("\n") + "\n" : standardUiSteps;
const uiTest = resolve(app, ".nsh/NativeUi.test.tsx");
const uiTestName = command.startsWith("ui-miot-") ? "native MIoT region, login and cancellation" : "native pure face, inline ask bar, tasks and home panels";
const uiNetwork = {
  "POST https://auth.openai.com/api/accounts/oauth/token": {
    body: {
      access_token: "test_access_token",
      refresh_token: "test_refresh_token",
      expires_in: 3600,
      scope: "openid profile email offline_access api.connectors.read api.connectors.invoke",
    },
  },
  "GET https://chatgpt.com/backend-api/codex/models": {
    body: { models: [
      { slug: "gpt-5.4", display_name: "GPT 5.4", visibility: "list" },
      { slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol", visibility: "list" },
    ] },
  },
  "GET https://api.openai.com/v1/models": {
    body: { models: [
      { slug: "gpt-5.4", display_name: "GPT 5.4", visibility: "list" },
      { slug: "gpt-6.1-sol", display_name: "GPT 6.1 Sol", visibility: "list" },
    ] },
  },
};
if (command.startsWith("ui-"))
  writeFileSync(
    uiTest,
    `import {open,test} from "nsh/test";test(${JSON.stringify(uiTestName)},async()=>{const app=await open("../App.tsx", {network:${JSON.stringify(uiNetwork)}});\n${uiSteps}\n},180000);\n`,
  );
const nativeProbe = command.startsWith("probe-") || command.startsWith("linux-");
const probeFile = resolve(app, command.startsWith("linux-") ? ".nsh/LinuxProbe.test.tsx" : ".nsh/CompatProbe.test.tsx");
if (nativeProbe) {
  const linux = command.startsWith("linux-");
  const entry = linux ? "LinuxProbe.tsx" : "CompatProbe.tsx";
  const success = linux ? "Linux Shell verified" : "Native bridge verified";
  const timeout = linux ? 600000 : 60000;
  const artifacts = resolve(repo,"docs/artifacts/nsh-linux-shell");
  if (linux) mkdirSync(artifacts,{recursive:true});
  const screenshot = linux ? `await app.screenshot(${JSON.stringify(resolve(artifacts,`${uiTarget}-output.png`))});` : "";
  writeFileSync(probeFile, `import {open,test} from "nsh/test";test(${JSON.stringify(success)},async()=>{const app=await open(${JSON.stringify("../" + entry)});await app.waitFor(${JSON.stringify(success)},{timeout:${timeout}});${screenshot}},${timeout+30000});`);
}
const scripted =
  command.startsWith("login-") ||
  command.startsWith("wake-") ||
  command.startsWith("probe-") ||
  command.startsWith("linux-") ||
  command.startsWith("ui-") ||
  command.startsWith("live-");
if (command === "wake-ios") {
  const bundleId = JSON.parse(readFileSync(resolve(app, "nsh.json"), "utf8")).id;
  const grant = spawnSync("xcrun", ["simctl", "privacy", "booted", "grant", "microphone", bundleId], { stdio: "inherit" });
  if (grant.status !== 0) throw new Error("Cannot grant simulator microphone to wake probe");
}
const optionFlags = new Set([
  "--target",
  "--port",
  "--device",
  "--sign",
  "--profile",
  "--limits",
  "--name",
  "--window-size",
  "--display",
  "--out",
  "-o",
]);
const hasCustomEntry = args.some(
  (arg, idx) =>
    !arg.startsWith("-") && (idx === 0 || !optionFlags.has(args[idx - 1] ?? "")),
);
const result = standaloneIos
  ? runIosDevice({
      binary, app, env: nativeEnvironment, device: option("--device"),
      identity: option("--sign"), profile: option("--profile"),
      releaseLto: (process.env.IOS_RELEASE_LTO ?? config.IOS_RELEASE_LTO) === "1",
    })
  : scripted
  ? spawnSync(
      binary,
      [
        "test",
        resolve(
          app,
          command.startsWith("login-")
            ? "LoginProbe.tsx"
            : command.startsWith("wake-")
            ? "WakeProbe.tsx"
            : command.startsWith("live-")
            ? ".nsh/LiveProbe.test.tsx"
            : command.startsWith("ui-")
              ? uiTest
              : probeFile,
        ),
        "--target",
        uiTarget,
        ...args,
      ],
      {
        cwd: app,
        env: nativeEnvironment,
        stdio: ["pipe", "inherit", "inherit"],
        input: command.startsWith("login-")
          ? 'await app.waitFor("Native login window verified", {timeout:20000})\n'
          : command.startsWith("wake-")
          ? 'await app.waitFor("Native wake pipeline verified", {timeout:40000})\n'
          : command.startsWith("linux-")
          ? 'await app.waitFor("Linux Shell verified", {timeout:600000})\n'
          : command.startsWith("live-")
          ? 'await app.waitFor("Native live verified", {timeout:90000})\n'
          : command.startsWith("ui-")
            ? uiSteps
            : 'await app.waitFor("Native bridge verified", {timeout:60000})\n',
      },
    )
  : command === "dev"
    ? await new Promise<{ status: number | null; error?: Error }>(resolveExit => {
      const child = spawn(binary, hasCustomEntry ? [command, ...args] : [command, app, ...args], {
        cwd: app, env: nativeEnvironment, stdio: "inherit",
      });
      const interrupt = () => { child.kill("SIGINT"); };
      const terminate = () => { child.kill("SIGTERM"); };
      process.on("SIGINT", interrupt);
      process.on("SIGTERM", terminate);
      child.once("error", error => resolveExit({ status: null, error }));
      child.once("close", (status, signal) => {
        process.off("SIGINT", interrupt);
        process.off("SIGTERM", terminate);
        resolveExit({ status: status ?? (signal === "SIGINT" ? 130 : 1) });
      });
    })
    : spawnSync(binary, hasCustomEntry ? [command, ...args] : [command, app, ...args], {
      cwd: app,
      env: nativeEnvironment,
      stdio: "inherit",
    });
await runtimeBuild?.dispose();
if (result.error) throw result.error;
if (
  result.status === 0 && command === "package" && target === "ios" &&
  !args.some((arg) => arg === "--sign" || arg.startsWith("--sign="))
) {
  const out = option("--out") ?? option("-o") ?? ".nsh/out";
  const name = option("--name") ??
    JSON.parse(readFileSync(resolve(app, "nsh.json"), "utf8")).name;
  patchIosApp(resolve(app, out, `${name}.app`));
}
if (
  result.status === 0 &&
  androidRelease &&
  (option("--format") ?? "apk") === "apk"
) {
  const out = option("--out") ?? option("-o") ?? ".nsh/out";
  const name =
    option("--name") ??
    JSON.parse(readFileSync(resolve(app, "nsh.json"), "utf8")).name;
  verifyAndroidReleaseApk(resolve(app, out, `${name}.apk`), nativeEnvironment);
}
process.exitCode = result.status ?? 1;
