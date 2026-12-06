import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  createReadStream,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  watch,
} from "node:fs";
import { join, resolve } from "node:path";
import { developmentKeys } from "./development-plugins.js";
import { resolveNsh } from "./resolve-nsh.js";
import { writeGenerated } from "./write-generated.mjs";

const app = resolve(import.meta.dirname, "..");
const root = join(app, ".nsh/development-plugins");
const keys = developmentKeys(resolveNsh());
const entries = new Map<
  string,
  { manifest: { id: string }; digest: string; tools: string[] }
>();
const errors = new Map<string, string>();
const dirty = new Set<string>();
const files = join(root, "files");
mkdirSync(files, { recursive: true });
function ids() {
  return readdirSync(join(app, "plugins")).filter(
    (id) =>
      id !== "vision-person-tracker" &&
      existsSync(join(app, "plugins", id, "manifest.ts")),
  );
}
async function rebuild(id: string) {
  if (!ids().includes(id)) {
    entries.delete(id);
    errors.delete(id);
    return;
  }
  const out = mkdtempSync(join(root, "build-"));
  try {
    await new Promise<void>((done, reject) => {
      let diagnostic = "";
      const child = spawn(
        process.execPath,
        [
          "--import",
          "tsx",
          "scripts/package-plugin.ts",
          id,
          out,
          join(keys, "release.secret"),
          join(keys, "release.cert"),
          join(keys, "root.pub"),
          "--development",
        ],
        { cwd: app, stdio: ["ignore", "inherit", "pipe"] },
      );
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (message) => {
        process.stderr.write(message);
        diagnostic = (diagnostic + message).slice(-4000);
      });
      child.once("error", reject);
      child.once("exit", (code, signal) =>
        code === 0
          ? done()
          : reject(
              new Error(
                `plugin.build ${id}: ${signal ?? code} ${diagnostic.trim()}`,
              ),
            ),
      );
    });
    const store = (name: string) => {
      const file = join(out, name);
      const digest = createHash("sha256")
        .update(readFileSync(file))
        .digest("hex");
      renameSync(file, join(files, digest));
      return digest;
    };
    const manifest = JSON.parse(
      readFileSync(join(out, "manifest.json"), "utf8"),
    );
    const tools = readdirSync(out)
      .filter((name) => name !== "manifest.json" && !name.endsWith(".nshpkg"))
      .map(store);
    const digest = store(id + ".nshpkg");
    entries.set(id, { manifest, digest, tools });
    errors.delete(id);
    console.log(`[plugin.dev] ${id} ${digest.slice(0, 12)}`);
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}
let building = false;
async function drain() {
  if (building) return;
  building = true;
  try {
    for (const id of dirty) {
      dirty.delete(id);
      try {
        await rebuild(id);
      } catch (error) {
        errors.set(id, String(error));
        console.error(error);
      }
    }
  } finally {
    building = false;
  }
}
let timer: ReturnType<typeof setTimeout>;
function changed(ids: string[]) {
  for (const id of ids) dirty.add(id);
  clearTimeout(timer);
  timer = setTimeout(() => void drain(), 120);
}
function catalog() {
  return JSON.stringify({
    entries: [...entries.values()],
    errors: [...errors.values()],
  });
}

for (const source of [
  "plugins",
  "native/codex-cloud",
  "ui",
  "i18n",
  "theme.json",
  "runtime",
  ...readdirSync(resolve(app, "../../packages"))
    .map((name) => "../../packages/" + name + "/src")
    .filter((path) => existsSync(join(app, path))),
]) {
  watch(
    join(app, source),
    { recursive: source !== "theme.json" },
    (_, path) => {
      if (
        path
          ?.split("/")
          .some((part) =>
            ["node_modules", "target", "dist", ".git"].includes(part),
          )
      )
        return;
      const id = path?.split("/")[0];
      changed(
        source === "plugins" && id && id !== "vision-person-tracker"
          ? [id]
          : source === "native/codex-cloud"
            ? ["codex"]
            : ids(),
      );
    },
  );
}

// Freeze the initial signed packages into the host. Hot updates continue to
// publish through the server without triggering another native build.
for (const id of ids()) dirty.add(id);
await drain();
const bundledDigests = new Set(
  [...entries.values()].flatMap(({ digest, tools }) => [digest, ...tools]),
);
const bundledCatalog = catalog();
const snapshot = createHash("sha256").update(bundledCatalog).digest("hex");
const catalogPath = join(root, `catalog-${snapshot}.json`);
const bundledSource = join(root, `bundled-${snapshot}.rs`);
await writeGenerated(catalogPath, bundledCatalog);
await writeGenerated(bundledSource, `
fn bundled_development_catalog() -> Option<&'static str> {
    Some(include_str!(${JSON.stringify(catalogPath)}))
}

fn bundled_development_file(name: &str) -> Option<&'static [u8]> {
    match name {
${[...bundledDigests].map(digest => `        "${digest}" => Some(include_bytes!(${JSON.stringify(join(files, digest))})),`).join("\n")}
        _ => None,
    }
}
`);

const server = createServer((req, res) => {
  if (req.url === "/catalog") {
    res.setHeader("Content-Type", "application/json");
    res.end(catalog());
  } else if (/^\/[a-f0-9]{64}$/.test(req.url ?? "")) {
    const file = join(files, req.url!.slice(1));
    if (!existsSync(file)) {
      res.writeHead(404).end();
      return;
    }
    createReadStream(file)
      .on("error", (error) => res.destroy(error))
      .pipe(res);
  } else res.writeHead(404).end();
});
const port = Number(process.env.LOOI_PLUGIN_DEV_PORT ?? 38371);
server.listen(port, "0.0.0.0", () => {
  console.log(`[plugin.dev] listening on ${port}`);
  process.send?.(bundledSource);
});
process.on("disconnect", () => process.exit());
