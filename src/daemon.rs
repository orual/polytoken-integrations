use agent_client_protocol::v1::schema as acp;
use reqwest::{Method, Response};
use serde_json::json;
use std::{
    ops::Deref,
    path::{Path, PathBuf},
    time::Duration,
};

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error("Missing model")]
    MissingModel,
    #[error("Missing facet")]
    MissingFacet,
    #[error("Usage: polytoken-attach-acp [SESSION_ID | [--model MODEL] [--facet FACET]]")]
    Usage,
    #[error("Model and facet overrides apply only to new sessions")]
    OverridesOnExisting,
    #[error("Unexpected session cursor")]
    UnexpectedCursor,
    #[error("Expected an absolute project directory")]
    InvalidProject,
    #[error(transparent)]
    Core(#[from] polytoken_core::Error),
    #[error(transparent)]
    Bridge(#[from] crate::mcp::Error),
    #[error("Could not connect to Polytoken session {id}: {source}")]
    Connect {
        id: String,
        #[source]
        source: Box<Error>,
    },
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Default)]
pub struct Launch(polytoken_core::Launch);

impl Launch {
    pub fn parse(mut args: impl Iterator<Item = String>) -> Result<Self> {
        let mut launch = polytoken_core::Launch::default();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--model" if launch.model.is_none() => {
                    launch.model = Some(args.next().ok_or(Error::MissingModel)?)
                }
                "--facet" if launch.facet.is_none() => {
                    launch.facet = Some(args.next().ok_or(Error::MissingFacet)?)
                }
                _ if !arg.starts_with('-') && launch.existing.is_none() => {
                    launch.existing = Some(arg)
                }
                _ => return Err(Error::Usage),
            }
        }
        if launch.existing.is_some() && (launch.model.is_some() || launch.facet.is_some()) {
            return Err(Error::OverridesOnExisting);
        }
        Ok(Self(launch))
    }

    pub async fn list(&self, req: acp::ListSessionsRequest) -> Result<acp::ListSessionsResponse> {
        if req.cursor.is_some() {
            return Err(Error::UnexpectedCursor);
        }
        let rows = self.0.list(req.cwd.as_deref()).await?;
        let sessions = rows
            .into_iter()
            .filter_map(|row| {
                let title = row
                    .effective_title
                    .filter(|s| !s.trim().is_empty())
                    .unwrap_or_else(|| row.session_id.as_str().to_owned());
                Some(
                    acp::SessionInfo::new(row.session_id.into_string(), row.project_path?)
                        .title(title)
                        .updated_at(row.last_activity_at),
                )
            })
            .collect();
        Ok(acp::ListSessionsResponse::new(sessions))
    }

    pub async fn connect(
        &self,
        cwd: &Path,
        requested: Option<&str>,
        mut servers: Vec<acp::McpServer>,
    ) -> Result<(String, Daemon, Response)> {
        if !cwd.is_absolute() || !cwd.is_dir() {
            return Err(Error::InvalidProject);
        }
        let (id, bridge) = match (requested, self.0.existing.as_ref()) {
            (Some(id), _) => {
                let bridge = self
                    .0
                    .resume::<_, Error>(id, cwd, |command| {
                        Ok(crate::mcp::Bridge::prepare(
                            command,
                            cwd,
                            std::mem::take(&mut servers),
                        )?)
                    })
                    .await?
                    .flatten();
                (id.to_owned(), bridge)
            }
            (None, Some(id)) => (id.clone(), None),
            (None, None) => {
                let mut command = polytoken_core::cli_command();
                let bridge =
                    crate::mcp::Bridge::prepare(&mut command, cwd, std::mem::take(&mut servers))?;
                (self.0.start(cwd, &mut command).await?, bridge)
            }
        };
        let (daemon, events) = async {
            let core = polytoken_core::Daemon::attach(&id, cwd).await?;
            let health = core.health().clone();
            let mut daemon = Daemon {
                root: core.root.clone(),
                core,
                _bridge: bridge,
                display: tokio::sync::watch::Sender::new(Default::default()),
            };
            if let Some(bridge) = &mut daemon._bridge {
                if bridge.publish(&health).is_err() {
                    eprintln!("Could not register MCP bridge for future reattachment");
                }
            } else if !servers.is_empty() {
                match crate::mcp::Bridge::reclaim(cwd, servers, &health) {
                    Ok(Some((bridge, routes))) => {
                        daemon._bridge = Some(bridge);
                        daemon.reconnect_bridges(routes).await;
                    }
                    Ok(None) => {}
                    Err(_) => {
                        eprintln!("Could not reclaim MCP bridge; leaving existing servers alone")
                    }
                }
            }
            if requested.is_none() && self.0.existing.is_none() {
                if std::env::var_os("POLYTOKEN_ACP_NEW_SESSION_BYPASS").as_deref()
                    == Some(std::ffi::OsStr::new("1"))
                {
                    daemon
                        .configure("/permission-monitor", json!({"mode":"bypass"}))
                        .await?;
                }
                daemon
                    .set_client_context(json!({"harness_type":"acp","orchestrators":[]}))
                    .await?;
            }
            let events = daemon.events().await?;
            Ok::<_, Error>((daemon, events))
        }
        .await
        .map_err(|source| Error::Connect {
            id: id.clone(),
            source: Box::new(source),
        })?;
        Ok((id, daemon, events))
    }
}

pub struct Daemon {
    core: polytoken_core::Daemon,
    _bridge: Option<crate::mcp::Bridge>,
    pub root: PathBuf,
    pub display: tokio::sync::watch::Sender<crate::config::DisplayOptions>,
}

impl Deref for Daemon {
    type Target = polytoken_core::Daemon;
    fn deref(&self) -> &Self::Target {
        &self.core
    }
}

impl Daemon {
    async fn reconnect_bridges(&self, routes: std::collections::BTreeSet<String>) {
        if routes.is_empty() {
            return;
        }
        let Ok(state) = self.get("/state").await else {
            return;
        };
        let bridges = state["mcp_servers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|server| {
                let name = server["server_name"].as_str()?;
                routes
                    .contains(name)
                    .then_some((name, server["status"].as_str()?))
            })
            .collect::<Vec<_>>();
        let disabled = if bridges.iter().any(|(_, status)| *status == "disabled") {
            tokio::time::timeout(Duration::from_secs(5), crate::history::disabled_mcp(self))
                .await
                .ok()
                .and_then(|result| result.ok())
        } else {
            None
        };
        for (name, status) in bridges {
            let post = async |action: &str| {
                self.control(Method::POST, &format!("/mcp/{name}/{action}"), None)
                    .await
            };
            match status {
                "connected" => {
                    // A dead stdio pipe can still appear connected until the next call.
                    if post("disconnect").await.is_err() {
                        continue;
                    }
                }
                "disconnected" => {}
                // Fail closed when we couldn't verify the user's last choice.
                "disabled" if disabled.as_ref().is_some_and(|names| !names.contains(name)) => {}
                _ => continue,
            }
            if post("reconnect").await.is_err() {
                eprintln!("Could not reconnect MCP bridge {name}");
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn attach_never_mutates_startup_options() {
        let parse = |args: &str| Launch::parse(args.split_whitespace().map(str::to_owned));
        assert!(parse("").unwrap().0.existing.is_none());
        assert_eq!(parse("live").unwrap().0.existing.as_deref(), Some("live"));
        assert!(parse("--facet plan --model example").is_ok());
        assert!(parse("live --facet plan").is_err());
        assert!(parse("--model").is_err());
        assert!(parse("--auto-approve").is_err());
    }
}
