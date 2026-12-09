import { build, transform } from "esbuild";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  copyFileSync,
  existsSync,
  renameSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { extname, join, resolve } from "node:path";
import { zh, en } from "../i18n/catalog.js";
import { pluginsZh, pluginsEn } from "../i18n/plugins-catalog.js";
import { extraZh, extraEn } from "../i18n/extra-catalog.js";
import { runtimeZh, runtimeEn } from "../i18n/runtime-catalog.js";
import { tieredModelsZh, tieredModelsEn } from "../i18n/tiered-models-catalog.js";
import { updatesZh, updatesEn } from "../i18n/updates-catalog.js";
import { pathToFileURL } from "node:url";
import {
  PLUGIN_ID_RE,
  validateNshPkgManifest,
} from "../runtime/plugins/package-loader.js";
import { PLUGIN_CATALOG_TAG } from "../runtime/plugins/catalog-releases.js";
import { createPortableSourcePlugin } from "./build-runtime.js";
import { resolveNsh } from "./resolve-nsh.js";

const [id, outputDirectory, key, certificate, rootPublicKey] =
  process.argv.slice(2);

if (
  !id ||
  !PLUGIN_ID_RE.test(id) ||
  !outputDirectory ||
  !key ||
  !certificate ||
  !rootPublicKey
) {
  throw new Error(
    "Usage: pnpm package:plugin <plugin-id> <output> <release.secret> <release.cert> <root.pub>",
  );
}
const app = resolve(import.meta.dirname, "..");
const { default: sourceManifest } = await import(
  pathToFileURL(join(app, "plugins", id, "manifest.ts")).href
);
const logoTypes: Array<{ ext: string; mime: string }> = [
  { ext: ".png", mime: "image/png" },
  { ext: ".webp", mime: "image/webp" },
  { ext: ".jpg", mime: "image/jpeg" },
  { ext: ".jpeg", mime: "image/jpeg" },
  { ext: ".svg", mime: "image/svg+xml" },
];
let embeddedIconDataUrl = sourceManifest.iconDataUrl;
if (!embeddedIconDataUrl) {
  for (const { ext, mime } of logoTypes) {
    const logoFile = join(app, "plugins", id, "ui", `logo${ext}`);
    if (existsSync(logoFile)) {
      embeddedIconDataUrl = `data:${mime};base64,${readFileSync(logoFile).toString("base64")}`;
      break;
    }
  }
}
const manifest = validateNshPkgManifest(
  embeddedIconDataUrl ? { ...sourceManifest, iconDataUrl: embeddedIconDataUrl } : sourceManifest,
  Infinity,
);
if (
  manifest.id !== id ||
  manifest.builtinCore ||
  !/^\d+\.\d+\.\d+$/.test(manifest.version)
) {
  throw new Error(`Expected a stable optional plugin manifest for ${id}`);
}
process.env.CARGO_BUILD_RUSTC_WRAPPER ??= "kache";
const out = resolve(outputDirectory);
mkdirSync(out, { recursive: true });
mkdirSync(join(app, ".nsh"), { recursive: true });
const work = mkdtempSync(join(app, ".nsh/package-"));
const nsh = resolveNsh();
const pkg = join(work, "package");
const define: Record<string, string> = {};
try {
  if (id === "codex") {
    const isDevelopment = process.argv.includes("--development");
    const helperName = isDevelopment
      ? "looi-cloud"
      : `codex-${manifest.version}-looi-cloud`;
    const helper = join(out, helperName);
    execFileSync(
      "go",
      ["build", "-trimpath", "-ldflags=-s -w -R 65536", "-o", helper, "."],
      {
        cwd: join(app, "native/codex-cloud"),
        stdio: "inherit",
        env: {
          ...process.env,
          GOOS: "linux",
          GOARCH: "arm64",
          CGO_ENABLED: "0",
        },
      },
    );
    const digest = createHash("sha256")
      .update(readFileSync(helper))
      .digest("hex");
    define["process.env.LOOI_CODEX_HELPER_URL"] = JSON.stringify(
      isDevelopment
        ? `file:/workspace/.looi-plugin-tools/${digest}`
        : `https://github.com/GrinZero/super-looi/releases/download/${PLUGIN_CATALOG_TAG}/${helperName}`,
    );
    define["process.env.LOOI_CODEX_HELPER_SHA256"] = JSON.stringify(digest);
  }
  if (id === "mail") {
    define["process.env.LOOI_GMAIL_OAUTH_CLIENT_ID"] = JSON.stringify(
      process.env.LOOI_GMAIL_OAUTH_CLIENT_ID ?? "",
    );
    define["process.env.LOOI_GMAIL_OAUTH_CLIENT_SECRET"] = JSON.stringify(
      process.env.LOOI_GMAIL_OAUTH_CLIENT_SECRET ?? "",
    );
  }
  if (id === "github") {
    define["process.env.LOOI_GITHUB_OAUTH_CLIENT_ID"] = JSON.stringify(
      process.env.LOOI_GITHUB_OAUTH_CLIENT_ID ?? "",
    );
  }
  const runtime = await build({
    stdin: {
      contents: `export { default as create } from "./plugins/${id}/runtime/index.ts"`,
      resolveDir: app,
    },
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "es2022",
    external: ["@opentelemetry/api"],
    write: false,
    minify: true,
    plugins: [createPortableSourcePlugin(app)],
    define,
  });
  // Compile only the plugin's TSX with NSH. Shared controls read the running App's locale.
  cpSync(join(app, "plugins", id!), join(work, "plugins", id!), {
    recursive: true,
  });
  cpSync(join(app, "ui"), join(work, "ui"), { recursive: true });
  cpSync(join(app, "theme.json"), join(work, "theme.json"));
  writeFileSync(
    join(work, "nsh.json"),
    JSON.stringify({
      name: id,
      id: "com.superlooi.plugin." + id,
      theme: "theme.json",
    }),
  );
  writeFileSync(
    join(work, "i18n.ts"),
    "export const {t,translateMessage,formatNumber,formatDate} = pluginTranslations;",
  );
  writeFileSync(
    join(work, "View.ts"),
    `export { default } from "./plugins/${id}/ui";`,
  );
  const compiled = join(work, "compiled");
  execFileSync(nsh, ["build", join(work, "View.ts"), "-o", compiled], {
    stdio: "inherit",
  });
  const imageTypes: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
  };
  const uiSource = readFileSync(join(compiled, "bundle.js"), "utf8").replace(
    /"asset:\/([^"]+)"/g,
    (_, name: string) => {
      const mime = imageTypes[extname(name).toLowerCase()];
      if (!mime) throw new Error(`Unsupported signed UI asset: ${name}`);
      return JSON.stringify(
        `data:${mime};base64,${readFileSync(join(compiled, "assets", name)).toString("base64")}`,
      );
    },
  );
  const ui = await transform(uiSource, {
    format: "cjs",
    target: "es2022",
    minify: true,
  });
  const messages = (catalog: Record<string, string>) =>
    Object.fromEntries(
      Object.entries(catalog).filter(([key]) =>
        uiSource.includes(JSON.stringify(key)),
      ),
    );
  const locales = {
    "zh-CN": messages({ ...zh, ...pluginsZh, ...extraZh, ...runtimeZh, ...tieredModelsZh, ...updatesZh }),
    "en-US": messages({ ...en, ...pluginsEn, ...extraEn, ...runtimeEn, ...tieredModelsEn, ...updatesEn }),
  };
  mkdirSync(pkg);
  const runtimeModule = `
export function createRuntime(modules, options) {
  const require = name => modules[name];
  const module = {exports:{}}, exports = module.exports;
  ${runtime.outputFiles[0]!.text}
  return module.exports.create(options);
}
`;
  const uiModule = `
import * as nsh from "nsh";
import * as base from "nsh/base";
import * as dom from "nsh:rt";
export function createUi(hostTranslations) {
  const pluginTranslations = {...hostTranslations, t: hostTranslations.pluginTranslator(${JSON.stringify(id)}, ${JSON.stringify(locales)})};
  const modules = {"nsh":nsh, "nsh/base":base, "nsh:rt":{...dom,setup(){},i18n(){}}};
  const require = name => modules[name];
  const module = {exports:{}}, exports = module.exports;
  ${ui.code}
  return module.exports.default;
}
`;
  writeFileSync(join(pkg, "runtime.mjs"), runtimeModule);
  writeFileSync(join(pkg, "ui.mjs"), uiModule);
  writeFileSync(
    join(pkg, "Entry.ts"),
    'export { default as runtimeUrl } from "./runtime.mjs?url";\nexport { default as uiUrl } from "./ui.mjs?url";\n',
  );
  writeFileSync(
    join(pkg, "nsh.json"),
    JSON.stringify({
      id: "com.superlooi.plugin." + id,
      name: id,
      version: manifest.version,
      build: Number(process.env.GITHUB_RUN_NUMBER || 1),
    }),
  );
  const archive = join(out, id + ".nshpkg");
  // Development rebuilds can reuse the signature when the modules, identity and metadata match.
  const cache = join(app, ".nsh/development-plugins/signed");
  const cacheKey = createHash("sha256")
    .update(runtimeModule)
    .update(uiModule)
    .update(readFileSync(join(pkg, "nsh.json")))
    .update(readFileSync(resolve(certificate)))
    .update(readFileSync(resolve(rootPublicKey)))
    .digest("hex");
  const cached = join(cache, cacheKey + ".nshpkg");
  if (process.argv.includes("--development") && existsSync(cached)) {
    copyFileSync(cached, archive);
  } else {
    execFileSync(
      nsh,
      [
        "publish",
        join(pkg, "Entry.ts"),
        "--key",
        resolve(key),
        "--cert",
        resolve(certificate),
        "--source-map",
        "none",
        "-o",
        archive,
      ],
      { stdio: "inherit" },
    );
    if (process.argv.includes("--development")) {
      mkdirSync(cache, { recursive: true });
      const temp = join(work, "signed.nshpkg");
      copyFileSync(archive, temp);
      renameSync(temp, cached);
    }
  }
  execFileSync(nsh, ["verify", archive, "--root", resolve(rootPublicKey)], {
    stdio: "inherit",
  });
  writeFileSync(
    join(out, "manifest.json"),
    JSON.stringify(manifest, null, 2) + "\n",
  );
} finally {
  rmSync(work, { recursive: true, force: true });
}
