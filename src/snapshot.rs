//! Best-effort full-file ACP diffs. Never reconstruct whole files from preview hunks.
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

pub struct Snapshot {
    root: PathBuf,
    path: PathBuf,
    text: Option<String>,
}

impl Snapshot {
    pub fn capture(root: &Path, path: &Path) -> Option<Self> {
        let relative = path.strip_prefix(root).ok()?;
        if relative.components().any(|part| {
            let name = part.as_os_str().to_string_lossy();
            name == ".." || name == ".git" || name == ".env" || name.starts_with(".env.")
        }) {
            return None;
        }
        let text = match read(root, relative) {
            Ok(text) => Some(text),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => None,
            Err(_) => return None,
        };
        Some(Self {
            root: root.into(),
            path: path.into(),
            text,
        })
    }

    pub fn diff(self, name: &str, target: Option<&Path>) -> Option<Value> {
        // V4A patches can span several paths. A delete has no surviving target.
        if !matches!(name, "patch_edit" | "file_delete") && Some(self.path.as_path()) != target {
            return None;
        }
        let after = Self::capture(&self.root, &self.path)?.text;
        if self.text == after || (after.is_none() && !matches!(name, "file_delete" | "patch_edit"))
        {
            return None;
        }
        let mut diff = json!({"type":"diff","path":self.path,"newText":after.unwrap_or_default()});
        if let Some(old) = self.text {
            diff["oldText"] = Value::String(old);
        }
        Some(diff)
    }
}

fn read(root: &Path, relative: &Path) -> std::io::Result<String> {
    read_bounded(root, relative, 256 * 1024)
}

pub(crate) fn read_bounded(root: &Path, relative: &Path, limit: u64) -> std::io::Result<String> {
    use rustix::fs::{Mode, OFlags, openat};
    use std::{
        fs::File,
        io::{Error, ErrorKind, Read},
    };
    // A path may be replaced while a tool runs. Enforce containment at open,
    // not by checking canonicalize() before a separate filesystem read.
    let mut file = File::open(root)?;
    let mut parts = relative.components().peekable();
    while let Some(part) = parts.next() {
        let mut flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NONBLOCK | OFlags::NOFOLLOW;
        if parts.peek().is_some() {
            flags |= OFlags::DIRECTORY;
        }
        file = File::from(openat(&file, part.as_os_str(), flags, Mode::empty())?);
    }
    let meta = file.metadata()?;
    if !meta.is_file() || meta.len() > limit {
        return Err(Error::from(ErrorKind::InvalidData));
    }
    let mut text = String::new();
    file.take(limit + 1).read_to_string(&mut text)?;
    if text.len() as u64 > limit || text.contains('\0') {
        return Err(Error::from(ErrorKind::InvalidData));
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, os::unix::fs::symlink};

    #[test]
    fn only_changed_in_project_text_gets_a_diff() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        let path = root.join("file");
        fs::write(&path, "before\n").unwrap();
        let before = Snapshot::capture(root, &path).unwrap();
        fs::write(&path, "after\n").unwrap();
        let diff = before.diff("file_edit_hashline", Some(&path)).unwrap();
        assert_eq!(diff["oldText"], "before\n");
        assert_eq!(diff["newText"], "after\n");
        assert!(
            Snapshot::capture(root, &path)
                .unwrap()
                .diff("file_write", Some(&path))
                .is_none()
        );
        symlink(&path, root.join("link")).unwrap();
        for file in ["link", "../other", ".env", ".git/config"] {
            assert!(Snapshot::capture(root, &root.join(file)).is_none());
        }
    }
}
