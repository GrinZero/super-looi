//! One-way, additive copies. Documents is user-writable, including the folders
//! created by this app. Only the private staging directory is ours to clean up.
use super::{
    KEY_MARKER, ROOTS, contains_private_key, denied, directory, public_file, regular_file, resolve,
    source_dir, visit,
};
use rustix::fs::{
    AtFlags, CWD, Dir, FileType, Mode, OFlags, RenameFlags, mkdirat, open, renameat_with, statat,
};
use std::{
    fs::File,
    io::{self, Read, Write},
    os::unix::fs::FileExt,
    path::{Path, PathBuf},
};
use tempfile::TempDir;

pub(super) struct Snapshot {
    _dir: TempDir,
    pub path: PathBuf,
}

fn snapshot(mut file: File, name: &str) -> io::Result<Option<Snapshot>> {
    let dir = tempfile::tempdir()?;
    let path = dir.path().join(name);
    let mut output = File::create_new(&path)?;
    // Scan beyond the preview as well. Keep enough overlap for a PEM
    // label split between two reads, without buffering the entire export.
    let mut chunk = [0; 64 * 1024];
    let mut carry = 0;
    loop {
        let read = file.read(&mut chunk[carry..])?;
        if read == 0 {
            break;
        }
        let end = carry + read;
        if contains_private_key(&chunk[..end]) {
            return Ok(None);
        }
        output.write_all(&chunk[carry..end])?;
        carry = (KEY_MARKER.len() - 1).min(end);
        chunk.copy_within(end - carry..end, 0);
    }
    drop(output);
    // Check the bytes that will actually leave the app, even if the source
    // changed between opening it and copying it.
    if public_file(&File::open(dir.path())?, name)?.is_none() {
        return Ok(None);
    }
    Ok(Some(Snapshot { _dir: dir, path }))
}

pub(super) fn prepare_share(data: &Path, path: &str) -> io::Result<Snapshot> {
    let file = resolve(data, path)?;
    snapshot(file, path.rsplit('/').next().ok_or_else(denied)?)?.ok_or_else(denied)
}

fn item_type(dir: &File, name: &str) -> io::Result<Option<FileType>> {
    match statat(dir, name, AtFlags::SYMLINK_NOFOLLOW) {
        Ok(stat) => Ok(Some(FileType::from_raw_mode(stat.st_mode))),
        Err(rustix::io::Errno::NOENT) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

// A numbered sibling that exists in the source needs its own destination,
// regardless of traversal order or whether the contents happen to match.
fn next_version(
    source_parent: Option<&File>,
    stem: &str,
    extension: &str,
    version: &mut u32,
) -> io::Result<String> {
    loop {
        *version += 1;
        let candidate = format!("{stem} ({version}){extension}");
        if let Some(parent) = source_parent
            && item_type(parent, &candidate)?.is_some()
        {
            continue;
        }
        return Ok(candidate);
    }
}

fn ensure_directory(dir: &File, name: &str, source_parent: Option<&File>) -> io::Result<File> {
    let mut candidate = name.to_owned();
    let mut version = 1;
    loop {
        match mkdirat(dir, candidate.as_str(), Mode::RWXU) {
            Ok(()) => return directory(dir, &candidate),
            Err(rustix::io::Errno::EXIST) => {
                if item_type(dir, &candidate)? != Some(FileType::RegularFile) {
                    return directory(dir, &candidate);
                }
                candidate = next_version(source_parent, name, "", &mut version)?;
            }
            Err(e) => return Err(e.into()),
        }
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

// A user may delete the original (or any older version) in Files. Check
// numbered siblings beyond the first gap before creating another copy.
fn has_later_copy(
    parent: &File,
    source_parent: &File,
    (stem, extension): (&str, &str),
    version: u32,
    source: &File,
) -> io::Result<bool> {
    for entry in Dir::read_from(parent)? {
        let entry = entry?;
        let Ok(other) = entry.file_name().to_str() else {
            continue;
        };
        let number = other
            .strip_prefix(stem)
            .and_then(|s| s.strip_prefix(" ("))
            .and_then(|s| s.strip_suffix(extension))
            .and_then(|s| s.strip_suffix(')'))
            .filter(|s| !s.starts_with(['0', '+']))
            .and_then(|s| s.parse::<u32>().ok());
        if number.is_some_and(|n| n > version)
            && entry.file_type() == FileType::RegularFile
            && item_type(source_parent, other)?.is_none()
            && identical(source, &regular_file(parent, other)?)?
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn publish(dir: &File, mut source_parent: File, relative: &str, source: File) -> io::Result<()> {
    let mut parent = dir.try_clone()?;
    let mut parts = relative.split('/');
    let name = parts.next_back().ok_or_else(denied)?;
    for part in parts {
        parent = ensure_directory(&parent, part, Some(&source_parent))?;
        source_parent = directory(&source_parent, part)?;
    }

    // Keep modified copies and names the user placed here. Never overwrite
    // even if Files creates an item after our check and before publication.
    let (stem, extension) = name.rfind('.').map_or((name, ""), |i| name.split_at(i));
    let mut candidate = name.to_owned();
    let mut version = 1;
    loop {
        match item_type(&parent, &candidate)? {
            None => break,
            Some(FileType::Directory) => (),
            Some(FileType::RegularFile) => {
                if identical(&source, &regular_file(&parent, &candidate)?)? {
                    return Ok(());
                }
            }
            _ => return Err(denied()),
        }
        candidate = next_version(Some(&source_parent), stem, extension, &mut version)?;
    }
    if has_later_copy(&parent, &source_parent, (stem, extension), version, &source)? {
        return Ok(());
    }
    let Some(staged) = snapshot(source, name)? else {
        return Ok(());
    };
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
        let destination = ensure_directory(&documents, folder, None)?;
        visit(data, root, |path, source| {
            publish(
                &destination,
                source_dir(data, root)?,
                &path[root.len() + 1..],
                source,
            )
        })?;
    }
    Ok(())
}
