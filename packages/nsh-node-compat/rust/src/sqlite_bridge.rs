use crate::sandbox::Sandbox;
use rusqlite::{
    Connection, params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde_json::{Value, json};
use std::collections::{HashMap, VecDeque};

const CHUNK_BYTES: usize = 2 * 1024 * 1024;
const CHUNK_ROWS: usize = 1000;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_TOTAL_ROWS: usize = 50_000;
const MAX_PENDING_CURSORS: usize = 32;

enum PendingResult {
    Rows(VecDeque<Vec<Value>>),
    Json { encoded: String, offset: usize },
}

pub struct Databases {
    next: u64,
    next_cursor: u64,
    connections: HashMap<u64, Connection>,
    pending_chunks: HashMap<u64, (u64, PendingResult)>,
}
impl Databases {
    fn cursor(&mut self, id: u64, pending: PendingResult) -> Result<u64, String> {
        if self.pending_chunks.len() >= MAX_PENDING_CURSORS {
            return Err("ENOBUFS: too many active SQLite chunk cursors".into());
        }
        self.next_cursor += 1;
        self.pending_chunks.insert(self.next_cursor, (id, pending));
        Ok(self.next_cursor)
    }

    pub fn new() -> Self {
        Self {
            next: 0,
            next_cursor: 0,
            connections: HashMap::new(),
            pending_chunks: HashMap::new(),
        }
    }
    pub fn call(&mut self, sandbox: &Sandbox, op: &str, v: &Value) -> Result<Value, String> {
        if op == "open" {
            if self.connections.len() >= 32 {
                return Err("EMFILE: database limit".into());
            }
            let path = v["path"].as_str().ok_or("missing database path")?;
            // SQLite uses sidecar files and its own path-based VFS. Keep its paths
            // in a private directory inaccessible to guest FS (see lib.rs).
            let connection = if path == ":memory:" {
                Connection::open_in_memory()
            } else {
                let path = sandbox.path(path).map_err(|e| e.to_string())?;
                if let Some(parent) = path.parent() {
                    sandbox
                        .dir
                        .create_dir_all(parent)
                        .map_err(|e| e.to_string())?;
                }
                let mut options = cap_std::fs::OpenOptions::new();
                options.read(true).write(true).create(true);
                let file = sandbox
                    .dir
                    .open_with(&path, &options)
                    .map_err(|e| e.to_string())?;
                drop(file);
                let real = sandbox.dir.canonicalize(&path).map_err(|e| e.to_string())?;
                // Host privately supplies an ambient root, never returned to JS.
                let root = v["root"].as_str().ok_or("missing private database root")?;
                Connection::open(std::path::Path::new(root).join(real))
            }
            .map_err(|e| e.to_string())?;
            connection
                .busy_timeout(std::time::Duration::from_millis(
                    v["timeout"].as_u64().unwrap_or(5000).min(5000),
                ))
                .map_err(|e| e.to_string())?;
            connection
                .execute_batch(
                    "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA temp_store=MEMORY; PRAGMA cache_size=-16000;",
                )
                .map_err(|e| e.to_string())?;
            use rusqlite::limits::Limit;
            connection
                .set_limit(Limit::SQLITE_LIMIT_LENGTH, 16 * 1024 * 1024)
                .map_err(|e| e.to_string())?;
            connection
                .set_limit(Limit::SQLITE_LIMIT_SQL_LENGTH, 1024 * 1024)
                .map_err(|e| e.to_string())?;
            connection
                .set_limit(Limit::SQLITE_LIMIT_ATTACHED, 0)
                .map_err(|e| e.to_string())?;
            connection
                .set_limit(Limit::SQLITE_LIMIT_VARIABLE_NUMBER, 10000)
                .map_err(|e| e.to_string())?;
            connection
                .authorizer(Some(|ctx: rusqlite::hooks::AuthContext<'_>| {
                    use rusqlite::hooks::{AuthAction, Authorization};
                    match ctx.action {
                        AuthAction::Attach { .. } | AuthAction::Detach { .. } => {
                            Authorization::Deny
                        }
                        AuthAction::Pragma { pragma_name, .. }
                            if ["temp_store_directory", "data_store_directory"]
                                .contains(&pragma_name) =>
                        {
                            Authorization::Deny
                        }
                        AuthAction::Function { function_name }
                            if function_name == "load_extension" =>
                        {
                            Authorization::Deny
                        }
                        _ => Authorization::Allow,
                    }
                }))
                .map_err(|e| e.to_string())?;
            self.next += 1;
            self.connections.insert(self.next, connection);
            return Ok(json!(self.next));
        }
        let id = v["id"].as_u64().ok_or("missing database id")?;
        if op == "close" {
            self.connections.remove(&id);
            self.pending_chunks.retain(|_, (db_id, _)| *db_id != id);
            return Ok(Value::Null);
        }
        if op == "chunk_next" {
            let cursor_id = v["cursorId"].as_u64().ok_or("missing cursorId")?;
            let Some((db_id, queue)) = self.pending_chunks.get_mut(&cursor_id) else {
                return Err("ERR_INVALID_STATE: SQLite chunk cursor closed or not found".into());
            };
            if *db_id != id {
                return Err(
                    "ERR_INVALID_STATE: SQLite chunk cursor belongs to another database".into(),
                );
            }
            let (response, done) = match queue {
                PendingResult::Rows(rows) => {
                    let chunk = rows.pop_front().unwrap_or_default();
                    (
                        json!({ "rows": chunk, "done": rows.is_empty() }),
                        rows.is_empty(),
                    )
                }
                PendingResult::Json { encoded, offset } => {
                    // Escaping a JSON fragment for transport can double its size.
                    let end = encoded.floor_char_boundary(*offset + CHUNK_BYTES / 2);
                    let fragment = &encoded[*offset..end];
                    *offset = end;
                    let done = end == encoded.len();
                    (json!({ "data": fragment, "done": done }), done)
                }
            };
            if done {
                self.pending_chunks.remove(&cursor_id);
            }
            return Ok(response);
        }
        if op == "chunk_close" {
            if let Some(cursor_id) = v["cursorId"].as_u64() {
                if self
                    .pending_chunks
                    .get(&cursor_id)
                    .is_some_and(|(db_id, _)| *db_id == id)
                {
                    self.pending_chunks.remove(&cursor_id);
                }
            }
            return Ok(Value::Null);
        }
        let conn = self
            .connections
            .get(&id)
            .ok_or("ERR_INVALID_STATE: database is closed")?;
        let deadline = std::time::Instant::now() + std::time::Duration::from_millis(5000);
        conn.progress_handler(1000, Some(move || std::time::Instant::now() >= deadline))
            .map_err(|e| e.to_string())?;
        struct ClearProgress<'a>(&'a Connection);
        impl Drop for ClearProgress<'_> {
            fn drop(&mut self) {
                let _ = self.0.progress_handler(0, Option::<fn() -> bool>::None);
            }
        }
        let clear_progress = ClearProgress(conn);
        let sql = v["sql"].as_str().ok_or("missing SQL")?;
        if op == "exec" {
            conn.execute_batch(sql).map_err(|e| e.to_string())?;
            return Ok(Value::Null);
        }
        let args = v["args"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .map(|v| match v {
                Value::Null => SqlValue::Null,
                Value::Bool(b) => SqlValue::Integer(b as i64),
                Value::Number(n) => n
                    .as_i64()
                    .map(SqlValue::Integer)
                    .unwrap_or(SqlValue::Real(n.as_f64().unwrap_or(0.0))),
                Value::String(s) => SqlValue::Text(s),
                Value::Array(a) => SqlValue::Blob(
                    a.iter()
                        .filter_map(|v| v.as_u64().map(|i| i as u8))
                        .collect(),
                ),
                _ => SqlValue::Null,
            })
            .collect::<Vec<_>>();
        let mut statement = conn.prepare(sql).map_err(|e| e.to_string())?;
        if op == "run" {
            let changes = statement
                .execute(params_from_iter(args))
                .map_err(|e| e.to_string())?;
            return Ok(json!({"changes":changes,"lastInsertRowid":conn.last_insert_rowid()}));
        }
        let names = statement
            .column_names()
            .iter()
            .map(|s| s.to_string())
            .collect::<Vec<_>>();
        let rows = statement
            .query_map(params_from_iter(args), |row| {
                let mut obj = serde_json::Map::new();
                for (i, name) in names.iter().enumerate() {
                    let val = match row.get_ref(i)? {
                        ValueRef::Null => Value::Null,
                        ValueRef::Integer(i) => json!(i),
                        ValueRef::Real(f) => json!(f),
                        ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                        ValueRef::Blob(b) => json!(b),
                    };
                    obj.insert(name.clone(), val);
                }
                Ok(Value::Object(obj))
            })
            .map_err(|e| e.to_string())?;
        let mut chunks: VecDeque<Vec<Value>> = VecDeque::new();
        let mut current_chunk = Vec::new();
        let mut current_chunk_bytes = 0usize;
        let mut total_rows = 0usize;
        let mut oversized_row = false;
        let mut total_bytes = 0usize;
        for row in rows {
            let row = row.map_err(|e| e.to_string())?;
            let row_bytes = row.to_string().len();
            oversized_row |= row_bytes > CHUNK_BYTES;
            total_rows += 1;
            total_bytes += row_bytes;
            if total_rows > MAX_TOTAL_ROWS || total_bytes > MAX_TOTAL_BYTES {
                return Err("ENOBUFS: SQLite result limit".into());
            }
            if op != "get"
                && !current_chunk.is_empty()
                && (current_chunk.len() >= CHUNK_ROWS
                    || current_chunk_bytes + row_bytes > CHUNK_BYTES)
            {
                chunks.push_back(std::mem::take(&mut current_chunk));
                current_chunk_bytes = 0;
            }
            current_chunk_bytes += row_bytes;
            current_chunk.push(row);
            if op == "get" {
                break;
            }
        }
        drop(statement);
        drop(clear_progress);
        if !current_chunk.is_empty() || chunks.is_empty() {
            chunks.push_back(current_chunk);
        }
        if oversized_row {
            let mut rows = chunks.into_iter().flatten();
            let result = if op == "get" {
                rows.next().unwrap_or(Value::Null)
            } else {
                Value::Array(rows.collect())
            };
            // get returns object/null and all returns array or an envelope, never a number.
            let pending = PendingResult::Json {
                encoded: result.to_string(),
                offset: 0,
            };
            return self.cursor(id, pending).map(Value::from);
        }
        if op == "get" {
            let first = chunks
                .pop_front()
                .and_then(|c| c.into_iter().next())
                .unwrap_or(Value::Null);
            return Ok(first);
        }
        let first_chunk = chunks.pop_front().unwrap_or_default();
        if chunks.is_empty() {
            return Ok(json!(first_chunk));
        }
        let cursor_id = self.cursor(id, PendingResult::Rows(chunks))?;
        Ok(json!({
            "__chunked": true,
            "cursorId": cursor_id,
            "rows": first_chunk,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn oversized_rows_preserve_utf8_and_release_the_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let sandbox = Sandbox::new(dir.path()).unwrap();
        let mut db = Databases::new();
        let id = db
            .call(&sandbox, "open", &json!({"path": ":memory:"}))
            .unwrap();
        let text = "你好世界".repeat(CHUNK_BYTES / 8);
        let query =
            json!({"id": id, "sql": "SELECT ? as body UNION ALL SELECT 'last'", "args": [text]});
        for op in ["all", "get"] {
            let cursor = db.call(&sandbox, op, &query).unwrap();
            let mut encoded = String::new();
            loop {
                let part = db
                    .call(&sandbox, "chunk_next", &json!({"id":id,"cursorId":cursor}))
                    .unwrap();
                encoded.push_str(part["data"].as_str().unwrap());
                if part["done"] == true {
                    break;
                }
            }
            let result: Value = serde_json::from_str(&encoded).unwrap();
            if op == "get" {
                assert_eq!(result["body"], text);
            } else {
                assert_eq!(result[0]["body"], text);
                assert_eq!(result[1]["body"], "last");
            }
            assert!(db.pending_chunks.is_empty());
        }
        db.call(&sandbox, "all", &query).unwrap();
        db.call(&sandbox, "close", &json!({"id":id})).unwrap();
        assert!(db.pending_chunks.is_empty());
    }

    #[test]
    fn chunked_sqlite_all_delivers_large_results_and_cleans_up_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let sandbox = Sandbox::new(dir.path()).unwrap();
        let mut dbs = Databases::new();
        let db_id = dbs
            .call(&sandbox, "open", &json!({ "path": ":memory:" }))
            .unwrap()
            .as_u64()
            .unwrap();
        dbs.call(
            &sandbox,
            "exec",
            &json!({ "id": db_id, "sql": "CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT);" }),
        )
        .unwrap();
        let payload = "x".repeat(4096);
        for i in 0..1200 {
            dbs.call(
                &sandbox,
                "run",
                &json!({
                    "id": db_id,
                    "sql": "INSERT INTO items (id, body) VALUES (?, ?)",
                    "args": [i, payload],
                }),
            )
            .unwrap();
        }
        let first = dbs
            .call(
                &sandbox,
                "all",
                &json!({ "id": db_id, "sql": "SELECT id, body FROM items ORDER BY id" }),
            )
            .unwrap();
        assert_eq!(first["__chunked"], json!(true));
        let cursor_id = first["cursorId"].as_u64().unwrap();
        let mut all_rows = first["rows"].as_array().unwrap().clone();
        loop {
            let next = dbs
                .call(
                    &sandbox,
                    "chunk_next",
                    &json!({ "id": db_id, "cursorId": cursor_id }),
                )
                .unwrap();
            all_rows.extend(next["rows"].as_array().unwrap().iter().cloned());
            if next["done"] == json!(true) {
                break;
            }
        }
        assert_eq!(all_rows.len(), 1200);
        assert!(dbs.pending_chunks.is_empty());
    }
}
