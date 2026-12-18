use serde::Serialize;
use std::path::{Component, Path, PathBuf};

#[cfg(feature = "arborium")]
mod paths;

#[derive(Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS))]
pub struct ShellWrite {
    pub path: String,
    pub additions: Vec<String>,
}

// Recognize whole commands only. Never expand a shell word, consult a referenced
// script or patch on disk, or interpret output as a command.
pub fn shell_writes(
    project: &Path,
    cwd: Option<&Path>,
    command: &str,
    stderr: &str,
) -> Vec<ShellWrite> {
    let mut writes = Vec::new();
    let command = command.trim_matches([' ', '\t', '\n']);
    if command.contains(['\0', '\r']) {
        return writes;
    }
    if let Some(write) = nix_lock(project, command, stderr) {
        return vec![write];
    }
    let files = match literal_writes(command) {
        Some(files) => files,
        #[cfg(feature = "arborium")]
        None => paths::possible_targets(command)
            .into_iter()
            .map(|path| (path, Vec::new()))
            .collect(),
        #[cfg(not(feature = "arborium"))]
        None => return writes,
    };
    for (name, lines) in files {
        let path = Path::new(name);
        let target = if path.is_absolute() {
            path.to_owned()
        } else if let Some(dir) = cwd {
            dir.join(path)
        } else {
            continue;
        };
        if !target.is_absolute()
            || !target.starts_with(project)
            || target.components().any(|part| part == Component::ParentDir)
        {
            continue;
        }
        let path: PathBuf = target.components().collect();
        if let Some(path) = path.to_str() {
            writes.push(ShellWrite {
                path: path.to_owned(),
                additions: lines.into_iter().map(str::to_owned).collect(),
            });
        }
    }
    writes
}

// Nix reports the absolute destination and both sides of an update. Match
// only newly locked revisions, not the outgoing rev or neighbouring metadata.
fn nix_lock(project: &Path, command: &str, stderr: &str) -> Option<ShellWrite> {
    let args = command.strip_prefix("nix flake ")?;
    if !matches!(args.split(' ').next()?, "lock" | "update")
        || !args
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b" -_./:+".contains(&b))
        || args
            .split(' ')
            .any(|arg| matches!(arg, "--no-write-lock-file" | "--dry-run"))
    {
        return None;
    }
    let mut lines = stderr.lines();
    let path = lines.find_map(|line| {
        line.strip_prefix("warning: updating lock file \"")?
            .strip_suffix("\":")
    })?;
    let target = Path::new(path);
    if !target.is_absolute()
        || !target.starts_with(project)
        || !target.ends_with("flake.lock")
        || target.components().any(|part| part == Component::ParentDir)
    {
        return None;
    }
    let mut additions = Vec::new();
    while let Some(line) = lines.next() {
        let reference = if line.starts_with("• Added input '") {
            lines.next().and_then(|s| s.strip_prefix("    '"))
        } else if line.starts_with("• Updated input '") {
            lines.next();
            lines.next().and_then(|s| s.strip_prefix("  → '"))
        } else {
            continue;
        };
        let Some((reference, _)) = reference.and_then(|s| s.split_once('\'')) else {
            continue;
        };
        let rev = reference.split('?').next()?.rsplit('/').next()?;
        if rev.len() == 40 && rev.bytes().all(|b| b.is_ascii_hexdigit()) {
            additions.push(format!("        \"rev\": \"{rev}\","));
        }
    }
    (!additions.is_empty()).then(|| ShellWrite {
        path: path.to_owned(),
        additions,
    })
}

fn destination(value: &str) -> Option<&str> {
    let value = value.trim_matches([' ', '\t']);
    let path = if let Some(path) = value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
        if path.contains('\'') {
            return None;
        }
        path
    } else if let Some(path) = value.strip_prefix('"').and_then(|v| v.strip_suffix('"')) {
        if path.contains(['$', '`', '\\', '"']) {
            return None;
        }
        path
    } else {
        if !value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._/-+".contains(&b))
        {
            return None;
        }
        value
    };
    (!path.is_empty() && !path.contains('\n')).then_some(path)
}

fn redirect(value: &str) -> Option<&str> {
    let value = value.trim_start_matches([' ', '\t']);
    destination(
        value
            .strip_prefix(">>")
            .or_else(|| value.strip_prefix('>'))?,
    )
}

type Writes<'a> = Vec<(&'a str, Vec<&'a str>)>;

fn literal_writes(command: &str) -> Option<Writes<'_>> {
    if let Some((header, body)) = command.split_once('\n') {
        let (prefix, rest) = header.split_once("<<")?;
        let rest = rest.trim_start_matches([' ', '\t']);
        let quote = rest.chars().next()?;
        if !matches!(quote, '\'' | '"') {
            return None;
        }
        let (end, suffix) = rest[1..].split_once(quote)?;
        if end.is_empty() || !end.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
            return None;
        }
        let (body, last) = body.rsplit_once('\n')?;
        if last != end || body.lines().any(|line| line == end) {
            return None;
        }
        let prefix = prefix.trim_end_matches([' ', '\t']);
        let suffix = suffix.trim_matches([' ', '\t']);
        let path = match (prefix, suffix) {
            ("apply_patch", "") => return patch(body),
            ("git apply" | "git apply -", "") => return unified(body),
            ("cat", _) => redirect(suffix)?,
            (_, "") => redirect(prefix.strip_prefix("cat")?)?,
            _ => return None,
        };
        return Some(vec![(path, body.lines().collect())]);
    }
    let (literal, rest) = if let Some(rest) = command.strip_prefix("echo '") {
        let (literal, rest) = rest.split_once('\'')?;
        if literal.starts_with('-') || literal.contains('\\') {
            return None;
        }
        (literal, rest)
    } else {
        command.strip_prefix("printf '%s\\n' '")?.split_once('\'')?
    };
    Some(vec![(redirect(rest)?, vec![literal])])
}

fn patch(body: &str) -> Option<Writes<'_>> {
    let body = body
        .strip_prefix("*** Begin Patch\n")?
        .strip_suffix("\n*** End Patch")?;
    let mut files = Writes::new();
    for line in body.lines() {
        if let Some(path) = line
            .strip_prefix("*** Add File: ")
            .or_else(|| line.strip_prefix("*** Update File: "))
        {
            files.push((path, Vec::new()));
        } else if let Some(added) = line.strip_prefix('+') {
            files.last_mut()?.1.push(added);
        } else if !line.starts_with([' ', '-', '@']) && !line.is_empty() {
            return None;
        }
    }
    files.retain(|(_, lines)| !lines.is_empty());
    Some(files)
}

// Default git apply strips one leading path component. Only accept a single
// textual patch with standard a/ and b/ headers, never --check or --reverse.
fn unified(body: &str) -> Option<Writes<'_>> {
    let mut lines = body.lines();
    let old = lines.find(|line| line.starts_with("--- "))?;
    let path = lines.next()?.strip_prefix("+++ b/")?;
    if (old != "--- /dev/null" && old.strip_prefix("--- a/")? != path)
        || path.starts_with('/')
        || path.contains('\t')
        || !lines.next()?.starts_with("@@ ")
    {
        return None;
    }
    let mut added = Vec::new();
    for line in lines {
        if line.starts_with("--- ") || line.starts_with("diff ") {
            return None;
        }
        if let Some(text) = line.strip_prefix('+') {
            added.push(text);
        }
    }
    (!added.is_empty()).then(|| vec![(path, added)])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_literal_writes_inside_the_project() {
        let root = Path::new("/work");
        let infer = |cmd| shell_writes(root, Some(Path::new("/work/src")), cmd, "");
        let files = infer("cat > 'a file' <<'EOF'\n$name\n$(example)\nEOF");
        assert_eq!(files[0].path, "/work/src/a file");
        assert_eq!(files[0].additions, ["$name", "$(example)"]);
        assert_eq!(
            infer("cat <<\"END\" >> b\nsecond\nEND")[0].additions,
            ["second"]
        );
        assert_eq!(
            infer("printf '%s\\n' 'literal' >> ./b")[0].path,
            "/work/src/b"
        );
        assert_eq!(infer("echo 'value' > b")[0].additions, ["value"]);
        assert!(shell_writes(root, None, "echo 'value' > b", "").is_empty());
        for cmd in [
            "cat > x <<EOF\n$variable\nEOF",
            "cat > x <<'EOF'\nvalue\nEOF\necho 'ignored'\nEOF",
            "cat > x <<'EOF'\nvalue",
            "echo 'value' > \"$target\"",
            "echo 'value' > ../../outside",
            "echo 'value' > /worktree/a",
            "echo 'value' > a && true",
            "git apply --check <<'EOF'\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-a\n+b\nEOF",
        ] {
            assert!(infer(cmd).is_empty(), "{cmd}");
        }
    }

    #[test]
    fn patches_only_credit_added_lines() {
        let root = Path::new("/work");
        let files = shell_writes(
            root,
            Some(root),
            "apply_patch <<'END'\n*** Begin Patch\n*** Update File: a\n@@\n context\n-old\n+new\n*** Add File: b\n+other\n*** End Patch\nEND",
            "",
        );
        assert_eq!(files.len(), 2);
        assert_eq!(files[0].additions, ["new"]);
        assert_eq!(files[1].path, "/work/b");
        let files = shell_writes(
            root,
            Some(root),
            "git apply - <<'EOF'\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\nEOF",
            "",
        );
        assert_eq!(files[0].path, "/work/x");
        assert_eq!(files[0].additions, ["new"]);
    }

    #[test]
    fn nix_lock_uses_only_incoming_revisions() {
        let root = Path::new("/work");
        let old = "a".repeat(40);
        let new = "b".repeat(40);
        let log = format!(
            "warning: updating lock file \"/work/flake.lock\":\n• Updated input 'a':\n    'github:user/repo/{old}'\n  → 'github:user/repo/{new}?narHash=x'\n• Removed input 'old':\n    'github:user/repo/{old}'"
        );
        let files = shell_writes(root, Some(root), "nix flake lock --update-input a", &log);
        assert_eq!(files[0].path, "/work/flake.lock");
        assert_eq!(files[0].additions, [format!("        \"rev\": \"{new}\",")]);
        assert!(shell_writes(root, Some(root), "nix flake lock --dry-run", &log).is_empty());
        assert!(shell_writes(root, Some(root), "cat log", &log).is_empty());
    }
}
