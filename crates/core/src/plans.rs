use serde_json::Value;
use std::path::{Path, PathBuf};

pub fn plan_path(state: &Value) -> Option<PathBuf> {
    let dir = Path::new(state["session_dir"].as_str()?);
    let mut candidates = state["flags"].as_array()?.iter().filter_map(|flag| {
        let path = Path::new(flag["path"].as_str()?);
        if flag["mode"] != "included" || !path.is_absolute() || path.parent()? != dir {
            return None;
        }
        let name = path.file_name()?.to_str()?;
        if name != "plan.md" {
            name.strip_prefix("plan-")?
                .strip_suffix(".md")?
                .parse::<u32>()
                .ok()?;
        }
        Some(path)
    });
    let path = candidates.next()?;
    candidates.next().is_none().then(|| path.to_owned())
}
