use std::path::{Path, PathBuf};

use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;

use crate::{Daemon, Error, Launch, Result, cli_command, credential};

#[derive(Clone, Debug, Deserialize, Eq, Hash, PartialEq)]
#[serde(transparent)]
pub struct SessionId(pub String);

impl SessionId {
    pub fn as_str(&self) -> &str {
        &self.0
    }

    pub fn into_string(self) -> String {
        self.0
    }
}

#[derive(Debug, Deserialize)]
pub struct Summary {
    pub session_id: SessionId,
    pub project_path: Option<PathBuf>,
    pub effective_title: Option<String>,
    pub last_activity_at: String,
    pub has_metadata: bool,
    pub is_live: bool,
    #[serde(default)]
    pub starred: bool,
}

impl Summary {
    fn matches(&self, root: Option<&Path>, pinned: Option<&str>) -> bool {
        self.has_metadata
            && pinned.is_none_or(|id| id == self.session_id.as_str())
            && self.project_path.as_deref().is_some_and(|path| {
                path.is_absolute()
                    && path.is_dir()
                    && root.is_none_or(|root| path.canonicalize().is_ok_and(|p| p == root))
            })
    }
}

impl Launch {
    pub async fn list(&self, cwd: Option<&Path>) -> Result<Vec<Summary>> {
        let root = cwd.map(Path::canonicalize).transpose()?;
        let output = cli_command()
            .args(["sessions", "--all", "--format", "json"])
            .output()
            .await
            .map_err(Error::RunCli)?;
        if !output.status.success() {
            return Err(Error::Discover(output.status));
        }
        let mut rows: Vec<Summary> = parse_list(&output.stdout, "history")?;
        rows.retain(|row| row.matches(root.as_deref(), self.existing.as_deref()));
        Ok(rows)
    }
}

#[derive(Deserialize)]
pub struct LiveSession {
    pub session_id: SessionId,
    project_path: PathBuf,
    credential_file_path: Option<PathBuf>,
    port: Option<u16>,
}

impl LiveSession {
    pub async fn list() -> Result<Vec<Self>> {
        let output = cli_command()
            .args(["sessions", "--format", "json"])
            .output()
            .await
            .map_err(Error::RunCli)?;
        if !output.status.success() {
            return Err(Error::List(output.status));
        }
        parse_list(&output.stdout, "live")
    }

    pub async fn connect(&self, cwd: &Path) -> Result<Daemon> {
        if !cwd.is_absolute() {
            return Err(Error::ProjectMismatch);
        }
        let root = cwd.canonicalize()?;
        if root != self.project_path.canonicalize()? {
            return Err(Error::ProjectMismatch);
        }
        let mut daemon = Daemon {
            root,
            client: Daemon::client_builder().build()?,
            port: self.port.ok_or(Error::MissingPort)?,
            token: credential(
                self.credential_file_path
                    .as_deref()
                    .ok_or(Error::MissingCredential)?,
            )?,
            health: Value::Null,
        };
        let health = daemon.get("/health").await?;
        if health["session_id"] != self.session_id.as_str() {
            return Err(Error::SessionMismatch);
        }
        daemon.health = health;
        Ok(daemon)
    }
}

fn parse_list<T: DeserializeOwned>(data: &[u8], kind: &str) -> Result<Vec<T>> {
    let rows: Vec<Value> = serde_json::from_slice(data)?;
    Ok(rows
        .into_iter()
        .enumerate()
        .filter_map(|(index, row)| match serde_json::from_value(row) {
            Ok(row) => Some(row),
            Err(_) => {
                eprintln!("warning: skipping invalid {kind} session row at index {index}");
                None
            }
        })
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn history_rows_are_isolated_and_matching_stays_strict() {
        let dir = tempfile::tempdir().expect("temporary project exists");
        let rows = json!([
            {"session_id":"first", "project_path":dir.path(), "last_activity_at":"now", "has_metadata":true, "is_live":false},
            {"session_id":12, "project_path":dir.path(), "last_activity_at":"now", "has_metadata":true, "is_live":false},
            {"session_id":"second", "project_path":dir.path(), "last_activity_at":"later", "has_metadata":true, "is_live":true},
            {"session_id":"hidden", "project_path":dir.path(), "last_activity_at":"later", "has_metadata":false, "is_live":false}
        ]);
        let rows: Vec<Summary> =
            parse_list(&serde_json::to_vec(&rows).unwrap(), "history").unwrap();
        assert_eq!(rows.len(), 3);
        let root = dir.path().canonicalize().unwrap();
        assert!(rows[0].matches(Some(&root), Some("first")));
        assert!(!rows[0].matches(Some(&root), Some("second")));
        assert!(!rows[2].matches(Some(&root), None));
    }

    #[test]
    fn live_rows_are_isolated_and_top_level_errors_remain_errors() {
        let data = br#"[{"session_id":"a","project_path":"/a","port":1234}, {"session_id":"bad","project_path":"/b","port":"oops"}, {"session_id":"b","project_path":"/b"}]"#;
        let rows: Vec<LiveSession> = parse_list(data, "live").unwrap();
        assert_eq!(
            rows.iter()
                .map(|row| row.session_id.as_str())
                .collect::<Vec<_>>(),
            ["a", "b"]
        );
        assert!(parse_list::<LiveSession>(br#"{}"#, "live").is_err());
        assert!(parse_list::<LiveSession>(br#"["#, "live").is_err());
    }
}
