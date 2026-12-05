use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};

const SOURCES_LOCK: &[u8] = include_bytes!("../../native/linux/sources.lock.json");
const ROOTFS_BUILDER: &[u8] = include_bytes!("../../scripts/debian-rootfs.py");

const REQUIRED_GUEST_BINARIES: &[&str] = &["usr/bin/python3", "usr/bin/curl", "usr/bin/jq"];
const PRESERVED_SUBTREES: &[&str] = &["root", "home", "usr/local/bin"];

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum RootfsLayout {
    Direct,
    IshFakefs,
}

impl RootfsLayout {
    fn data_root(self, root: &Path) -> PathBuf {
        match self {
            Self::Direct => root.to_path_buf(),
            Self::IshFakefs => root.join("data"),
        }
    }
}

/// Deterministic stamp tied to the rootfs builder and package lockfile.
pub fn expected_stamp() -> String {
    let mut hasher = Sha256::new();
    hasher.update(ROOTFS_BUILDER);
    hasher.update(SOURCES_LOCK);
    let digest = hasher.finalize();
    let short_hex: String = digest[..8].iter().map(|b| format!("{b:02x}")).collect();
    format!("debian-13.8-arm64-{short_hex}")
}

/// Recovers from an interrupted atomic swap between `root` and `root.previous`.
pub fn recover_interrupted_swap(root: &Path) -> Result<(), String> {
    let backup = root.with_extension("previous");
    if !root.exists() && backup.exists() {
        std::fs::rename(&backup, root).map_err(|e| format!("Rootfs recovery failed: {e}"))?;
    } else if root.exists() && backup.exists() {
        let _ = std::fs::remove_dir_all(&backup);
    }
    Ok(())
}

/// Returns true if the guest rootfs is absent, from an older stamp, or missing core packages.
pub fn needs_install(root: &Path, layout: RootfsLayout, expected: &str) -> bool {
    let Ok(stamp) = std::fs::read_to_string(root.join(".installed")) else {
        return true;
    };
    if stamp.trim() != expected {
        return true;
    }
    if layout == RootfsLayout::IshFakefs && !root.join("meta.db").is_file() {
        return true;
    }
    let data_root = layout.data_root(root);
    REQUIRED_GUEST_BINARIES
        .iter()
        .any(|rel| std::fs::symlink_metadata(data_root.join(rel)).is_err())
}

/// Installs or upgrades the guest rootfs from `archive` while preserving user and plugin dirs.
pub fn install_or_upgrade(
    root: &Path,
    archive: &Path,
    layout: RootfsLayout,
    expected: &str,
) -> Result<(), String> {
    recover_interrupted_swap(root)?;
    let stage = root.with_extension("installing");
    if stage.exists() {
        std::fs::remove_dir_all(&stage).map_err(|e| e.to_string())?;
    }
    let result = (|| -> Result<(), String> {
        std::fs::create_dir_all(&stage).map_err(|e| e.to_string())?;
        let file = std::fs::File::open(archive).map_err(|e| e.to_string())?;
        tar::Archive::new(flate2::read::GzDecoder::new(file))
            .unpack(&stage)
            .map_err(|e| format!("Debian extraction failed: {e}"))?;

        let mut moved = Vec::new();
        if root.exists() {
            #[cfg(any(test, target_os = "ios"))]
            if layout == RootfsLayout::IshFakefs {
                merge_fakefs_meta_db(&root.join("meta.db"), &stage.join("meta.db"))?;
            }
            let old_data = layout.data_root(root);
            let new_data = layout.data_root(&stage);
            if let Err(err) = move_preserved_subtrees(&old_data, &new_data, &mut moved) {
                rollback_moves(&moved);
                return Err(err);
            }
        }

        if let Err(err) = std::fs::write(stage.join(".installed"), format!("{expected}\n")) {
            rollback_moves(&moved);
            return Err(err.to_string());
        }

        let backup = root.with_extension("previous");
        if backup.exists() {
            std::fs::remove_dir_all(&backup).map_err(|e| e.to_string())?;
        }
        let had_old = root.exists();
        if had_old {
            if let Err(err) = std::fs::rename(root, &backup) {
                rollback_moves(&moved);
                return Err(err.to_string());
            }
        }
        if let Err(err) = std::fs::rename(&stage, root) {
            if had_old && backup.exists() {
                let _ = std::fs::rename(&backup, root);
            }
            rollback_moves(&moved);
            return Err(err.to_string());
        }
        if backup.exists() {
            let _ = std::fs::remove_dir_all(&backup);
        }
        Ok(())
    })();

    if result.is_err() && stage.exists() {
        let _ = std::fs::remove_dir_all(&stage);
    }
    result
}

fn move_preserved_subtrees(
    old_data: &Path,
    new_data: &Path,
    moved: &mut Vec<(PathBuf, PathBuf)>,
) -> Result<(), String> {
    for rel in PRESERVED_SUBTREES {
        let src_dir = old_data.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&src_dir) else {
            continue;
        };
        if !meta.is_dir() {
            continue;
        }
        let dst_dir = new_data.join(rel);
        std::fs::create_dir_all(&dst_dir).map_err(|e| e.to_string())?;
        let entries = std::fs::read_dir(&src_dir).map_err(|e| e.to_string())?;
        for entry in entries {
            let entry = entry.map_err(|e| e.to_string())?;
            let src_child = entry.path();
            let dst_child = dst_dir.join(entry.file_name());
            if let Ok(dst_meta) = std::fs::symlink_metadata(&dst_child) {
                if dst_meta.is_dir() && !dst_meta.file_type().is_symlink() {
                    std::fs::remove_dir_all(&dst_child).map_err(|e| e.to_string())?;
                } else {
                    std::fs::remove_file(&dst_child).map_err(|e| e.to_string())?;
                }
            }
            std::fs::rename(&src_child, &dst_child).map_err(|e| e.to_string())?;
            moved.push((dst_child, src_child));
        }
    }
    Ok(())
}

fn rollback_moves(moved: &[(PathBuf, PathBuf)]) {
    for (dst, src) in moved.iter().rev() {
        if let Some(parent) = src.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::rename(dst, src);
    }
}

#[cfg(any(test, target_os = "ios"))]
fn is_preserved_guest_path(path: &[u8]) -> bool {
    [
        b"/root".as_slice(),
        b"/home".as_slice(),
        b"/usr/local/bin".as_slice(),
    ]
    .into_iter()
    .any(|prefix| {
        path == prefix
            || (path.len() > prefix.len() && path.starts_with(prefix) && path[prefix.len()] == b'/')
    })
}

#[cfg(any(test, target_os = "ios"))]
fn merge_fakefs_meta_db(old_meta: &Path, stage_meta: &Path) -> Result<(), String> {
    use rusqlite::{Connection, params};
    use std::collections::{HashMap, HashSet};

    if !old_meta.is_file() || !stage_meta.is_file() {
        return Ok(());
    }
    let old_conn = Connection::open(old_meta).map_err(|e| format!("Open old meta.db: {e}"))?;
    let preserved: Vec<(Vec<u8>, i64, Vec<u8>)> = {
        let mut stmt = old_conn
            .prepare(
                "SELECT p.path, p.inode, s.stat FROM paths p JOIN stats s ON s.inode = p.inode",
            )
            .map_err(|e| format!("Query old meta.db: {e}"))?;
        let rows = stmt
            .query_map([], |row| {
                Ok((
                    row.get::<_, Vec<u8>>(0)?,
                    row.get::<_, i64>(1)?,
                    row.get::<_, Vec<u8>>(2)?,
                ))
            })
            .map_err(|e| format!("Read old meta.db rows: {e}"))?;
        let mut out = Vec::new();
        for row in rows {
            let entry = row.map_err(|e| format!("Decode old meta.db row: {e}"))?;
            if is_preserved_guest_path(&entry.0) {
                out.push(entry);
            }
        }
        out
    };
    drop(old_conn);

    let mut stage_conn =
        Connection::open(stage_meta).map_err(|e| format!("Open staged meta.db: {e}"))?;
    let tx = stage_conn
        .transaction()
        .map_err(|e| format!("Begin staged meta.db tx: {e}"))?;
    let mut next_inode: i64 = tx
        .query_row("SELECT COALESCE(MAX(inode), 0) FROM stats", [], |r| {
            r.get(0)
        })
        .map_err(|e| format!("Query max inode: {e}"))?;
    let mut inode_map: HashMap<i64, i64> = HashMap::new();
    let mut inserted_stats: HashSet<i64> = HashSet::new();

    {
        let mut insert_stat = tx
            .prepare("INSERT INTO stats (inode, stat) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;
        let mut insert_path = tx
            .prepare("INSERT OR REPLACE INTO paths (path, inode) VALUES (?1, ?2)")
            .map_err(|e| e.to_string())?;

        for (path, old_inode, stat) in preserved {
            let new_inode = *inode_map.entry(old_inode).or_insert_with(|| {
                next_inode += 1;
                next_inode
            });
            if inserted_stats.insert(new_inode) {
                insert_stat
                    .execute(params![new_inode, stat])
                    .map_err(|e| format!("Insert preserved stat: {e}"))?;
            }
            insert_path
                .execute(params![path, new_inode])
                .map_err(|e| format!("Insert preserved path: {e}"))?;
        }
    }

    // Force iSH fakefs_rebuild to recompute host st_ino values on first mount.
    tx.execute("UPDATE meta SET db_inode = 0", [])
        .map_err(|e| format!("Reset db_inode: {e}"))?;
    tx.commit()
        .map_err(|e| format!("Commit staged meta.db: {e}"))?;
    stage_conn
        .execute_batch("PRAGMA wal_checkpoint(TRUNCATE);")
        .map_err(|e| format!("Checkpoint staged meta.db: {e}"))?;
    drop(stage_conn);

    for suffix in ["meta.db-wal", "meta.db-shm"] {
        let sidecar = stage_meta.with_file_name(suffix);
        if sidecar.exists() {
            let _ = std::fs::remove_file(sidecar);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use flate2::{Compression, write::GzEncoder};
    use rusqlite::{Connection, params};
    use tempfile::TempDir;

    fn write_archive(path: &Path, entries: &[(&str, &[u8])]) {
        let file = std::fs::File::create(path).unwrap();
        let enc = GzEncoder::new(file, Compression::default());
        let mut tar = tar::Builder::new(enc);
        for (name, body) in entries {
            let mut header = tar::Header::new_gnu();
            header.set_size(body.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            tar.append_data(&mut header, *name, *body).unwrap();
        }
        tar.into_inner().unwrap().finish().unwrap();
    }

    fn create_fakefs_db(db_path: &Path, db_inode: i64, rows: &[(&[u8], i64, &[u8])]) {
        let conn = Connection::open(db_path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode=WAL;
             CREATE TABLE meta (id integer unique default 0, db_inode integer);
             CREATE TABLE stats (inode integer primary key, stat blob);
             CREATE TABLE paths (path blob primary key, inode integer references stats(inode));
             CREATE INDEX inode_to_path on paths (inode, path);
             CREATE TABLE orphans (inode integer primary key);",
        )
        .unwrap();
        conn.execute("INSERT INTO meta (id, db_inode) VALUES (0, ?1)", [db_inode])
            .unwrap();
        for (p, ino, st) in rows {
            conn.execute(
                "INSERT OR IGNORE INTO stats (inode, stat) VALUES (?1, ?2)",
                params![*ino, *st],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO paths (path, inode) VALUES (?1, ?2)",
                params![*p, *ino],
            )
            .unwrap();
        }
    }

    #[test]
    fn stamp_is_deterministic_and_versioned() {
        let s1 = expected_stamp();
        let s2 = expected_stamp();
        assert_eq!(s1, s2);
        assert!(s1.starts_with("debian-13.8-arm64-"));
        assert_eq!(s1.len(), "debian-13.8-arm64-".len() + 16);
    }

    #[test]
    fn direct_layout_upgrade_preserves_user_data_and_skips_when_current() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("debian-linux");
        std::fs::create_dir_all(root.join("usr/bin")).unwrap();
        std::fs::create_dir_all(root.join("root/.codex")).unwrap();
        std::fs::create_dir_all(root.join("home/alice")).unwrap();
        std::fs::create_dir_all(root.join("usr/local/bin")).unwrap();
        std::fs::write(root.join(".installed"), "debian-13.8-arm64\n").unwrap();
        std::fs::write(root.join("root/.codex/auth.json"), "{\"tok\":\"keep\"}").unwrap();
        std::fs::write(root.join("home/alice/note.txt"), "hello").unwrap();
        std::fs::write(root.join("usr/local/bin/codex"), "bin").unwrap();

        let stamp = expected_stamp();
        assert!(needs_install(&root, RootfsLayout::Direct, &stamp));

        let archive = dir.path().join("rootfs.tar.gz");
        write_archive(
            &archive,
            &[
                ("usr/bin/python3", b"py3"),
                ("usr/bin/curl", b"curl"),
                ("usr/bin/jq", b"jq"),
                ("root/.bashrc", b"fresh-rc"),
                ("etc/os-release", b"debian13"),
            ],
        );

        install_or_upgrade(&root, &archive, RootfsLayout::Direct, &stamp).unwrap();
        assert!(!needs_install(&root, RootfsLayout::Direct, &stamp));
        assert_eq!(std::fs::read(root.join("usr/bin/python3")).unwrap(), b"py3");
        assert_eq!(
            std::fs::read_to_string(root.join("root/.codex/auth.json")).unwrap(),
            "{\"tok\":\"keep\"}"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("home/alice/note.txt")).unwrap(),
            "hello"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("usr/local/bin/codex")).unwrap(),
            "bin"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("root/.bashrc")).unwrap(),
            "fresh-rc"
        );
    }

    #[test]
    fn ish_fakefs_upgrade_merges_wal_meta_db_and_resets_db_inode() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("debian-linux");
        std::fs::create_dir_all(root.join("data/usr/bin")).unwrap();
        std::fs::create_dir_all(root.join("data/root/.codex")).unwrap();
        std::fs::create_dir_all(root.join("data/usr/local/bin")).unwrap();
        std::fs::write(root.join(".installed"), "debian-13.8-arm64\n").unwrap();
        std::fs::write(root.join("data/root/.codex/auth.json"), "secret").unwrap();
        std::fs::write(root.join("data/usr/local/bin/himalaya"), "him").unwrap();

        let old_db = root.join("meta.db");
        create_fakefs_db(
            &old_db,
            999,
            &[
                (b"/root", 10, b"stat-root"),
                (b"/root/.codex", 11, b"stat-codex-dir"),
                (b"/root/.codex/auth.json", 12, b"stat-auth"),
                (b"/usr/local/bin/himalaya", 13, b"stat-him"),
                (b"/usr/bin/old_only", 14, b"stat-old"),
            ],
        );

        let stage_seed = dir.path().join("seed");
        std::fs::create_dir_all(&stage_seed).unwrap();
        let seed_db = stage_seed.join("meta.db");
        create_fakefs_db(
            &seed_db,
            42,
            &[
                (b"/root", 1, b"new-root"),
                (b"/usr/bin/python3", 2, b"stat-py"),
                (b"/usr/bin/curl", 3, b"stat-curl"),
                (b"/usr/bin/jq", 4, b"stat-jq"),
            ],
        );
        let seed_db_bytes = std::fs::read(&seed_db).unwrap();

        let archive = dir.path().join("ios-rootfs.tar.gz");
        write_archive(
            &archive,
            &[
                ("meta.db", &seed_db_bytes),
                ("data/usr/bin/python3", b"py3"),
                ("data/usr/bin/curl", b"curl"),
                ("data/usr/bin/jq", b"jq"),
            ],
        );

        let stamp = expected_stamp();
        assert!(needs_install(&root, RootfsLayout::IshFakefs, &stamp));
        install_or_upgrade(&root, &archive, RootfsLayout::IshFakefs, &stamp).unwrap();
        assert!(!needs_install(&root, RootfsLayout::IshFakefs, &stamp));

        assert_eq!(
            std::fs::read(root.join("data/usr/bin/python3")).unwrap(),
            b"py3"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("data/root/.codex/auth.json")).unwrap(),
            "secret"
        );
        assert_eq!(
            std::fs::read_to_string(root.join("data/usr/local/bin/himalaya")).unwrap(),
            "him"
        );

        let conn = Connection::open(root.join("meta.db")).unwrap();
        let db_inode: i64 = conn
            .query_row("SELECT db_inode FROM meta", [], |r| r.get(0))
            .unwrap();
        assert_eq!(db_inode, 0);

        let auth_stat: Vec<u8> = conn
            .query_row(
                "SELECT s.stat FROM paths p JOIN stats s ON s.inode = p.inode WHERE p.path = ?1",
                [b"/root/.codex/auth.json".as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(auth_stat, b"stat-auth");

        let py_exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM paths WHERE path = ?1",
                [b"/usr/bin/python3".as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(py_exists, 1);

        let old_only: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM paths WHERE path = ?1",
                [b"/usr/bin/old_only".as_slice()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(old_only, 0);
    }

    #[test]
    fn recover_interrupted_swap_restores_previous_root() {
        let dir = TempDir::new().unwrap();
        let root = dir.path().join("debian-linux");
        let backup = root.with_extension("previous");
        std::fs::create_dir_all(&backup).unwrap();
        std::fs::write(backup.join("marker"), "ok").unwrap();

        recover_interrupted_swap(&root).unwrap();
        assert!(root.exists());
        assert!(!backup.exists());
        assert_eq!(std::fs::read_to_string(root.join("marker")).unwrap(), "ok");
    }
}
