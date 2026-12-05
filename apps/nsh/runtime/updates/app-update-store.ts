import type { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import * as path from "node:path";
import type { AppReleaseInfo } from "./types.js";

export interface PersistedAppUpdateState {
  readonly skippedVersion?: string;
  readonly lastCheckedAt?: string;
  readonly latest?: AppReleaseInfo;
}

interface PersistedStateRow {
  skipped_version: string | null;
  last_checked_at: string | null;
  cached_release: string | null;
}

export function apkFileName(version: string): string {
  return `Super-LOOI-${version}.apk`;
}

export function ensureAppUpdateSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS app_update_state (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      skipped_version TEXT,
      last_checked_at TEXT,
      cached_release TEXT
    )
  `);
}

export function loadAppUpdateState(database: DatabaseSync): PersistedAppUpdateState {
  ensureAppUpdateSchema(database);
  const row = database
    .prepare(
      "SELECT skipped_version, last_checked_at, cached_release FROM app_update_state WHERE id = 1",
    )
    .get() as PersistedStateRow | undefined;
  if (!row) return {};

  let latest: AppReleaseInfo | undefined;
  if (row.cached_release) {
    try {
      latest = JSON.parse(row.cached_release) as AppReleaseInfo;
    } catch {
      latest = undefined;
    }
  }
  return {
    ...(row.skipped_version ? { skippedVersion: row.skipped_version } : {}),
    ...(row.last_checked_at ? { lastCheckedAt: row.last_checked_at } : {}),
    ...(latest ? { latest } : {}),
  };
}

export function saveAppUpdateState(
  database: DatabaseSync,
  state: PersistedAppUpdateState,
): void {
  database
    .prepare(
      `INSERT OR REPLACE INTO app_update_state
       (id, skipped_version, last_checked_at, cached_release)
       VALUES (1, ?, ?, ?)`,
    )
    .run(
      state.skippedVersion ?? null,
      state.lastCheckedAt ?? null,
      state.latest ? JSON.stringify(state.latest) : null,
    );
}

export function findExistingApk(apkDir: string, version: string): string | undefined {
  const candidate = path.join(apkDir, apkFileName(version));
  try {
    const stat = fs.statSync(candidate);
    if (stat.isFile() && stat.size > 0) return candidate;
  } catch {
    return undefined;
  }
  return undefined;
}

export function pruneOldApks(apkDir: string, keepFile?: string): void {
  try {
    if (!fs.existsSync(apkDir)) return;
    for (const name of fs.readdirSync(apkDir)) {
      const full = path.join(apkDir, name);
      if (full !== keepFile && (name.endsWith(".apk") || name.endsWith(".part"))) {
        fs.rmSync(full, { force: true });
      }
    }
  } catch {
    // Non-critical cache cleanup.
  }
}
