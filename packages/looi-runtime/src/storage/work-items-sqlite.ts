import type {
  WorkItem,
  WorkItemActivity,
  WorkItemCriterion,
  WorkItemFilter,
  WorkItemPersistence,
  WorkItemRecord,
  WorkItemSessionRef,
  WorkItemState,
  WorkItemSummary,
} from "../work-items/types.js";
import { computeCriteriaProgress } from "../work-items/state-machine.js";
import type { RuntimeDatabase } from "./sqlite.js";

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function decodeActivity(row: Record<string, unknown>): WorkItemActivity {
  const sessionRef =
    typeof row.session_ref_json === "string" && row.session_ref_json
      ? (JSON.parse(row.session_ref_json) as WorkItemActivity["sessionRef"])
      : undefined;
  return {
    id: String(row.id),
    workItemId: String(row.work_item_id),
    kind: String(row.kind) as WorkItemActivity["kind"],
    summary: String(row.summary),
    ...(optionalString(row.detail) ? { detail: String(row.detail) } : {}),
    ...(sessionRef ? { sessionRef } : {}),
    createdAt: String(row.created_at),
  };
}

function decodeSummary(row: Record<string, unknown>): WorkItemSummary {
  const criteria = JSON.parse(String(row.criteria_json)) as WorkItemCriterion[];
  const sessions = JSON.parse(String(row.sessions_json)) as WorkItemSessionRef[];
  const progress = computeCriteriaProgress(criteria);
  return {
    id: String(row.id),
    title: String(row.title),
    state: String(row.state) as WorkItemState,
    criteriaDone: progress.done,
    criteriaTotal: progress.total,
    acceptanceCriteria: criteria,
    sessions,
    ...(optionalString(row.latest_activity_summary)
      ? { latestActivitySummary: String(row.latest_activity_summary) }
      : {}),
    ...(optionalString(row.summary) ? { summary: String(row.summary) } : {}),
    ...(optionalString(row.next_action) ? { nextAction: String(row.next_action) } : {}),
    ...(optionalString(row.blocker) ? { blocker: String(row.blocker) } : {}),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    ...(optionalString(row.completed_at) ? { completedAt: String(row.completed_at) } : {}),
  };
}

export function initWorkItemsSchema(db: RuntimeDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS work_items (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      state TEXT NOT NULL,
      summary TEXT,
      next_action TEXT,
      blocker TEXT,
      criteria_json TEXT NOT NULL,
      sessions_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      completed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS work_items_state_updated
      ON work_items(state, updated_at DESC);

    CREATE TABLE IF NOT EXISTS work_item_activities (
      id TEXT PRIMARY KEY,
      work_item_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      summary TEXT NOT NULL,
      detail TEXT,
      session_ref_json TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_item_activities_item_created
      ON work_item_activities(work_item_id, created_at DESC);
  `);
}

export function createSqliteWorkItemPersistence(
  db: RuntimeDatabase,
  assertOpen: () => void,
  inTransaction: <T>(fn: () => T) => T,
): WorkItemPersistence {
  const insertActivityStmt = (activity: WorkItemActivity) => {
    db.prepare(
      `INSERT INTO work_item_activities(
        id, work_item_id, kind, summary, detail, session_ref_json, created_at
      ) VALUES(?,?,?,?,?,?,?)`,
    ).run(
      activity.id,
      activity.workItemId,
      activity.kind,
      activity.summary,
      activity.detail ?? null,
      activity.sessionRef ? JSON.stringify(activity.sessionRef) : null,
      activity.createdAt,
    );
  };

  return {
    listSummaries(filter: WorkItemFilter = "all"): WorkItemSummary[] {
      assertOpen();
      const whereClause =
        filter === "active"
          ? "WHERE w.state IN ('todo', 'in_progress', 'waiting_cloud', 'needs_user')"
          : filter === "needs_user"
            ? "WHERE w.state = 'needs_user'"
            : filter === "done"
              ? "WHERE w.state IN ('done', 'cancelled')"
              : "";
      const rows = db
        .prepare(
          `SELECT w.*, (
            SELECT a.summary FROM work_item_activities a
            WHERE a.work_item_id = w.id
            ORDER BY a.created_at DESC, a.rowid DESC
            LIMIT 1
          ) AS latest_activity_summary
          FROM work_items w
          ${whereClause}
          ORDER BY w.updated_at DESC, w.rowid DESC`,
        )
        .all();
      return rows.map(decodeSummary);
    },

    get(id: string): WorkItem | undefined {
      assertOpen();
      const row = db.prepare("SELECT * FROM work_items WHERE id = ?").get(id);
      if (!row) return undefined;
      const criteria = JSON.parse(String(row.criteria_json)) as WorkItemCriterion[];
      const sessions = JSON.parse(String(row.sessions_json)) as WorkItemSessionRef[];
      const activities = db
        .prepare(
          `SELECT * FROM work_item_activities
           WHERE work_item_id = ?
           ORDER BY created_at DESC, rowid DESC`,
        )
        .all(id)
        .map(decodeActivity);
      return {
        id: String(row.id),
        title: String(row.title),
        state: String(row.state) as WorkItemState,
        acceptanceCriteria: criteria,
        sessions,
        activities,
        ...(optionalString(row.summary) ? { summary: String(row.summary) } : {}),
        ...(optionalString(row.next_action) ? { nextAction: String(row.next_action) } : {}),
        ...(optionalString(row.blocker) ? { blocker: String(row.blocker) } : {}),
        createdAt: String(row.created_at),
        updatedAt: String(row.updated_at),
        ...(optionalString(row.completed_at) ? { completedAt: String(row.completed_at) } : {}),
      };
    },

    saveItem(record: WorkItemRecord, activitiesToAppend: readonly WorkItemActivity[] = []): void {
      assertOpen();
      inTransaction(() => {
        db.prepare(
          `INSERT INTO work_items(
            id, title, state, summary, next_action, blocker,
            criteria_json, sessions_json, created_at, updated_at, completed_at
          ) VALUES(?,?,?,?,?,?,?,?,?,?,?)
          ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            state = excluded.state,
            summary = excluded.summary,
            next_action = excluded.next_action,
            blocker = excluded.blocker,
            criteria_json = excluded.criteria_json,
            sessions_json = excluded.sessions_json,
            updated_at = excluded.updated_at,
            completed_at = excluded.completed_at`,
        ).run(
          record.id,
          record.title,
          record.state,
          record.summary ?? null,
          record.nextAction ?? null,
          record.blocker ?? null,
          JSON.stringify(record.acceptanceCriteria),
          JSON.stringify(record.sessions),
          record.createdAt,
          record.updatedAt,
          record.completedAt ?? null,
        );
        for (const activity of activitiesToAppend) {
          insertActivityStmt(activity);
        }
      });
    },

    appendActivity(activity: WorkItemActivity, updatedAt: string): void {
      assertOpen();
      inTransaction(() => {
        insertActivityStmt(activity);
        db.prepare("UPDATE work_items SET updated_at = ? WHERE id = ?").run(
          updatedAt,
          activity.workItemId,
        );
      });
    },

    delete(id: string): boolean {
      assertOpen();
      return inTransaction(() => {
        db.prepare("DELETE FROM work_item_activities WHERE work_item_id = ?").run(id);
        db.prepare("DELETE FROM work_items WHERE id = ?").run(id);
        const row = db.prepare("SELECT changes() AS count").get();
        return Number(row?.count ?? 0) > 0;
      });
    },
  };
}
