//! Import the Alpine home into a staged Debian guest. Keep the old guest intact.
use std::os::unix::fs::symlink;
use std::{fs, io, path::Path};

fn copy_tree(source: &Path, target: &Path) -> io::Result<()> {
    let info = fs::symlink_metadata(source)?;
    match fs::symlink_metadata(target) {
        Ok(existing) if !existing.is_dir() => fs::remove_file(target)?,
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    if info.is_dir() {
        fs::create_dir_all(target)?;
        for entry in fs::read_dir(source)? {
            let entry = entry?;
            copy_tree(&entry.path(), &target.join(entry.file_name()))?;
        }
        fs::set_permissions(target, info.permissions())?;
    } else if info.is_symlink() {
        symlink(fs::read_link(source)?, target)?;
    } else if info.is_file() {
        fs::copy(source, target)?;
    }
    Ok(())
}

pub(super) fn import(legacy: &Path, stage: &Path) -> Result<(), String> {
    if !legacy.join(".installed").is_file() {
        return Ok(());
    }
    #[cfg(target_os = "ios")]
    let (old, new) = (legacy.join("data"), stage.join("data"));
    #[cfg(target_os = "android")]
    let (old, new) = (legacy.to_owned(), stage.to_owned());

    for name in ["root", "usr/local/bin", "usr/local/lib/node_modules"] {
        let source = old.join(name);
        if source
            .try_exists()
            .map_err(|e| format!("linux.migrate.stat {name}: {e}"))?
        {
            copy_tree(&source, &new.join(name))
                .map_err(|e| format!("linux.migrate.copy {}: {e}", source.display()))?;
        }
    }
    #[cfg(target_os = "ios")]
    import_metadata(legacy, stage).map_err(|e| format!("linux.migrate.fakefs: {e}"))?;
    Ok(())
}

#[cfg(target_os = "ios")]
fn import_metadata(legacy: &Path, stage: &Path) -> rusqlite::Result<()> {
    let mut db = rusqlite::Connection::open(stage.join("meta.db"))?;
    db.execute(
        "ATTACH DATABASE ? AS legacy",
        [legacy.join("meta.db").to_string_lossy()],
    )?;
    let tx = db.transaction()?;
    // Negative inode IDs keep imported hardlink groups distinct until iSH
    // rebuilds the metadata against the newly extracted host filesystem.
    tx.execute_batch("
        CREATE TEMP TABLE imported AS SELECT path, inode FROM legacy.paths
          WHERE CAST(path AS TEXT) IN ('/root', '/usr/local/bin', '/usr/local/lib/node_modules')
             OR CAST(path AS TEXT) GLOB '/root/*'
             OR CAST(path AS TEXT) GLOB '/usr/local/bin/*'
             OR CAST(path AS TEXT) GLOB '/usr/local/lib/node_modules/*';
        INSERT INTO stats SELECT -inode, stat FROM legacy.stats WHERE inode IN (SELECT inode FROM imported);
        INSERT OR REPLACE INTO paths SELECT path, -inode FROM imported;
        UPDATE meta SET db_inode = -1;
    ")?;
    tx.commit()
}
