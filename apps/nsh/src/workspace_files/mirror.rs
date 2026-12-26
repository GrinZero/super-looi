//! One-way, additive copies. Documents is user-writable, including the folders
//! created by this app. Only the private staging directory is ours to clean up.
use super::{ROOTS, denied, directory, public_file, regular_file, resolve, visit};
use rustix::fs::{CWD, Mode, OFlags, RenameFlags, mkdirat, open, renameat_with};
use std::{
    fs::File,
    io,
    os::unix::fs::FileExt,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

pub(super) struct Snapshot {
    _dir: TempDir,
    pub path: PathBuf,
}

fn snapshot(mut file: File, name: &str) -> io::Result<Snapshot> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join(name);
    let mut output = File::create_new(&path)?;
    io::copy(&mut file, &mut output)?;
    drop(output);
    // Check the bytes that will actually leave the app, even if the source
    // changed between opening it and copying it.
    public_file(&File::open(dir.path())?, name)?.ok_or_else(denied)?;
    Ok(Snapshot { _dir: dir, path })
}

pub(super) fn prepare_share(data: &Path, path: &str) -> io::Result<Snapshot> {
    let file = resolve(data, path)?;
    snapshot(file, path.rsplit('/').next().ok_or_else(denied)?)
}

fn ensure_directory(dir: &File, name: &str) -> io::Result<File> {
    match mkdirat(dir, name, Mode::RWXU) {
        Ok(()) | Err(rustix::io::Errno::EXIST) => directory(dir, name),
        Err(e) => Err(e.into()),
    }
}

fn identical(source: &File, existing: &File) -> io::Result<bool> {
    let len = source.metadata()?.len();
    if existing.metadata()?.len() != len {
        return Ok(false);
    }
    let mut offset = 0;
    let mut left = [0; 16384];
    let mut right = [0; 16384];
    while offset < len {
        let size = (len - offset).min(left.len() as u64) as usize;
        source.read_exact_at(&mut left[..size], offset)?;
        existing.read_exact_at(&mut right[..size], offset)?;
        if left[..size] != right[..size] {
            return Ok(false);
        }
        offset += size as u64;
    }
    Ok(true)
}

fn publish(dir: &File, relative: &str, source: File) -> io::Result<()> {
    let mut parent = dir.try_clone()?;
    let mut parts = relative.split('/');
    let name = parts.next_back().ok_or_else(denied)?;
    for part in parts {
        parent = ensure_directory(&parent, part)?;
    }

    // Keep modified copies and names the user placed here. Never overwrite
    // even if Files creates an item after our check and before publication.
    let mut candidate = name.to_owned();
    let mut version = 1;
    loop {
        match regular_file(&parent, &candidate) {
            Ok(existing) if identical(&source, &existing)? => return Ok(()),
            Ok(_) => {
                version += 1;
                candidate = match name.rsplit_once('.') {
                    Some((stem, ext)) => format!("{stem} ({version}).{ext}"),
                    None => format!("{name} ({version})"),
                };
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => break,
            Err(e) => return Err(e),
        }
    }
    let staged = snapshot(source, name)?;
    renameat_with(
        CWD,
        &staged.path,
        &parent,
        candidate.as_str(),
        RenameFlags::NOREPLACE,
    )?;
    Ok(())
}

pub(super) fn sync(data: &Path, docs: &Path) -> io::Result<()> {
    let flags = OFlags::RDONLY | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW;
    let documents = File::from(open(docs, flags, Mode::empty())?);
    for (root, folder) in ROOTS {
        let destination = ensure_directory(&documents, folder)?;
        visit(data, root, |path, source| {
            publish(&destination, &path[root.len() + 1..], source)
        })?;
    }
    Ok(())
}
