import fs from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;
const PLUGIN_ID_SEGMENT_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

function resolveRealAncestor(targetPath: string): string {
  let current = targetPath;
  const suffix: string[] = [];
  for (;;) {
    try {
      fs.lstatSync(current);
      break;
    } catch (error) {
      if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
        throw error;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  const realBase = (fs.realpathSync.native ?? fs.realpathSync)(current);
  return suffix.length > 0 ? path.join(realBase, ...suffix) : realBase;
}

function normalizeReadTarget(rawPath: string): string | null {
  if (typeof rawPath !== "string" || rawPath.includes("\0")) return null;
  let normalized = rawPath.replace(UNICODE_SPACES, " ").trim();
  if (!normalized) return null;
  if (normalized.startsWith("@")) {
    normalized = normalized.slice(1).trim();
  }
  if (!normalized || normalized.includes("\\")) return null;
  if (/^file:\/\//i.test(normalized)) {
    try {
      normalized = fileURLToPath(normalized);
    } catch {
      return null;
    }
  } else if (normalized === "~") {
    normalized = homedir();
  } else if (normalized.startsWith("~/")) {
    normalized = path.join(homedir(), normalized.slice(2));
  }
  if (!path.isAbsolute(normalized)) return null;
  if (normalized.split("/").some((segment) => segment === "..")) return null;
  return normalized;
}

/**
 * Returns true only when `targetPath` resolves strictly inside an installed plugin's
 * skill directory (`<root>/<pluginId>/skill(s)/.../SKILL.md`) after eliminating
 * traversal segments and symlinks. Never allows databases, cache files, or sibling paths.
 */
export function isAllowedReadOnlySkillPath(
  targetPath: string,
  readonlySkillRoots: readonly string[] | undefined,
): boolean {
  if (!readonlySkillRoots || readonlySkillRoots.length === 0) return false;
  const normalizedTarget = normalizeReadTarget(targetPath);
  if (!normalizedTarget) return false;

  const resolvedLexical = path.resolve(normalizedTarget);

  for (const rawRoot of readonlySkillRoots) {
    if (!rawRoot) continue;
    try {
      const realRoot = resolveRealAncestor(path.resolve(rawRoot));
      let realTarget: string;
      let existed = false;
      try {
        fs.lstatSync(resolvedLexical);
        existed = true;
      } catch (error) {
        if (!["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "")) {
          continue;
        }
      }
      if (existed) {
        // Throws ENOENT for dangling symlinks; fail closed.
        realTarget = (fs.realpathSync.native ?? fs.realpathSync)(resolvedLexical);
        if (!fs.statSync(realTarget).isFile()) continue;
      } else {
        realTarget = resolveRealAncestor(resolvedLexical);
      }

      const realRel = path.relative(realRoot, realTarget);
      if (!realRel || realRel.startsWith("..") || path.isAbsolute(realRel)) {
        continue;
      }

      const segments = realRel.split(path.sep);
      if (segments.length < 3) continue;
      const [pluginId, skillDir] = segments;
      const fileName = segments[segments.length - 1];
      if (!pluginId || !PLUGIN_ID_SEGMENT_RE.test(pluginId)) continue;
      if (skillDir !== "skill" && skillDir !== "skills") continue;
      if (fileName !== "SKILL.md") continue;
      const midSegments = segments.slice(2, -1);
      if (midSegments.some((seg) => !seg || seg === "." || seg === "..")) continue;
      return true;
    } catch {
      continue;
    }
  }

  return false;
}
