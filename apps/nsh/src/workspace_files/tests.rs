use super::*;
use std::{fs, os::unix::fs::symlink};

#[test]
fn both_roots_share_the_same_visibility_and_snapshot_rules() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let files = data.join("node-compat/files");
    let docs = data.join("Documents");
    fs::create_dir(&docs)?;
    for path in ["workspace/notes/report.md", "home/exports/report.md"] {
        let source = files.join(path);
        fs::create_dir_all(source.parent().unwrap())?;
        fs::write(source, "你好")?;
    }
    let private = [
        "home/agent/session.json",
        "workspace/.looi-plugin-tools/run",
        "workspace/schedules/id/prompt.md",
        "workspace/.env",
        "workspace/db.SQLITE3-wal",
        "workspace/keys/backup.txt",
        "workspace/APIKey.json",
        "workspace/Private Key.txt",
        "workspace/myVaultBackup",
        "workspace/accessToken.txt",
        "workspace/voice-models/words.txt",
        "workspace/foo.ONNX",
        "home/exports/vault/a",
        "home/exports/credentials.json",
        "home/exports/key.pem",
        "home/exports/shadow.db-shm",
        "home/exports/trace.sqlite.bak",
    ];
    for path in private {
        let source = files.join(path);
        fs::create_dir_all(source.parent().unwrap())?;
        fs::write(source, "private")?;
        assert!(mirror::prepare_share(data, &format!("/{path}")).is_err());
    }
    fs::write(files.join("workspace/data.txt"), b"SQLite format 3\0other")?;
    fs::write(files.join("workspace/bundle"), b"GGUF1234")?;
    fs::write(
        files.join("workspace/keyfile"),
        b"-----BEGIN OPENSSH PRIVATE KEY-----",
    )?;
    fs::hard_link(
        files.join("home/agent/session.json"),
        files.join("workspace/alias"),
    )?;
    symlink(files.join("home/agent"), files.join("workspace/dir"))?;
    symlink("notes/report.md", files.join("workspace/link"))?;
    for path in [
        "/workspace/dir/session.json",
        "/workspace/link",
        "/workspace/alias",
        "/workspace/../home/agent/session.json",
        "/home/exports//report.md",
        "/workspace/notes\\report.md",
        "/workspace/notes",
        "/workspace/data.txt",
        "/workspace/bundle",
        "/workspace/keyfile",
        "/workspace/.env",
    ] {
        assert!(resolve(data, path).is_err(), "{path}");
    }
    let listed = list(data)?;
    assert_eq!(listed.entries.len(), 2);
    for entry in listed.entries {
        assert_eq!(
            preview(resolve(data, &entry.virtual_path)?)?.content,
            "你好"
        );
    }
    mirror::sync(data, &docs)?;
    assert_eq!(fs::read_dir(docs.join("Workspace"))?.count(), 1);
    assert_eq!(fs::read_dir(docs.join("Exports"))?.count(), 1);
    assert_eq!(fs::read_to_string(docs.join("Exports/report.md"))?, "你好");
    let snapshot = mirror::prepare_share(data, "/workspace/notes/report.md")?;
    fs::write(files.join("workspace/notes/report.md"), "changed")?;
    let staged = snapshot.path.clone();
    assert_eq!(fs::read_to_string(&staged)?, "你好");
    drop(snapshot);
    assert!(!staged.exists());
    Ok(())
}

#[test]
fn refuses_redirected_roots_and_mirror_components() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let files = data.join("node-compat/files");
    let docs = data.join("Documents");
    let private = data.join("private");
    fs::create_dir_all(&files)?;
    fs::create_dir(&private)?;
    fs::write(private.join("note.txt"), "private")?;
    symlink(&private, files.join("workspace"))?;
    assert!(list(data).is_err());
    assert!(resolve(data, "/workspace/note.txt").is_err());
    fs::remove_file(files.join("workspace"))?;
    fs::create_dir_all(files.join("workspace/notes"))?;
    fs::write(files.join("workspace/notes/note.txt"), "public")?;
    fs::create_dir_all(docs.join("Workspace"))?;
    symlink(&private, docs.join("Workspace/notes"))?;
    assert!(mirror::sync(data, &docs).is_err());
    fs::remove_file(docs.join("Workspace/notes"))?;
    fs::create_dir(docs.join("Workspace/notes"))?;
    symlink(
        private.join("note.txt"),
        docs.join("Workspace/notes/note.txt"),
    )?;
    assert!(mirror::sync(data, &docs).is_err());
    assert_eq!(fs::read_to_string(private.join("note.txt"))?, "private");
    Ok(())
}

#[test]
fn refresh_preserves_user_files_modifications_and_deleted_sources() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let root = data.join("node-compat/files/workspace");
    let docs = data.join("Documents");
    let dest = docs.join("Workspace");
    fs::create_dir_all(&root)?;
    fs::create_dir_all(&dest)?;
    fs::write(dest.join("personal"), "mine")?;
    fs::write(root.join("a.txt"), "one")?;
    mirror::sync(data, &docs)?;
    fs::write(dest.join("a.txt"), "two")?;
    mirror::sync(data, &docs)?;
    mirror::sync(data, &docs)?;
    fs::remove_file(dest.join("a.txt"))?;
    mirror::sync(data, &docs)?;
    assert!(!dest.join("a.txt").exists());
    fs::write(dest.join("a.txt"), "two")?;
    fs::remove_file(root.join("a.txt"))?;
    mirror::sync(data, &docs)?;
    assert_eq!(fs::read_dir(&dest)?.count(), 3);
    assert_eq!(fs::read_to_string(dest.join("personal"))?, "mine");
    assert_eq!(fs::read_to_string(dest.join("a.txt"))?, "two");
    assert_eq!(fs::read_to_string(dest.join("a (2).txt"))?, "one");
    Ok(())
}

#[test]
fn preview_truncates_at_utf8_boundary_and_detects_binary() -> io::Result<()> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join("input");
    let text = "a".repeat(PREVIEW_BYTES - 1);
    fs::write(&path, format!("{text}界"))?;
    let shown = preview(File::open(&path)?)?;
    assert_eq!(shown.content, text);
    assert!(shown.truncated);
    for binary in [b"a\0b", b"\xff\xff\xff"] {
        fs::write(&path, binary)?;
        let shown = preview(File::open(&path)?)?;
        assert!(shown.binary && shown.content.is_empty());
    }
    Ok(())
}

#[test]
fn mirrors_around_file_directory_collisions() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let root = data.join("node-compat/files/workspace");
    let docs = data.join("Documents");
    let dest = docs.join("Workspace");
    fs::create_dir_all(root.join("notes"))?;
    fs::create_dir_all(dest.join("a.txt"))?;
    fs::write(dest.join("notes"), "mine")?;
    fs::write(root.join("notes/report"), "report")?;
    fs::write(root.join("a.txt"), "one")?;
    mirror::sync(data, &docs)?;
    mirror::sync(data, &docs)?;
    assert!(dest.join("a.txt").is_dir());
    assert_eq!(fs::read_to_string(dest.join("a (2).txt"))?, "one");
    assert_eq!(fs::read_to_string(dest.join("notes"))?, "mine");
    assert_eq!(fs::read_to_string(dest.join("notes (2)/report"))?, "report");
    Ok(())
}

#[test]
fn numbered_source_names_are_reserved_for_their_own_files_and_directories() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let root = data.join("node-compat/files/workspace");
    let docs = data.join("Documents");
    let dest = docs.join("Workspace");
    fs::create_dir_all(root.join("notes"))?;
    fs::create_dir_all(root.join("notes (2)"))?;
    fs::create_dir_all(dest.join("notes (2)"))?;
    fs::write(dest.join("notes"), "mine")?;
    fs::write(root.join("notes/report"), "first")?;
    fs::write(root.join("notes (2)/other"), "second")?;
    fs::write(root.join("a.txt"), "same")?;
    fs::write(root.join("a (2).txt"), "same")?;
    fs::write(dest.join("a (2).txt"), "same")?;

    mirror::sync(data, &docs)?;
    assert_eq!(fs::read_to_string(dest.join("a.txt"))?, "same");
    assert_eq!(fs::read_to_string(dest.join("notes (3)/report"))?, "first");
    assert_eq!(fs::read_to_string(dest.join("notes (2)/other"))?, "second");
    assert!(!dest.join("notes (2)/report").exists());

    fs::write(dest.join("a.txt"), "mine")?;
    mirror::sync(data, &docs)?;
    mirror::sync(data, &docs)?;
    assert_eq!(fs::read_to_string(dest.join("a.txt"))?, "mine");
    assert_eq!(fs::read_to_string(dest.join("a (3).txt"))?, "same");
    assert_eq!(fs::read_dir(dest)?.count(), 6);
    Ok(())
}

#[test]
fn ordinary_key_mentions_are_visible_but_pem_blocks_cannot_leave_the_app() -> io::Result<()> {
    let temp = tempfile::tempdir()?;
    let data = temp.path();
    let root = data.join("node-compat/files/workspace");
    fs::create_dir_all(&root)?;
    let path = root.join("manual.txt");
    let guest = "/workspace/manual.txt";
    let manual = format!("{}Read the PRIVATE KEY section.", "a".repeat(5000));
    fs::write(&path, &manual)?;
    assert_eq!(list(data)?.entries.len(), 1);
    assert_eq!(preview(resolve(data, guest)?)?.content, manual);
    let snapshot = mirror::prepare_share(data, guest)?;
    assert_eq!(fs::read_to_string(&snapshot.path)?, manual);

    let pem = "-----BEGIN RSA PRIVATE KEY-----";
    fs::write(&path, format!("{manual}\n{pem}"))?;
    assert!(list(data)?.entries.is_empty());
    assert!(resolve(data, guest).is_err());
    fs::write(&path, format!("{}\n{pem}", "a".repeat(65515)))?;
    assert!(mirror::prepare_share(data, guest).is_err());
    let docs = data.join("Documents");
    fs::create_dir(&docs)?;
    fs::create_dir(root.join("notes"))?;
    fs::write(root.join("notes/report"), "public")?;
    mirror::sync(data, &docs)?;
    assert!(!docs.join("Workspace/manual.txt").exists());
    assert_eq!(
        fs::read_to_string(docs.join("Workspace/notes/report"))?,
        "public"
    );
    Ok(())
}
