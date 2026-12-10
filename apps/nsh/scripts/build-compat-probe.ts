import { build } from "esbuild";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { nshNodeCompatPlugin } from "../../../packages/quickjs-node-compat/src/bundler.js";
import { nshCodemodePlugin } from "../../../packages/quickjs-node-compat/src/codemode-bundler.js";
import { nshPiCodingToolsPlugin } from "../../../packages/quickjs-node-compat/src/pi-coding-bundler.js";
import { nshPiSdkPlugin } from "../../../packages/quickjs-node-compat/src/pi-sdk-bundler.js";
import {
  createLooiRuntimeSourcePlugin,
  createPortableSourcePlugin,
} from "./build-runtime.js";
import { writeGenerated } from "./write-generated.mjs";

const root = resolve(import.meta.dirname, "..");
const looiRuntimeSourcePlugin = () =>
  createLooiRuntimeSourcePlugin(resolve(root, "../../packages/looi-runtime"));
const portableSourcePlugin = () => createPortableSourcePlugin(root);
await mkdir(resolve(root, "generated"), { recursive: true });
const compat = await build({
  write: false,
  stdin: {
    resolveDir: root,
    contents: `
    export {installNshNativeCompat} from "../../packages/quickjs-node-compat/src/native-host.ts";
    export async function verifyNativePackage() {
      await import("../../packages/quickjs-node-compat/test/verify-node-shims.ts");
      await import("../../packages/quickjs-node-compat/test/verify-budgets.ts");
      await import("../../packages/quickjs-node-compat/test/verify-pi-agent-core.ts");
      await import("../../packages/quickjs-node-compat/test/verify-pi-ai.ts");
      await import("../../packages/quickjs-node-compat/test/verify-pi-durable.ts");
      await import("../../packages/quickjs-node-compat/test/verify-codemode.ts");
      await import("../../packages/quickjs-node-compat/test/verify-pi-coding-agent.ts");
      await import("../../packages/quickjs-node-compat/test/verify-pi-sdk.ts");
      await import("../../packages/quickjs-node-compat/test/verify-looi-runtime.ts");
      await import("../../packages/quickjs-node-compat/test/verify-mobile-runtime.ts");
      await import("../../packages/quickjs-node-compat/test/verify-home-runtime.ts");
      await import("../../packages/quickjs-node-compat/test/verify-voice-runtime.ts");
    }
  `,
  },
  tsconfig: resolve(root, "../../packages/quickjs-node-compat/tsconfig.json"),
  bundle: true,
  platform: "browser",
  format: "esm",
  target: "es2022",
  minify: true,
  keepNames: true,
  define: { "import.meta.url": JSON.stringify("file:///app/pi-runtime.mjs") },
  plugins: [
    looiRuntimeSourcePlugin(),
    portableSourcePlugin(),
    nshPiSdkPlugin(),
    nshCodemodePlugin(),
    nshPiCodingToolsPlugin(),
    nshNodeCompatPlugin(),
  ],
  outfile: resolve(root, "generated/compat-probe.js"),
});
for (const output of compat.outputFiles) await writeGenerated(output.path, output.contents);
await writeGenerated(
  resolve(root, "generated/compat-probe.d.ts"),
  `
export function installNshNativeCompat(host: {request(request:string):string; begin(kind:string,request:string):string; wait(ticket:string):Promise<string>; close():void}): () => void;
export function verifyNativePackage(): Promise<void>;
`,
);

const linux = await build({
  write: false,
  stdin:{resolveDir:root,contents:`export {installNshNativeCompat} from "../../packages/quickjs-node-compat/src/native-host.ts"; export {utf8Tail} from "@super-looi/runtime/agent/shell-output"; export {verifyLinuxShell} from "../../packages/quickjs-node-compat/test/native-linux-shell.ts";`},
  tsconfig:resolve(root,"../../packages/quickjs-node-compat/tsconfig.json"),bundle:true,platform:"browser",format:"esm",target:"es2022",minify:true,keepNames:true,
  plugins:[looiRuntimeSourcePlugin(),portableSourcePlugin(),nshPiSdkPlugin(),nshCodemodePlugin(),nshPiCodingToolsPlugin(),nshNodeCompatPlugin()],outfile:resolve(root,"generated/linux-probe.js"),
});
for (const output of linux.outputFiles) await writeGenerated(output.path, output.contents);
await writeGenerated(resolve(root,"generated/linux-probe.d.ts"),`import type {NativeShellOutput} from "./looi-runtime.js"; export function installNshNativeCompat(host:{request(request:string):string;begin(kind:string,request:string):string;wait(ticket:string):Promise<string>;close():void}):()=>void; export function utf8Tail(text:string,limit:number):string; export function verifyLinuxShell(output:(event:NativeShellOutput)=>void,installPackages?:boolean):Promise<void>;`);
