import type {
  ProactiveAuditStore,
  ProactiveDecisionResult,
} from "../proactive/types.js";
import type { RuntimeDatabase } from "./sqlite.js";

const MAX_PERSISTED_AUDIT_ROWS = 200;

export function initProactiveSchema(db: RuntimeDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS proactive_announcements (
      id TEXT PRIMARY KEY,
      decided_at TEXT NOT NULL,
      source TEXT NOT NULL,
      action TEXT NOT NULL,
      spoken INTEGER NOT NULL,
      snapshot TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS proactive_announcements_decided_at
      ON proactive_announcements(decided_at DESC);
  `);
}

export function createSqliteProactiveAuditStore(
  db: RuntimeDatabase,
  assertOpen: () => void,
): ProactiveAuditStore {
  return {
    save: (record: ProactiveDecisionResult): void => {
      assertOpen();
      db.prepare(
        `INSERT INTO proactive_announcements(id, decided_at, source, action, spoken, snapshot)
         VALUES(?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      ).run(
        record.eventId,
        record.decidedAt,
        record.source,
        record.action,
        record.spoken ? 1 : 0,
        JSON.stringify(record),
      );
      db.prepare(
        `DELETE FROM proactive_announcements
         WHERE id NOT IN (
           SELECT id FROM proactive_announcements
           ORDER BY decided_at DESC, rowid DESC
           LIMIT ?
         )`,
      ).run(MAX_PERSISTED_AUDIT_ROWS);
    },
    listRecent: (limit = 50): ProactiveDecisionResult[] => {
      assertOpen();
      const rows = db
        .prepare(
          `SELECT snapshot FROM proactive_announcements
           ORDER BY decided_at DESC, rowid DESC
           LIMIT ?`,
        )
        .all(Math.max(0, Math.min(MAX_PERSISTED_AUDIT_ROWS, limit)));
      const results: ProactiveDecisionResult[] = [];
      for (const row of rows) {
        try {
          results.push(JSON.parse(String(row.snapshot)) as ProactiveDecisionResult);
        } catch {
          // Skip malformed legacy rows without blocking startup.
        }
      }
      return results;
    },
  };
}
