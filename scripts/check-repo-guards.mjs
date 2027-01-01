#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const EXCLUDED_DOC_PREFIXES = [
  ".agents/skills/nsh/references/",
  ".agents/skills/nsh-design-guides/references/",
  "data/ha-xiaomi-home/",
];

function gitFiles(args = []) {
  const out = execFileSync("git", ["ls-files", "-z", ...args], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return out.split("\0").filter(Boolean);
}

function listFilesRecursive(dirRel, predicate) {
  const results = [];
  const rootAbs = path.join(ROOT, dirRel);
  if (!fs.existsSync(rootAbs)) return results;
  const stack = [rootAbs];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "node_modules" || entry.name === "target" || entry.name === ".git") {
        continue;
      }
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(abs);
      else if (predicate(abs)) results.push(path.relative(ROOT, abs));
    }
  }
  return results.sort();
}

function githubSlug(heading) {
  return heading
    .trim()
    .toLowerCase()
    .replace(/`([^`]*)`/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/<[^>]+>/g, "")
    .replace(/\s+/g, "-")
    .replace(/[^\p{L}\p{N}_-]+/gu, "");
}

function collectHeadingSlugs(markdown) {
  const slugs = new Set();
  const counts = new Map();
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = line.match(/^#{1,6}\s+(.+?)\s*#*\s*$/);
    if (!match) continue;
    const base = githubSlug(match[1]);
    if (!base) continue;
    const seen = counts.get(base) ?? 0;
    counts.set(base, seen + 1);
    slugs.add(seen === 0 ? base : `${base}-${seen}`);
  }
  return slugs;
}

function stripFencedCode(markdown) {
  const out = [];
  let inFence = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      out.push("");
      continue;
    }
    out.push(inFence ? "" : line.replace(/`[^`\n]+`/g, ""));
  }
  return out.join("\n");
}

function checkDocLinks(errors) {
  const mdFiles = gitFiles(["--", "*.md", "*.mdx"]).filter(
    (rel) => !EXCLUDED_DOC_PREFIXES.some((prefix) => rel.startsWith(prefix)),
  );
  const linkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  const slugCache = new Map();

  const getSlugs = (abs) => {
    if (!slugCache.has(abs)) {
      slugCache.set(abs, collectHeadingSlugs(fs.readFileSync(abs, "utf8")));
    }
    return slugCache.get(abs);
  };

  for (const rel of mdFiles) {
    const abs = path.join(ROOT, rel);
    if (!fs.existsSync(abs)) continue;
    const body = stripFencedCode(fs.readFileSync(abs, "utf8"));
    for (const match of body.matchAll(linkRe)) {
      const rawTarget = match[1].replace(/^<|>$/g, "");
      if (!rawTarget) continue;
      if (/^(codex:\/\/|file:\/\/\/Users\/)/i.test(rawTarget)) {
        errors.push(`[doc-links] ${rel}: non-portable local URI "${rawTarget}"`);
        continue;
      }
      if (/^(https?:|mailto:|tel:|data:|#)/i.test(rawTarget) || rawTarget.startsWith("#")) {
        if (rawTarget.startsWith("#")) {
          const anchor = decodeURIComponent(rawTarget.slice(1));
          if (!getSlugs(abs).has(anchor)) {
            errors.push(`[doc-links] ${rel}: missing local heading anchor "${rawTarget}"`);
          }
        }
        continue;
      }
      const [filePart, anchorPart] = rawTarget.split("#");
      const targetAbs = path.resolve(path.dirname(abs), filePart);
      if (!fs.existsSync(targetAbs)) {
        errors.push(`[doc-links] ${rel}: broken relative link "${rawTarget}"`);
        continue;
      }
      if (anchorPart && fs.statSync(targetAbs).isFile() && /\.(md|mdx)$/i.test(targetAbs)) {
        const anchor = decodeURIComponent(anchorPart);
        if (!getSlugs(targetAbs).has(anchor)) {
          errors.push(`[doc-links] ${rel}: missing target anchor "${rawTarget}"`);
        }
      }
    }
  }
}

function checkToolchainHygiene(errors) {
  const tracked = new Set(gitFiles());
  for (const forbidden of [
    "package-lock.json",
    "yarn.lock",
    "bun.lock",
    "bun.lockb",
    ".env",
    "docs/arch/sources.js",
  ]) {
    if (tracked.has(forbidden)) {
      errors.push(`[toolchain-hygiene] Forbidden tracked file in repo: ${forbidden}`);
    }
  }
  const pkgLockFiles = [...tracked].filter((f) =>
    /(^|\/)(package-lock\.json|yarn\.lock|bun\.lockb?)$/.test(f),
  );
  for (const lock of pkgLockFiles) {
    errors.push(`[toolchain-hygiene] Non-pnpm lockfile tracked: ${lock}`);
  }
}

function stripTomlComment(line) {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (ch === "#" && !inQuotes) {
      return line.slice(0, i);
    }
  }
  return line;
}

function bracketBalance(text) {
  let depth = 0;
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\" && inQuotes) {
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      continue;
    }
    if (!inQuotes) {
      if (ch === "[") depth += 1;
      else if (ch === "]") depth -= 1;
    }
  }
  return depth;
}

function parseCargoIosInfoPlist(tomlText) {
  const lines = tomlText.split(/\r?\n/);
  const result = {};
  let inSection = false;
  let buffer = "";

  for (const rawLine of lines) {
    const line = stripTomlComment(rawLine).trim();
    if (!line) continue;
    if (!buffer && line.startsWith("[") && line.endsWith("]")) {
      if (line === "[package.metadata.nsh.ios.infoPlist]") {
        inSection = true;
        continue;
      }
      if (inSection) break;
      continue;
    }
    if (!inSection) continue;
    buffer = buffer ? `${buffer} ${line}` : line;
    if (bracketBalance(buffer) > 0) continue;

    const eq = buffer.indexOf("=");
    if (eq < 0) {
      throw new Error(`Invalid Cargo.toml metadata line: ${buffer}`);
    }
    const rawKey = buffer.slice(0, eq).trim();
    const rawVal = buffer.slice(eq + 1).trim();
    buffer = "";
    const key = rawKey.startsWith('"') && rawKey.endsWith('"') ? JSON.parse(rawKey) : rawKey;
    if (rawVal === "true") result[key] = true;
    else if (rawVal === "false") result[key] = false;
    else if (rawVal.startsWith("[")) result[key] = JSON.parse(rawVal.replace(/,\s*\]$/, "]"));
    else result[key] = JSON.parse(rawVal);
  }
  if (buffer) {
    throw new Error("Unterminated array in [package.metadata.nsh.ios.infoPlist]");
  }
  return result;
}

function checkLandscapeOrientation(errors) {
  const nshFile = path.join(ROOT, "apps/nsh/nsh.json");
  const nshConfig = JSON.parse(fs.readFileSync(nshFile, "utf8"));
  if (nshConfig.android?.screenOrientation !== "landscape") {
    errors.push(
      `[landscape-orientation] apps/nsh/nsh.json android.screenOrientation must be "landscape", got ${JSON.stringify(nshConfig.android?.screenOrientation)}`,
    );
  }
  if (nshConfig.android?.extractNativeLibs !== true) {
    errors.push(
      `[landscape-orientation] apps/nsh/nsh.json android.extractNativeLibs must be true, got ${JSON.stringify(nshConfig.android?.extractNativeLibs)}`,
    );
  }
  const infoPlist = nshConfig.ios?.infoPlist ?? {};
  const allowed = new Set([
    "UIInterfaceOrientationLandscapeLeft",
    "UIInterfaceOrientationLandscapeRight",
  ]);
  for (const key of [
    "UISupportedInterfaceOrientations",
    "UISupportedInterfaceOrientations~ipad",
  ]) {
    const list = infoPlist[key];
    if (!Array.isArray(list) || list.length === 0 || list.some((item) => !allowed.has(item))) {
      errors.push(
        `[landscape-orientation] apps/nsh/nsh.json ios.infoPlist.${key} must allow only landscape orientations, got ${JSON.stringify(list)}`,
      );
    }
  }
  if (infoPlist.UIRequiresFullScreen !== true) {
    errors.push(
      `[landscape-orientation] apps/nsh/nsh.json ios.infoPlist.UIRequiresFullScreen must be true, got ${JSON.stringify(infoPlist.UIRequiresFullScreen)}`,
    );
  }
  try {
    const cargoText = fs.readFileSync(path.join(ROOT, "apps/nsh/Cargo.toml"), "utf8");
    const cargoPlist = parseCargoIosInfoPlist(cargoText);
    const allKeys = new Set([...Object.keys(infoPlist), ...Object.keys(cargoPlist)]);
    for (const key of [...allKeys].sort()) {
      if (!(key in cargoPlist)) {
        errors.push(
          `[landscape-orientation] apps/nsh/Cargo.toml [package.metadata.nsh.ios.infoPlist] is missing key ${key} present in apps/nsh/nsh.json`,
        );
      } else if (!(key in infoPlist)) {
        errors.push(
          `[landscape-orientation] apps/nsh/Cargo.toml [package.metadata.nsh.ios.infoPlist] has extra key ${key} missing from apps/nsh/nsh.json`,
        );
      } else if (JSON.stringify(cargoPlist[key]) !== JSON.stringify(infoPlist[key])) {
        errors.push(
          `[landscape-orientation] apps/nsh/Cargo.toml [package.metadata.nsh.ios.infoPlist].${key} differs from apps/nsh/nsh.json`,
        );
      }
    }
  } catch (err) {
    errors.push(
      `[landscape-orientation] Failed to parse apps/nsh/Cargo.toml ios.infoPlist metadata: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function checkNshSemanticTokens(errors) {
  const isUiSource = (f) =>
    /\.(tsx|ts)$/.test(f) && !f.endsWith(".d.ts") && !f.includes("/.nsh/");
  const uiFiles = [
    "apps/nsh/App.tsx",
    ...listFilesRecursive("apps/nsh/ui", isUiSource),
    ...listFilesRecursive("apps/nsh/plugins", (f) => /\/ui\//.test(f) && isUiSource(f)),
  ];
  const hexLiteral = /(["'`])[^"'`]*#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b[^"'`]*\1/g;
  const funcLiteral = /(["'`])[^"'`]*\b(?:rgba?|hsla?)\s*\([^"'`]*\1/g;
  const rawPaletteClass =
    /\b(?:bg|text|border|ring)-(?:white|black|zinc|slate|gray|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)(?:-\d+)?\b/g;
  const leftAccentBar = /\bw-0\.5\b[^"'`]*\bbg-primary\b|\bbg-primary\b[^"'`]*\bw-0\.5\b/;

  for (const rel of uiFiles) {
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) return;
      const codeOnly = line.replace(/\/\/.*$/, "");
      if (!codeOnly.includes("${") && (hexLiteral.test(codeOnly) || funcLiteral.test(codeOnly))) {
        errors.push(
          `[nsh-semantic-tokens] ${rel}:${idx + 1} contains hardcoded color literal; use theme.json tokens`,
        );
      }
      if (rawPaletteClass.test(codeOnly)) {
        errors.push(
          `[nsh-semantic-tokens] ${rel}:${idx + 1} uses raw Tailwind palette class; use semantic theme.json tokens`,
        );
      }
      if (leftAccentBar.test(codeOnly)) {
        errors.push(
          `[nsh-semantic-tokens] ${rel}:${idx + 1} uses prohibited left-edge selection accent bar (w-0.5 bg-primary)`,
        );
      }
      hexLiteral.lastIndex = 0;
      funcLiteral.lastIndex = 0;
      rawPaletteClass.lastIndex = 0;
    });
  }
}

function checkAppSelfContainedBoundary(errors) {
  const sourceFiles = [
    ...listFilesRecursive("apps/nsh/runtime", (f) => /\.(ts|tsx|mts)$/.test(f)),
    ...listFilesRecursive("apps/nsh/plugins", (f) => /\.(ts|tsx|mts)$/.test(f)),
    ...listFilesRecursive("apps/nsh/ui", (f) => /\.(ts|tsx|mts)$/.test(f)),
    ...listFilesRecursive("packages", (f) => /\/src\/.*\.(ts|tsx|mts)$/.test(f)),
  ];
  const hostPathRe = /(["'`])(?:\/Users\/|\/opt\/homebrew\/|\/Applications\/)[^"'`]*\1/;

  for (const rel of sourceFiles) {
    const lines = fs.readFileSync(path.join(ROOT, rel), "utf8").split(/\r?\n/);
    lines.forEach((line, idx) => {
      if (rel === "packages/looi-runtime/src/agent/governance/tool-approval.ts" && line.includes('"/opt/homebrew/bin/"')) {
        return;
      }
      if (hostPathRe.test(line)) {
        errors.push(
          `[app-self-contained] ${rel}:${idx + 1} hardcodes host Mac path outside App sandbox`,
        );
      }
    });
  }
}

async function checkPluginManifestBoundary(errors) {
  const pluginsRoot = path.join(ROOT, "apps/nsh/plugins");
  const { validateNshPkgManifest } = await import(
    pathToFileURL(path.join(ROOT, "apps/nsh/runtime/plugins/package-loader.ts")).href
  );
  const { readPluginReleaseNotes } = await import(
    pathToFileURL(path.join(ROOT, "apps/nsh/scripts/plugin-changelog.ts")).href
  );
  const pluginDirs = fs
    .readdirSync(pluginsRoot, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();

  const builtinCorePlugins = [];
  for (const dir of pluginDirs) {
    const manifestPath = path.join(pluginsRoot, dir, "manifest.ts");
    if (!fs.existsSync(manifestPath)) {
      errors.push(`[plugin-boundary] apps/nsh/plugins/${dir} is missing manifest.ts`);
      continue;
    }
    const mod = await import(pathToFileURL(manifestPath).href);
    const manifest =
      mod.default ??
      Object.values(mod).find(
        (v) => v && typeof v === "object" && "id" in v && "minHostApiVersion" in v,
      );
    if (!manifest) {
      errors.push(`[plugin-boundary] apps/nsh/plugins/${dir}/manifest.ts exports no PluginManifest`);
      continue;
    }
    try {
      validateNshPkgManifest(manifest);
    } catch (err) {
      errors.push(
        `[plugin-boundary] apps/nsh/plugins/${dir}/manifest.ts failed validateNshPkgManifest: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (manifest.id !== dir) {
      errors.push(
        `[plugin-boundary] apps/nsh/plugins/${dir}/manifest.ts id="${manifest.id}" does not match directory "${dir}"`,
      );
    }
    for (const field of ["name", "summary"]) {
      for (const locale of ["zh-CN", "en-US"]) {
        const value = manifest[field]?.[locale];
        if (typeof value !== "string" || value.trim().length === 0) {
          errors.push(
            `[plugin-boundary] apps/nsh/plugins/${dir}/manifest.ts missing non-empty ${field}["${locale}"]`,
          );
        }
      }
    }
    if (manifest.builtinCore === true) {
      builtinCorePlugins.push(dir);
    } else {
      if (!fs.existsSync(path.join(pluginsRoot, dir, "runtime/index.ts"))) {
        errors.push(`[plugin-boundary] optional plugin "${dir}" missing runtime/index.ts`);
      }
      if (!fs.existsSync(path.join(pluginsRoot, dir, "ui/index.ts"))) {
        errors.push(`[plugin-boundary] optional plugin "${dir}" missing ui/index.ts`);
      }
      if (typeof manifest.version === "string" && manifest.version.length > 0) {
        try {
          readPluginReleaseNotes(pluginsRoot, dir, manifest.version);
        } catch (err) {
          errors.push(
            `[plugin-boundary] ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }
  }

  if (
    builtinCorePlugins.length !== 1 ||
    builtinCorePlugins[0] !== "vision-person-tracker"
  ) {
    errors.push(
      `[plugin-boundary] Only vision-person-tracker may set builtinCore: true; found: ${builtinCorePlugins.join(", ") || "none"}`,
    );
  }

  const controllerPath = path.join(ROOT, "apps/nsh/runtime/plugins/controller.ts");
  const controllerSrc = fs.readFileSync(controllerPath, "utf8");
  for (const match of controllerSrc.matchAll(/from\s+["']\.\.\/\.\.\/plugins\/([^/"']+)/g)) {
    if (match[1] !== "vision-person-tracker") {
      errors.push(
        `[plugin-boundary] apps/nsh/runtime/plugins/controller.ts statically imports optional plugin "${match[1]}"`,
      );
    }
  }
}

function checkHoldoutIsolation(errors) {
  const trackedFiles = gitFiles();
  for (const rel of trackedFiles) {
    if (/\.holdout\.(?:jsonl|json)$/i.test(rel) || /(?:^|\/)holdout(?:[-_/.]|$)/i.test(rel)) {
      errors.push(`[holdout-isolation] Holdout dataset file must not be tracked in repo: ${rel}`);
    }
  }
  const datasetFiles = listFilesRecursive("evals/datasets", (abs) => /\.jsonl?$/i.test(abs));
  for (const rel of datasetFiles) {
    const full = path.join(ROOT, rel);
    if (/(?:^|\/)holdout(?:[-_/.]|$)|\.holdout\./i.test(rel)) {
      errors.push(`[holdout-isolation] Holdout dataset file found inside repo: ${rel}`);
      continue;
    }
    if (!rel.endsWith(".jsonl")) continue;
    const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i]?.trim();
      if (!trimmed) continue;
      try {
        const parsed = JSON.parse(trimmed);
        const id = typeof parsed?.id === "string" ? parsed.id : "";
        const tags = Array.isArray(parsed?.tags) ? parsed.tags : [];
        if (/holdout/i.test(id) || tags.some((t) => typeof t === "string" && /^holdout$/i.test(t))) {
          errors.push(
            `[holdout-isolation] ${rel}:${i + 1} contains holdout-tagged case "${id}" inside main repo`,
          );
        }
      } catch {
        // Schema validation is handled by `pnpm eval validate`.
      }
    }
  }
}

const errors = [];
checkDocLinks(errors);
checkToolchainHygiene(errors);
checkLandscapeOrientation(errors);
checkNshSemanticTokens(errors);
checkAppSelfContainedBoundary(errors);
checkHoldoutIsolation(errors);
await checkPluginManifestBoundary(errors);

if (errors.length > 0) {
  console.error(`Repo guard check failed (${errors.length} issue(s)):`);
  for (const err of errors) console.error(`  - ${err}`);
  process.exit(1);
}
console.log("All repo guards passed (doc-links, toolchain-hygiene, landscape, tokens, app-boundary, holdout-isolation, plugin-boundary).");
