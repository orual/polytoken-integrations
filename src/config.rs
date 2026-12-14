//! ACP selectors backed by the daemon's authoritative session and catalog.
//!
//! `/model` replaces, rather than merges, explicit request options. Preserve
//! them in its qualified selector, or refuse the change if they cannot be
//! represented safely. `/facet` must go through the daemon so its transition
//! rules and any facet-owned model changes remain authoritative.

use agent_client_protocol::v1::schema::{
    SessionConfigKind, SessionConfigOption, SessionConfigOptionCategory as Category,
    SessionConfigOptionValue, SessionConfigSelectOption, SessionConfigSelectOptions,
    SetSessionConfigOptionRequest,
};
use anyhow::{Context, Result, bail, ensure};
use serde_json::{Value, json};

const MODE: &str = "mode";
const MODEL: &str = "model";
const EFFORT: &str = "thought_level";

// Facets can select a model and effort is a mutation of the current model.
pub fn changes_model(id: &str) -> bool {
    matches!(id, MODEL | MODE | EFFORT)
}

// Each local selector's wire values, labels and validation share one definition.
macro_rules! display_options {
    ($($field:ident: $ty:ident, $label:literal, $description:literal, {
        $($(#[$attr:meta])* $variant:ident => $id:literal, $name:literal;)+
    })+) => {
        $(
            #[derive(Clone, Copy, Default, PartialEq, Eq)]
            pub enum $ty { $($(#[$attr])* $variant,)+ }
        )+
        #[derive(Clone, Copy, Default, PartialEq, Eq)]
        pub struct DisplayOptions { $(pub $field: $ty,)+ }

        impl DisplayOptions {
            fn append(self, options: &mut Vec<SessionConfigOption>) {
                $(
                    let current = match self.$field { $($ty::$variant => $id,)+ };
                    let choices = vec![$(SessionConfigSelectOption::new($id, $name)),+];
                    options.push(SessionConfigOption::select(stringify!($field), $label, current, choices)
                        .description($description));
                )+
            }

            fn change(request: &SetSessionConfigOptionRequest) -> Result<Option<impl FnOnce(&mut Self)>> {
                let id = request.config_id.0.as_ref();
                if !matches!(id, $(stringify!($field))|+) {
                    return Ok(None);
                }
                let SessionConfigOptionValue::ValueId { value } = &request.value else {
                    bail!("Display options require a selected value");
                };
                let change: fn(&mut Self) = match (id, value.0.as_ref()) {
                    $($((stringify!($field), $id) => |prefs| prefs.$field = $ty::$variant,)+)+
                    _ => bail!("Invalid display option value"),
                };
                Ok(Some(change))
            }
        }
    };
}

display_options! {
    notifications: Notifications, "Notifications", "Choose which updates appear above the composer.", {
        All => "all", "All";
        #[default] Important => "important", "Important";
        Warnings => "warnings", "Warnings & errors";
        Off => "off", "Off";
    }
    panel: Panel, "Persistent panel", "Choose what to show without changing the underlying session.", {
        #[default] Auto => "auto", "Automatic";
        Todos => "todos", "Todos";
        Pins => "pins", "Pinned files";
        Plan => "plan", "Plan";
        Hidden => "hidden", "Hidden";
    }
    status_display: StatusDisplay, "Status display", "Where to show new conversation updates.", {
        #[default] Both => "both", "Inline and title";
        Inline => "inline", "Inline only";
        Title => "title", "Title only";
    }
    tool_detail: ToolDetail, "Tool detail", "Detail shown when expanding tool cards.", {
        Compact => "compact", "Compact";
        #[default] Normal => "normal", "Normal";
        Verbose => "verbose", "Verbose";
    }
    image_previews: ImagePreviews, "Image previews", "Preview images returned by tools and jobs.", {
        #[default] On => "on", "On";
        Off => "off", "Off";
    }
    subagent_display: SubagentDisplay, "Subagent display", "How to show delegated work in the parent thread.", {
        #[default] Native => "native", "Native cards";
        Compact => "compact", "Compact summaries";
        Both => "both", "Cards and summaries";
    }
    petal_monitoring: PetalMonitoring, "Petal monitoring", "Read local child activity when available, or use only MCP tool results.", {
        #[default] Automatic => "auto", "Automatic";
        McpOnly => "mcp", "MCP only";
    }
}

impl Notifications {
    pub fn allows(
        self,
        kind: &str,
        severity: &agent_client_protocol::v1::schema::NoticeSeverity,
    ) -> bool {
        use agent_client_protocol::v1::schema::NoticeSeverity::{Error, Warning};
        let warning = matches!(severity, Warning | Error);
        match self {
            Self::All => true,
            Self::Important => {
                warning
                    || matches!(
                        kind,
                        "goal_driver_update"
                            | "permission_monitor_switch"
                            | "systemic_failure_changed_v1"
                            | "compaction_retry"
                    )
            }
            Self::Warnings => warning,
            Self::Off => false,
        }
    }
}

struct Snapshot {
    sync: Value,
    catalog: Value,
}

impl Snapshot {
    async fn read(daemon: &crate::daemon::Daemon) -> Result<Self> {
        // Catalog publications and selections carry a common epoch and revision.
        // Retry if a reload raced the two reads rather than presenting stale choices.
        for _ in 0..3 {
            let mut sync = daemon.get("/sync").await?;
            let catalog = daemon.get("/daemon-state").await?;
            ensure!(
                sync["version"] == 1 && catalog["version"] == 1,
                "Unsupported daemon protocol"
            );
            if sync["daemon_epoch"].is_string()
                && sync["catalog_revision"].is_string()
                && sync["daemon_epoch"] == catalog["daemon_epoch"]
                && sync["catalog_revision"] == catalog["catalog_revision"]
            {
                // A tool-driven handoff changes the running facet without going
                // through POST /facet. In 0.10.3 /sync can retain the old facet.
                let state = daemon.get("/state").await?;
                if let Some(active) = state["active_facet"].as_str() {
                    sync["selections"]["facet"] = json!(active);
                }
                return Ok(Self { sync, catalog });
            }
        }
        bail!("Daemon catalog changed while reading session configuration")
    }

    fn current(&self, key: &str) -> Result<&str> {
        self.sync["selections"][key]
            .as_str()
            .filter(|v| !v.is_empty())
            .with_context(|| format!("Missing active {key}"))
    }

    fn choices(&self) -> Result<Vec<SessionConfigOption>> {
        let facet = self.current("facet")?;
        let model = self.current("model")?;
        let mut result = Vec::new();
        for (id, title, current, field, category) in [
            (MODE, "Facet", facet, "facets", Category::Mode),
            (MODEL, "Model", model, "models", Category::Model),
        ] {
            let mut choices = Vec::new();
            if let Some(entries) = self.catalog[field].as_array() {
                for entry in entries {
                    let Some(name) = entry["name"].as_str().filter(|s| !s.is_empty()) else {
                        continue;
                    };
                    if choices
                        .iter()
                        .any(|o: &SessionConfigSelectOption| o.value.0.as_ref() == name)
                    {
                        continue;
                    }
                    let label = entry["label"]
                        .as_str()
                        .filter(|s| !s.is_empty())
                        .unwrap_or(name);
                    let mut choice =
                        SessionConfigSelectOption::new(name.to_owned(), label.to_owned());
                    if let Some(description) = entry["description"].as_str() {
                        choice = choice.description(description.to_owned());
                    }
                    choices.push(choice);
                }
            }
            // The active selection can outlive a catalog entry (or an empty
            // catalog). Always keep the current value representable.
            if !choices.iter().any(|o| o.value.0.as_ref() == current) {
                choices.push(SessionConfigSelectOption::new(
                    current.to_owned(),
                    current.to_owned(),
                ));
            }
            result.push(
                SessionConfigOption::select(id, title, current.to_owned(), choices)
                    .category(category),
            );
        }

        if let Some(entry) = self.catalog["models"]
            .as_array()
            .and_then(|models| models.iter().find(|entry| entry["name"] == model))
        {
            let capability = &entry["reasoning_capability"];
            if capability["type"] == "effort" {
                let mut levels: Vec<String> = Vec::new();
                if let Some(values) = capability["levels"].as_array() {
                    for level in values
                        .iter()
                        .filter_map(Value::as_str)
                        .filter(|s| !s.is_empty())
                    {
                        if !levels.iter().any(|v| v == level) {
                            levels.push(level.to_owned());
                        }
                    }
                }
                let current = self.sync["selections"]["effort"]
                    .as_str()
                    .or_else(|| capability["default_level"].as_str());
                if let Some(current) = current.filter(|c| levels.iter().any(|l| l == c)) {
                    let options: Vec<_> = levels
                        .into_iter()
                        .map(|level| SessionConfigSelectOption::new(level.clone(), level))
                        .collect();
                    result.push(
                        SessionConfigOption::select(
                            EFFORT,
                            "Reasoning effort",
                            current.to_owned(),
                            options,
                        )
                        .category(Category::ThoughtLevel),
                    );
                }
            }
        }
        Ok(result)
    }

    fn mutation(
        &self,
        request: &SetSessionConfigOptionRequest,
    ) -> Result<Option<(&'static str, Value)>> {
        let SessionConfigOptionValue::ValueId { value } = &request.value else {
            bail!("Configuration option requires a selected value");
        };
        let id = request.config_id.0.as_ref();
        let value = value.0.as_ref();
        let choices = self.choices()?;
        let option = choices
            .iter()
            .find(|option| option.id.0.as_ref() == id)
            .context("Unknown or unavailable configuration option")?;
        let SessionConfigKind::Select(select) = &option.kind else {
            bail!("Configuration option is not a selector");
        };
        let SessionConfigSelectOptions::Ungrouped(options) = &select.options else {
            bail!("Unexpected grouped configuration option");
        };
        ensure!(
            options
                .iter()
                .any(|option| option.value.0.as_ref() == value),
            "Invalid configuration choice"
        );
        if select.current_value.0.as_ref() == value {
            return Ok(None);
        }
        match id {
            MODE => Ok(Some(("/facet", json!({"facet": value})))),
            MODEL | EFFORT => {
                let model = if id == MODEL {
                    value
                } else {
                    self.current("model")?
                };
                let qualified = self.qualified_model(model)?;
                let body = if id == EFFORT {
                    json!({"model": qualified, "reasoning_effort": value})
                } else {
                    json!({"model": qualified})
                };
                Ok(Some(("/model", body)))
            }
            _ => bail!("Unknown configuration option"),
        }
    }

    fn qualified_model(&self, model: &str) -> Result<String> {
        // Missing projection is not proof that the assignment map is empty.
        let assignments = self.sync["selections"]["request_options"]["assignments"]
            .as_object()
            .context("Cannot preserve model request options: assignments unavailable")?;
        if assignments.is_empty() {
            return Ok(model.to_owned());
        }
        let mut pairs = Vec::new();
        for (key, value) in assignments {
            let valid_key = !key.is_empty()
                && key
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'_');
            let raw = match value {
                Value::Bool(b) => b.to_string(),
                Value::String(s) => s.clone(),
                _ => bail!("Cannot preserve model request option {key}"),
            };
            ensure!(
                valid_key
                    && !raw.is_empty()
                    && raw.bytes().all(|c| c.is_ascii_lowercase()
                        || c.is_ascii_digit()
                        || b"_-".contains(&c)),
                "Cannot preserve model request option {key}"
            );
            pairs.push(format!("{key}={raw}"));
        }
        pairs.sort();
        Ok(format!("{model}[{}]", pairs.join(",")))
    }
}

pub async fn options(daemon: &crate::daemon::Daemon) -> Result<Vec<SessionConfigOption>> {
    let mut options = Snapshot::read(daemon).await?.choices()?;
    daemon.display.borrow().append(&mut options);
    Ok(options)
}

pub async fn set(
    daemon: &crate::daemon::Daemon,
    request: SetSessionConfigOptionRequest,
) -> Result<Vec<SessionConfigOption>> {
    if let Some(change) = DisplayOptions::change(&request)? {
        let mut options = Snapshot::read(daemon).await?.choices()?;
        daemon.display.send_modify(change);
        daemon.display.borrow().append(&mut options);
        return Ok(options);
    }
    let snapshot = Snapshot::read(daemon).await?;
    if let Some((path, body)) = snapshot.mutation(&request)? {
        daemon.configure(path, body).await?;
    }
    // Return every selector again: a facet can change the model, and a model
    // change can change or remove the reasoning selector.
    options(daemon).await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snapshot() -> Snapshot {
        Snapshot {
            sync: json!({"selections":{"facet":"execute","model":"alpha","effort":"medium","request_options":{"assignments":{"service_tier":"fast","enabled":true}}}}),
            catalog: json!({"facets":[{"name":"execute"},{"name":"plan"}],"models":[{"name":"alpha","label":"Alpha","reasoning_capability":{"type":"effort","levels":["low","medium","high"],"default_level":"medium"}},{"name":"beta","label":"Beta","reasoning_capability":{"type":"no_reasoning"}}]}),
        }
    }

    fn request(id: &str, value: &str) -> SetSessionConfigOptionRequest {
        SetSessionConfigOptionRequest::new("session", id.to_owned(), value)
    }

    #[test]
    fn display_options_round_trip_and_reject_unknown_values() {
        let mut prefs = DisplayOptions::default();
        let mut options = Vec::new();
        prefs.append(&mut options);
        let wire = serde_json::to_value(options).unwrap();
        for option in wire.as_array().unwrap() {
            let id = option["id"].as_str().unwrap();
            for choice in option["options"].as_array().unwrap() {
                let req = request(id, choice["value"].as_str().unwrap());
                DisplayOptions::change(&req).unwrap().unwrap()(&mut prefs);
                let mut updated = Vec::new();
                prefs.append(&mut updated);
                let updated = serde_json::to_value(updated).unwrap();
                assert!(
                    updated
                        .as_array()
                        .unwrap()
                        .iter()
                        .any(|o| o["id"] == id && o["currentValue"] == choice["value"])
                );
            }
            assert!(DisplayOptions::change(&request(id, "invalid")).is_err());
        }
        assert!(
            DisplayOptions::change(&request("model", "alpha"))
                .unwrap()
                .is_none()
        );
    }

    #[test]
    fn levels_filter_notices_by_event_and_severity() {
        use agent_client_protocol::v1::schema::NoticeSeverity::{Error, Info, Warning};
        for (level, expected) in [
            (Notifications::All, [true, true, true, true]),
            (Notifications::Important, [false, true, true, true]),
            (Notifications::Warnings, [false, false, true, true]),
            (Notifications::Off, [false, false, false, false]),
        ] {
            assert_eq!(
                [
                    level.allows("conversation_update", &Info),
                    level.allows("goal_driver_update", &Info),
                    level.allows("retry_wait", &Warning),
                    level.allows("model_error", &Error),
                ],
                expected
            );
        }
    }

    #[test]
    fn selectors_reflect_catalog_and_active_effort() {
        let choices = snapshot().choices().unwrap();
        let json = serde_json::to_value(choices).unwrap();
        assert_eq!(json[0]["currentValue"], "execute");
        assert_eq!(json[1]["options"][0]["name"], "Alpha");
        assert_eq!(json[2]["currentValue"], "medium");
        assert_eq!(json[2]["options"].as_array().unwrap().len(), 3);
    }

    #[test]
    fn mutations_validate_and_preserve_assignments() {
        let s = snapshot();
        assert_eq!(
            s.mutation(&request(MODE, "plan")).unwrap(),
            Some(("/facet", json!({"facet":"plan"})))
        );
        assert_eq!(
            s.mutation(&request(MODE, "unknown"))
                .unwrap_err()
                .to_string(),
            "Invalid configuration choice"
        );
        assert!(s.mutation(&request("other", "plan")).is_err());
        assert!(s.mutation(&request(MODE, "execute")).unwrap().is_none());
        assert_eq!(
            s.mutation(&request(MODEL, "beta")).unwrap(),
            Some((
                "/model",
                json!({"model":"beta[enabled=true,service_tier=fast]"})
            ))
        );
        assert_eq!(
            s.mutation(&request(EFFORT, "high")).unwrap(),
            Some((
                "/model",
                json!({"model":"alpha[enabled=true,service_tier=fast]","reasoning_effort":"high"})
            ))
        );
        assert!(s.mutation(&request(EFFORT, "extreme")).is_err());
    }

    #[test]
    fn absent_catalogs_and_unsupported_reasoning_are_safe() {
        let mut s = snapshot();
        s.catalog = json!({});
        let choices = s.choices().unwrap();
        assert_eq!(choices.len(), 2);
        assert!(s.mutation(&request(MODEL, "beta")).is_err());
        assert!(s.mutation(&request(EFFORT, "high")).is_err());
        s.catalog = snapshot().catalog;
        s.sync["selections"]["model"] = json!("beta");
        assert_eq!(s.choices().unwrap().len(), 2);
    }

    #[test]
    fn missing_or_unrepresentable_assignments_are_not_discarded() {
        let mut s = snapshot();
        s.sync["selections"]["request_options"] = Value::Null;
        assert!(s.mutation(&request(MODEL, "beta")).is_err());
        s.sync["selections"]["request_options"] = json!({"assignments":{"tier":"bad,value"}});
        assert!(s.mutation(&request(EFFORT, "high")).is_err());
    }
}
