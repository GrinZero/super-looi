use crate::sandbox::Sandbox;
use rusqlite::{
    Connection, params_from_iter,
    types::{Value as SqlValue, ValueRef},
};
use serde_json::{Value, json};
use std::collections::HashMap;

// JSON escaping a fragment for transport can double its byte length.
const CHUNK_BYTES: usize = 1024 * 1024;
const MAX_RESULT_BYTES: usize = 64 * 1024 * 1024;
const MAX_RESULT_ROWS: usize = 50_000;

struct PendingResult {
    json: String,
    offset: usize,
}

impl PendingResult {
    fn next(&mut self) -> Value {
        let end = self.json.floor_char_boundary(self.offset + CHUNK_BYTES);
        let fragment = self.json[self.offset..end].to_owned();
        self.offset = end;
        Value::String(fragment)
    }
}

pub struct Databases {
    // DatabaseSync drains the entire result before allowing another statement.
    pending: HashMap<u64, PendingResult>,
    next: u64,
    connections: HashMap<u64, Connection>,
}
impl Databases {
    pub fn new() -> Self {
        Self {
            next: 0,
            pending: HashMap::new(),
            connections: HashMap::new(),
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
        if op == "chunk_next" {
            let result = self
                .pending
                .get_mut(&id)
                .ok_or("ERR_INVALID_STATE: missing SQLite result")?;
            let data = result.next();
            let done = result.offset == result.json.len();
            if done {
                self.pending.remove(&id);
            }
            return Ok(json!({ "data": data, "done": done }));
        }
        self.pending.remove(&id);
        if op == "chunk_close" {
            return Ok(Value::Null);
        }
        if op == "close" {
            self.connections.remove(&id);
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
        let _clear_progress = ClearProgress(conn);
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
        let mut results = Vec::new();
        let mut size = if op == "get" { 0 } else { 2 };
        for row in rows {
            let row = row.map_err(|e| e.to_string())?;
            size += row.to_string().len() + usize::from(!results.is_empty());
            if results.len() >= MAX_RESULT_ROWS || size > MAX_RESULT_BYTES {
                return Err("ENOBUFS: SQLite result limit".into());
            }
            results.push(row);
            if op == "get" {
                break;
            }
        }
        let result = if op == "get" {
            results.into_iter().next().unwrap_or(Value::Null)
        } else {
            Value::Array(results)
        };
        if size <= CHUNK_BYTES {
            return Ok(result);
        }
        // A string is unambiguous: get normally returns an object/null and all an array.
        // Splitting the encoded result also handles a single oversized TEXT or BLOB.
        let mut pending = PendingResult {
            json: result.to_string(),
            offset: 0,
        };
        let first = pending.next();
        self.pending.insert(id, pending);
        Ok(first)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chunks_preserve_utf8_and_release_the_result() {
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
            let first = db.call(&sandbox, op, &query).unwrap();
            let mut encoded = first.as_str().unwrap().to_owned();
            loop {
                let part = db.call(&sandbox, "chunk_next", &json!({"id":id})).unwrap();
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
            assert!(db.pending.is_empty());
        }
        db.call(&sandbox, "all", &query).unwrap();
        db.call(&sandbox, "close", &json!({"id":id})).unwrap();
        assert!(db.pending.is_empty());
    }
}
