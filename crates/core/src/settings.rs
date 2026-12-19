use serde::Serialize;
use serde_json::{Value, json};

use crate::Daemon;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Daemon(#[from] crate::Error),
    #[error("Unsupported daemon protocol")]
    UnsupportedProtocol,
    #[error("Daemon catalog changed while reading session configuration")]
    CatalogChanged,
    #[error("Cannot preserve model request options: assignments unavailable")]
    AssignmentsUnavailable,
    #[error("Cannot preserve model request option: invalid key")]
    InvalidRequestOptionKey,
    #[error("Cannot preserve model request option {key}")]
    InvalidRequestOption { key: String },
    #[error("Unknown or unavailable configuration option")]
    UnavailableOption,
    #[error("Invalid configuration choice")]
    InvalidChoice,
    #[error("Missing active model")]
    MissingActiveModel,
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Setting {
    Model,
    Facet,
    Reasoning,
    Permission,
}

impl std::str::FromStr for Setting {
    type Err = Error;

    fn from_str(name: &str) -> Result<Self> {
        match name {
            "model" => Ok(Self::Model),
            "facet" => Ok(Self::Facet),
            "reasoning" => Ok(Self::Reasoning),
            "permission" => Ok(Self::Permission),
            _ => Err(Error::UnavailableOption),
        }
    }
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "SettingChoice"))]
pub struct Choice {
    value: String,
    label: String,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "SettingSelection"))]
pub struct Selection {
    value: String,
    options: Vec<Choice>,
}

#[derive(Debug, Default, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(optional_fields))]
pub struct Settings {
    #[serde(skip_serializing_if = "Option::is_none")]
    model: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    facet: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reasoning: Option<Selection>,
    #[serde(skip_serializing_if = "Option::is_none")]
    permission: Option<Selection>,
}

pub struct Snapshot {
    pub sync: Value,
    pub catalog: Value,
}

impl Snapshot {
    pub async fn read(daemon: &Daemon) -> Result<Self> {
        for _ in 0..3 {
            let mut sync = daemon.get("/sync").await?;
            let catalog = daemon.get("/daemon-state").await?;
            if sync["version"] != 1 || catalog["version"] != 1 {
                return Err(Error::UnsupportedProtocol);
            }
            if sync["daemon_epoch"].is_string()
                && sync["catalog_revision"].is_string()
                && sync["daemon_epoch"] == catalog["daemon_epoch"]
                && sync["catalog_revision"] == catalog["catalog_revision"]
            {
                let state = daemon.get("/state").await?;
                // After a rewind, /sync can still describe the discarded model selection.
                // Keep the model, effort and explicit options together for subsequent edits.
                let selections = &mut sync["selections"];
                if let Some(active) = state["active_facet"].as_str() {
                    selections["facet"] = json!(active);
                }
                if let Some(model) = state["active_model"].as_str() {
                    selections["model"] = json!(model);
                    if let Some(effort) = state.get("active_reasoning_effort") {
                        selections["effort"] = effort.clone();
                    }
                    if let Some(assignments) = state["model_options"].get("assignments") {
                        selections["request_options"]["assignments"] = assignments.clone();
                    }
                }
                return Ok(Self { sync, catalog });
            }
        }
        Err(Error::CatalogChanged)
    }

    pub fn qualified_model(sync: &Value, model: &str) -> Result<String> {
        let assignments = sync["selections"]["request_options"]["assignments"]
            .as_object()
            .ok_or(Error::AssignmentsUnavailable)?;
        if assignments.is_empty() {
            return Ok(model.to_owned());
        }
        let mut pairs = Vec::new();
        for (key, value) in assignments {
            let valid_key = !key.is_empty()
                && key
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
            if !valid_key {
                return Err(Error::InvalidRequestOptionKey);
            }
            let raw = match value {
                Value::Bool(b) => b.to_string(),
                Value::String(s) => s.clone(),
                _ => return Err(Error::InvalidRequestOption { key: key.clone() }),
            };
            if raw.is_empty()
                || !raw
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || b"_-".contains(&c))
            {
                return Err(Error::InvalidRequestOption { key: key.clone() });
            }
            pairs.push(format!("{key}={raw}"));
        }
        pairs.sort();
        Ok(format!("{model}[{}]", pairs.join(",")))
    }

    fn selections(&self, permission: &Value) -> Settings {
        let mut settings = Settings::default();
        for (key, field, target) in [
            ("model", "models", &mut settings.model),
            ("facet", "facets", &mut settings.facet),
        ] {
            let Some(current) = self.sync["selections"][key]
                .as_str()
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            let mut options = Vec::new();
            if let Some(entries) = self.catalog[field].as_array() {
                for entry in entries {
                    let Some(value) = entry["name"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    if options.iter().any(|choice: &Choice| choice.value == value) {
                        continue;
                    }
                    let label = entry["label"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(value);
                    options.push(Choice {
                        value: value.into(),
                        label: label.into(),
                    });
                }
            }
            if !options.iter().any(|choice| choice.value == current) {
                options.push(Choice {
                    value: current.into(),
                    label: current.into(),
                });
            }
            *target = Some(Selection {
                value: current.into(),
                options,
            });
        }
        if let Some(model) = &settings.model
            && let Some(entry) = self.catalog["models"]
                .as_array()
                .and_then(|entries| entries.iter().find(|entry| entry["name"] == model.value))
        {
            let capability = &entry["reasoning_capability"];
            if capability["type"] == "effort" {
                let mut options = Vec::new();
                if let Some(levels) = capability["levels"].as_array() {
                    for level in levels
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        if !options.iter().any(|choice: &Choice| choice.value == level) {
                            options.push(Choice {
                                value: level.into(),
                                label: level.into(),
                            });
                        }
                    }
                }
                let current = self.sync["selections"]["effort"]
                    .as_str()
                    .or_else(|| capability["default_level"].as_str());
                if let Some(current) =
                    current.filter(|c| options.iter().any(|choice| choice.value == *c))
                {
                    settings.reasoning = Some(Selection {
                        value: current.into(),
                        options,
                    });
                }
            }
        }
        if let Some(current) = permission["monitor"]["type"].as_str() {
            let choices = [
                ("standard", "Standard"),
                ("autonomous", "Autonomous"),
                ("bypass", "Bypass"),
                ("bypass_plus", "Bypass plus"),
            ];
            if choices.iter().any(|(value, _)| *value == current) {
                settings.permission = Some(Selection {
                    value: current.into(),
                    options: choices
                        .into_iter()
                        .map(|(value, label)| Choice {
                            value: value.into(),
                            label: label.into(),
                        })
                        .collect(),
                });
            }
        }
        settings
    }

    fn mutation(
        &self,
        permission: &Value,
        name: Setting,
        value: &str,
    ) -> Result<Option<(&'static str, Value)>> {
        let settings = self.selections(permission);
        let selection = match name {
            Setting::Model => settings.model,
            Setting::Facet => settings.facet,
            Setting::Reasoning => settings.reasoning,
            Setting::Permission => settings.permission,
        }
        .ok_or(Error::UnavailableOption)?;
        if !selection.options.iter().any(|choice| choice.value == value) {
            return Err(Error::InvalidChoice);
        }
        if selection.value == value {
            return Ok(None);
        }
        match name {
            Setting::Facet => Ok(Some(("/facet", json!({"facet": value})))),
            Setting::Permission => Ok(Some(("/permission-monitor", json!({"mode": value})))),
            Setting::Model => {
                let model = Self::qualified_model(&self.sync, value)?;
                Ok(Some(("/model", json!({"model": model}))))
            }
            Setting::Reasoning => {
                let current = self.sync["selections"]["model"]
                    .as_str()
                    .ok_or(Error::MissingActiveModel)?;
                let model = Self::qualified_model(&self.sync, current)?;
                Ok(Some((
                    "/model",
                    json!({"model": model, "reasoning_effort": value}),
                )))
            }
        }
    }
}

pub async fn get(daemon: &Daemon) -> Result<Settings> {
    let snapshot = Snapshot::read(daemon).await?;
    let permission = daemon.get("/permission-monitor").await?;
    Ok(snapshot.selections(&permission))
}

pub async fn set(daemon: &Daemon, name: Setting, value: &str) -> Result<()> {
    let snapshot = Snapshot::read(daemon).await?;
    let permission = if name == Setting::Permission {
        daemon.get("/permission-monitor").await?
    } else {
        Value::Null
    };
    if let Some((path, body)) = snapshot.mutation(&permission, name, value)? {
        daemon.configure(path, body).await?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> Snapshot {
        Snapshot {
            sync: json!({"selections":{"model":"alpha","facet":"execute","effort":"medium","request_options":{"assignments":{"enabled":true}}}}),
            catalog: json!({"models":[
                {"name":"alpha","label":"Alpha","reasoning_capability":{"type":"effort","levels":["low","medium","high"],"default_level":"medium"}},
                {"name":"beta","reasoning_capability":{"type":"no_reasoning"}}
            ],"facets":[{"name":"execute"},{"name":"plan"}]}),
        }
    }

    #[test]
    fn settings_wire_and_validated_mutations() {
        let snapshot = snapshot();
        let permission = json!({"monitor":{"type":"standard"}});
        let settings =
            serde_json::to_value(snapshot.selections(&permission)).expect("settings serialize");
        assert_eq!(settings["model"]["value"], "alpha");
        assert_eq!(
            settings["model"]["options"][0],
            json!({"value":"alpha","label":"Alpha"})
        );
        assert_eq!(settings["facet"]["value"], "execute");
        assert_eq!(settings["reasoning"]["value"], "medium");
        assert_eq!(settings["permission"]["value"], "standard");
        assert_eq!(
            settings["permission"]["options"]
                .as_array()
                .expect("permission choices")
                .len(),
            4
        );
        assert_eq!(
            snapshot
                .mutation(&permission, Setting::Model, "beta")
                .expect("model change"),
            Some(("/model", json!({"model":"beta[enabled=true]"})))
        );
        assert_eq!(
            snapshot
                .mutation(&permission, Setting::Reasoning, "high")
                .expect("effort change"),
            Some((
                "/model",
                json!({"model":"alpha[enabled=true]","reasoning_effort":"high"})
            ))
        );
        assert_eq!(
            snapshot
                .mutation(&permission, Setting::Facet, "plan")
                .expect("facet change"),
            Some(("/facet", json!({"facet":"plan"})))
        );
        assert_eq!(
            snapshot
                .mutation(&permission, Setting::Permission, "bypass")
                .expect("permission change"),
            Some(("/permission-monitor", json!({"mode":"bypass"})))
        );
        assert!(
            snapshot
                .mutation(&permission, Setting::Permission, "standard")
                .expect("unchanged")
                .is_none()
        );
        assert!(
            snapshot
                .mutation(&permission, Setting::Permission, "invalid")
                .is_err()
        );
        assert!(
            snapshot
                .mutation(&permission, Setting::Reasoning, "invalid")
                .is_err()
        );
        assert!(matches!(
            "unknown".parse::<Setting>(),
            Err(Error::UnavailableOption)
        ));
    }

    #[test]
    fn missing_capabilities_and_unrepresentable_assignments() {
        let mut snapshot = snapshot();
        snapshot.sync["selections"]["model"] = json!("beta");
        let settings =
            serde_json::to_value(snapshot.selections(&json!({}))).expect("settings serialize");
        assert!(settings.get("reasoning").is_none());
        assert!(settings.get("permission").is_none());
        assert!(
            snapshot
                .mutation(&json!({}), Setting::Reasoning, "high")
                .is_err()
        );
        snapshot.sync["selections"]["request_options"] = Value::Null;
        assert!(
            snapshot
                .mutation(&json!({}), Setting::Model, "alpha")
                .is_err()
        );
        snapshot.sync["selections"]["request_options"] =
            json!({"assignments":{"tier":"bad,value"}});
        assert!(
            snapshot
                .mutation(&json!({}), Setting::Model, "alpha")
                .is_err()
        );
    }

    #[test]
    fn invalid_request_options_do_not_disclose_values_or_invalid_keys() {
        let sync =
            json!({"selections":{"request_options":{"assignments":{"tier":"secret,value"}}}});
        let err = Snapshot::qualified_model(&sync, "alpha").expect_err("invalid value");
        assert!(matches!(err, Error::InvalidRequestOption { .. }));
        assert!(!err.to_string().contains("secret"));

        let sync = json!({"selections":{"request_options":{"assignments":{"secret/key":true}}}});
        let err = Snapshot::qualified_model(&sync, "alpha").expect_err("invalid key");
        assert!(matches!(err, Error::InvalidRequestOptionKey));
        assert!(!err.to_string().contains("secret"));
    }

    #[tokio::test]
    async fn daemon_requests_only_change_permissions_when_explicitly_selected() {
        use std::io::{BufRead, BufReader, Read, Write};
        use std::net::TcpListener;
        use std::path::PathBuf;

        let listener = TcpListener::bind("127.0.0.1:0").expect("local listener");
        let port = listener.local_addr().expect("listener address").port();
        let server = std::thread::spawn(move || {
            let mut requests = Vec::new();
            for _ in 0..13 {
                let (stream, _) = listener.accept().expect("client connection");
                let mut reader = BufReader::new(stream);
                let mut first = String::new();
                reader.read_line(&mut first).expect("request line");
                let mut length = 0;
                loop {
                    let mut line = String::new();
                    reader.read_line(&mut line).expect("request header");
                    if line == "\r\n" {
                        break;
                    }
                    if let Some(value) = line.to_ascii_lowercase().strip_prefix("content-length:") {
                        length = value.trim().parse().expect("content length");
                    }
                }
                let mut body = vec![0; length];
                reader.read_exact(&mut body).expect("request body");
                let path = first.split_whitespace().nth(1).expect("request path");
                let response = match path {
                    "/sync" => json!({"version":1,"daemon_epoch":"epoch","catalog_revision":"1","selections":{"model":"alpha","facet":"execute","request_options":{"assignments":{}}}}),
                    "/daemon-state" => json!({"version":1,"daemon_epoch":"epoch","catalog_revision":"1","models":[{"name":"alpha"},{"name":"beta"}],"facets":[{"name":"execute"}]}),
                    "/state" => json!({"active_facet":"execute"}),
                    "/permission-monitor" => json!({"monitor":{"type":"standard"}}),
                    "/model" => json!({}),
                    _ => panic!("unexpected request path: {path}"),
                }.to_string();
                requests.push((first, body));
                write!(reader.get_mut(), "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", response.len(), response).expect("HTTP response");
            }
            requests
        });
        let daemon = Daemon {
            root: PathBuf::from("/"),
            client: reqwest::Client::builder()
                .no_proxy()
                .build()
                .expect("HTTP client"),
            port,
            token: "test-token".into(),
            health: Value::Null,
        };
        let settings = get(&daemon).await.expect("read settings");
        assert_eq!(
            serde_json::to_value(settings).expect("serialized settings")["permission"]["value"],
            "standard"
        );
        set(&daemon, Setting::Model, "beta")
            .await
            .expect("set model");
        set(&daemon, Setting::Permission, "bypass")
            .await
            .expect("set permission");
        let requests = server.join().expect("server thread");
        let posts: Vec<_> = requests
            .iter()
            .filter(|(line, _)| line.starts_with("POST "))
            .collect();
        assert_eq!(posts.len(), 2);
        assert!(posts[0].0.starts_with("POST /model "));
        assert_eq!(
            serde_json::from_slice::<Value>(&posts[0].1).expect("model body"),
            json!({"model":"beta"})
        );
        assert!(posts[1].0.starts_with("POST /permission-monitor "));
        assert_eq!(
            serde_json::from_slice::<Value>(&posts[1].1).expect("permission body"),
            json!({"mode":"bypass"})
        );
    }
}
