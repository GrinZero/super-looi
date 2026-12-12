use nsh_core::{Points, geometry::size, platform::Locale};
use nsh_engine::EngineConfig;
use nsh_node_compat::Bridge;
use nsh_testing::{Headless, MemoryStorage, compile_tsx};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

fn request(bridge: &Bridge, input: Value) -> Result<Value, String> {
    let response: Value = serde_json::from_str(&bridge.request(&input.to_string()))
        .map_err(|error| error.to_string())?;
    if let Some(error) = response.get("error") {
        return Err(error.to_string());
    }
    Ok(response["value"].clone())
}

fn open_app(data: &Path, locale: &str, reduce_motion: bool) -> Result<Headless, String> {
    let sets = vec![nsh_base::registry(), nsh_app_nsh::registry()];
    let bundle = compile_tsx(Path::new(env!("CARGO_MANIFEST_DIR")).join("App.tsx"), &sets)?;
    let mut config = EngineConfig::new(bundle.with_app_id(Some("com.superlooi.work-items-test")));
    config.ui_sets = sets;
    config.support_dir = Some(data.to_owned());
    config.storage = Some(MemoryStorage::new([]));
    config.environment.locale = Locale::parse(locale).ok_or("Invalid locale")?;
    config.environment.reduce_motion = reduce_motion;
    let mut app = Headless::start(config).map_err(|error| error.to_string())?;
    app.set_viewport(size(Points(844.0), Points(390.0)))?;
    app.wait_until("runtime ready", Duration::from_secs(10), |screen| {
        screen.enabled("voice-toggle") == Ok(true)
    })?;
    Ok(app)
}

#[test]
fn work_items_checklist_crud_filters_and_state_machine_work_in_landscape() -> Result<(), String> {
    for reduce_motion in [false, true] {
        let data = tempfile::tempdir().map_err(|error| error.to_string())?;
        let mut app = open_app(data.path(), "zh-CN", reduce_motion)?;
        app.press("connection-settings")?;
        app.press("nav-tasks")?;
        app.wait_for("tasks-tab-checklist")?;
        app.wait_for("work-items-empty")?;

        app.press("work-item-new-btn")?;
        app.wait_for("work-item-dialog-heading")?;
        app.type_text("work-item-dialog-title", "Ship Codex Cloud resume")?;
        app.type_text(
            "work-item-dialog-criteria",
            "Implement exec cloud\nRun UI tests",
        )?;
        app.press("work-item-dialog-save")?;

        app.wait_for("Ship Codex Cloud resume")?;
        app.wait_for("0/2")?;

        app.press("Implement exec cloud")?;
        app.wait_for("1/2")?;

        app.type_text("work-item-add-criterion-input", "Verify dark mode")?;
        app.press("work-item-add-criterion-btn")?;
        app.wait_for("1/3")?;

        app.press("work-item-filter-done")?;
        app.wait_for("work-items-empty")?;
        app.press("work-item-filter-active")?;
        app.wait_for("Ship Codex Cloud resume")?;

        app.press("work-item-state-select")?;
        app.press("待确认")?;
        app.wait_for("work-item-blocker-banner")?;
        app.wait_for("任务 · 待确认")?;
        app.wait_for_gone("云端运行中", Duration::from_secs(2))?;

        // Delete uses optimistic Undo-first flow: remove immediately, Undo restores, delete again removes
        app.press("work-item-more-menu")?;
        app.wait_for("work-item-menu-delete")?;
        app.press("work-item-menu-delete")?;
        app.wait_for("work-items-empty")?;
        app.wait_for("toast-action-btn")?;
        app.press("toast-action-btn")?;
        app.wait_for("Ship Codex Cloud resume")?;

        app.press("work-item-more-menu")?;
        app.wait_for("work-item-menu-delete")?;
        app.press("work-item-menu-delete")?;
        app.wait_for("work-items-empty")?;
    }
    Ok(())
}

#[test]
fn seeded_work_item_links_sessions_activities_and_persists() -> Result<(), String> {
    let data = tempfile::tempdir().map_err(|error| error.to_string())?;
    let linked_task = json!({
        "id": "task-linked-1",
        "sessionId": "shared",
        "workspaceRoot": "/home/work",
        "prompt": "Run cloud verification",
        "state": "succeeded",
        "createdAt": "2026-12-05T03:00:00.000Z",
        "updatedAt": "2026-12-05T03:01:00.000Z",
        "runtimeExited": true,
        "steps": []
    });
    let criteria = json!([
        {"id": "c1", "text": "Execute remote tests", "done": true, "evidence": "exit=0"},
        {"id": "c2", "text": "Inspect PR diff", "done": false}
    ]);
    let sessions = json!([
        {"kind": "agent_run", "id": "task-linked-1", "label": "Initial run", "linkedAt": "2026-12-05T03:00:00.000Z"},
        {"kind": "codex_cloud", "id": "thread-cloud-99", "label": "Cloud PR", "environmentId": "env-1", "environmentName": "video2rig", "linkedAt": "2026-12-05T03:05:00.000Z"}
    ]);
    {
        let bridge = Bridge::new(
            &data
                .path()
                .join("com.superlooi.work-items-test/node-compat"),
        )?;
        let db_id = request(
            &bridge,
            json!({"op":"sqlite.open", "path":"/home/looi.sqlite"}),
        )?;
        request(
            &bridge,
            json!({
                "op": "sqlite.exec",
                "id": db_id,
                "sql": "
                    CREATE TABLE IF NOT EXISTS runtime_tasks(id TEXT PRIMARY KEY, snapshot TEXT NOT NULL);
                    CREATE TABLE IF NOT EXISTS work_items(
                      id TEXT PRIMARY KEY, title TEXT NOT NULL, state TEXT NOT NULL,
                      summary TEXT, next_action TEXT, blocker TEXT,
                      criteria_json TEXT NOT NULL, sessions_json TEXT NOT NULL,
                      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, completed_at TEXT
                    );
                    CREATE TABLE IF NOT EXISTS work_item_activities(
                      id TEXT PRIMARY KEY, work_item_id TEXT NOT NULL, kind TEXT NOT NULL,
                      summary TEXT NOT NULL, detail TEXT, session_ref_json TEXT, created_at TEXT NOT NULL
                    );
                "
            }),
        )?;
        request(
            &bridge,
            json!({
                "op": "sqlite.run",
                "id": db_id,
                "sql": "INSERT INTO runtime_tasks VALUES(?,?)",
                "args": [linked_task["id"], linked_task.to_string()]
            }),
        )?;
        request(
            &bridge,
            json!({
                "op": "sqlite.run",
                "id": db_id,
                "sql": "INSERT INTO work_items(id,title,state,summary,next_action,blocker,criteria_json,sessions_json,created_at,updated_at,completed_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                "args": [
                    "wi-seeded-1",
                    "Verify cloud multi-turn flow",
                    "waiting_cloud",
                    "Running Codex Cloud turn",
                    "Check tests output",
                    null,
                    criteria.to_string(),
                    sessions.to_string(),
                    "2026-12-05T03:00:00.000Z",
                    "2026-12-05T03:06:00.000Z",
                    null
                ]
            }),
        )?;
        request(
            &bridge,
            json!({
                "op": "sqlite.run",
                "id": db_id,
                "sql": "INSERT INTO work_item_activities(id,work_item_id,kind,summary,detail,session_ref_json,created_at) VALUES(?,?,?,?,?,?,?)",
                "args": [
                    "act-1",
                    "wi-seeded-1",
                    "cloud_turn",
                    "Dispatched turn to video2rig",
                    "threadId=thread-cloud-99, status=running",
                    null,
                    "2026-12-05T03:05:00.000Z"
                ]
            }),
        )?;
    }

    let mut app = open_app(data.path(), "zh-CN", false)?;
    app.press("connection-settings")?;
    app.press("nav-tasks")?;
    app.wait_for("Verify cloud multi-turn flow")?;
    app.wait_for("1/2")?;
    app.wait_for("任务 · 进行中")?;
    app.wait_for("work-item-refresh-cloud")?;
    app.wait_for("Dispatched turn to video2rig")?;

    app.press("work-item-activity-toggle-act-1")?;
    app.wait_for("threadId=thread-cloud-99, status=running")?;

    app.press("work-item-session-agent_run-task-linked-1")?;
    app.wait_for("Run cloud verification")?;

    app.press("tasks-tab-checklist")?;
    app.wait_for("Verify cloud multi-turn flow")?;
    drop(app);

    let mut restored = open_app(data.path(), "zh-CN", false)?;
    restored.press("connection-settings")?;
    restored.press("nav-tasks")?;
    restored.wait_for("Verify cloud multi-turn flow")?;
    restored.wait_for("1/2")?;
    Ok(())
}
