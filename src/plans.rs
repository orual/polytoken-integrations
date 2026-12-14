//! Keep the daemon's checklist and its Markdown document separate. In Zed the
//! most recently changed plan is visible, so avoid republishing unchanged items.
use crate::config::Panel;
use agent_client_protocol::v1::schema::{
    Plan, PlanEntry, PlanEntryPriority, PlanEntryStatus, PlanMarkdown, PlanRemoved, PlanUpdate,
    PlanUpdateContent, SessionUpdate,
};
use serde_json::Value;
use std::{collections::HashSet, path::Path};

const TODOS: &str = "polytoken-todos";
const DOCUMENT: &str = "polytoken-plan";
const PINS: &str = "polytoken-pins";

#[derive(Default)]
pub struct Plans {
    pub panel: Panel,
    todos: Vec<PlanEntry>,
    document: Option<PlanMarkdown>,
    pins: Option<PlanMarkdown>,
    writes: HashSet<String>,
}

// write_plan replaces the previous included flag. Never guess a filename
// from the newest entry on disk: older plans can outlive a rewind.
fn plan_path(state: &Value) -> Option<std::path::PathBuf> {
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

fn pinned_document(state: &Value) -> Option<PlanMarkdown> {
    let text = crate::inspect_commands::pins(state, false)?;
    // Zed exposes exactly one open-file action per Markdown document.
    let path = match state["flags"].as_array()?.as_slice() {
        [flag] => flag["path"]
            .as_str()
            .map(|path| Path::new(state["project_cwd"].as_str().unwrap_or_default()).join(path))
            .filter(|p| p.is_absolute()),
        _ => None,
    };
    Some(PlanMarkdown::new(PINS, format!("{text}\n\nUse `/pins` for file links.")).path(path))
}

fn checklist(state: &Value) -> Vec<PlanEntry> {
    let mut todos: Vec<_> = state["todos"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|todo| Some((todo["id"].as_u64()?, todo)))
        .collect();
    todos.sort_by_key(|(id, _)| *id);
    todos
        .into_iter()
        .filter_map(|(id, todo)| {
            let title = todo["title"].as_str()?;
            let mut text = format!("#{id} {title}");
            let status = match todo["status"].as_str() {
                Some("done") => PlanEntryStatus::Completed,
                Some("in_progress") => PlanEntryStatus::InProgress,
                Some("blocked") => {
                    text = format!("Blocked · {text}");
                    PlanEntryStatus::Pending
                }
                _ => PlanEntryStatus::Pending,
            };
            let dependencies = todo["dependencies"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_u64)
                .map(|n| format!("#{n}"))
                .collect::<Vec<_>>();
            if !dependencies.is_empty() {
                text.push_str(&format!(" (after {})", dependencies.join(", ")));
            }
            Some(PlanEntry::new(text, PlanEntryPriority::Medium, status))
        })
        .collect()
}

impl Plans {
    /// Polytoken invalidates `todos` via SSE, but updating a plan document
    /// does not have a corresponding state domain.
    pub fn needs_refresh(&mut self, event: &Value) -> bool {
        if !event["subagent_handle"].is_null() {
            return false;
        }
        match event["type"].as_str() {
            Some("tool_call")
                if matches!(
                    event["name"].as_str(),
                    Some("write_plan" | "edit_plan" | "handoff_plan" | "flag_important")
                ) =>
            {
                if let Some(id) = event["call_id"].as_str() {
                    self.writes.insert(id.to_owned());
                }
                false
            }
            Some("tool_result") => event["call_id"]
                .as_str()
                .is_some_and(|id| self.writes.remove(id)),
            Some("session_state_changed") => event["domains"]
                .as_array()
                .is_some_and(|domains| domains.iter().any(|v| v == "todos" || v == "flags")),
            Some("turn_outcome_v1") => !std::mem::take(&mut self.writes).is_empty(),
            _ => false,
        }
    }

    pub fn sync(&mut self, state: &Value, keyed: bool) -> Vec<SessionUpdate> {
        let mut updates = Vec::new();
        let todos = if matches!(self.panel, Panel::Auto | Panel::Todos) {
            checklist(state)
        } else {
            Vec::new()
        };
        if self.todos != todos {
            self.todos = todos;
            updates.push(if !keyed {
                SessionUpdate::Plan(Plan::new(self.todos.clone()))
            } else if self.todos.is_empty() {
                SessionUpdate::PlanRemoved(PlanRemoved::new(TODOS))
            } else {
                SessionUpdate::PlanUpdate(PlanUpdate::new(PlanUpdateContent::items(
                    TODOS,
                    self.todos.clone(),
                )))
            });
        }
        let document = state["active_plan"]
            .as_str()
            .filter(|s| !s.trim().is_empty());
        let plan = document
            .filter(|_| keyed && matches!(self.panel, Panel::Auto | Panel::Plan))
            .map(|text| PlanMarkdown::new(DOCUMENT, text).path(plan_path(state)));
        if keyed && plan != self.document {
            self.document = plan.clone();
            updates.push(match plan {
                Some(plan) => {
                    SessionUpdate::PlanUpdate(PlanUpdate::new(PlanUpdateContent::Markdown(plan)))
                }
                None => SessionUpdate::PlanRemoved(PlanRemoved::new(DOCUMENT)),
            });
        }
        // Zed displays only the last changed document. Never displace a real plan.
        if keyed {
            let pins = if self.panel == Panel::Pins
                || (self.panel == Panel::Auto && self.todos.is_empty() && document.is_none())
            {
                pinned_document(state)
            } else {
                None
            };
            if pins != self.pins {
                self.pins = pins.clone();
                updates.push(match pins {
                    Some(plan) => SessionUpdate::PlanUpdate(PlanUpdate::new(
                        PlanUpdateContent::Markdown(plan),
                    )),
                    None => SessionUpdate::PlanRemoved(PlanRemoved::new(PINS)),
                });
            }
        }
        updates
    }

    /// Show the exact approval snapshot, not a possibly stale earlier draft.
    pub fn review(&mut self, handoff: &Value) -> Option<SessionUpdate> {
        if !matches!(self.panel, Panel::Auto | Panel::Plan) {
            return None;
        }
        let text = handoff["plan_text"].as_str()?;
        let path = handoff["plan_path"]
            .as_str()
            .map(Path::new)
            .filter(|path| path.is_absolute())
            .map(Path::to_path_buf);
        let document = PlanMarkdown::new(DOCUMENT, text).path(path);
        self.document = Some(document.clone());
        Some(SessionUpdate::PlanUpdate(PlanUpdate::new(
            PlanUpdateContent::Markdown(document),
        )))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn open_button_targets_only_a_unique_pin_or_active_plan() {
        let mut plans = Plans::default();
        let mut state = json!({"session_dir":"/sessions/a","flags":[
            {"mode":"referenced","path":"/outside/design notes.md"}
        ]});
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        assert_eq!(wire[0]["plan"]["path"], "/outside/design notes.md");
        state["flags"]
            .as_array_mut()
            .unwrap()
            .push(json!({"mode":"included","path":"/sessions/a/plan-002.md"}));
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        assert!(wire[0]["plan"]["path"].is_null());
        let listing = crate::inspect_commands::pins(&state, true).unwrap();
        assert!(listing.contains("](</outside/design notes.md>)"));
        assert!(listing.contains("](</sessions/a/plan-002.md>)"));
        state["active_plan"] = json!("# Design");
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        assert_eq!(wire[0]["plan"]["path"], "/sessions/a/plan-002.md");
    }

    #[test]
    fn pins_yield_to_work_and_disappear_after_unpinning() {
        let mut plans = Plans::default();
        let mut state = json!({"flags":[{"path":"src/lib.rs","mode":"referenced"}]});
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        assert!(
            wire[0]["plan"]["content"]
                .as_str()
                .unwrap()
                .contains("Referenced: `src/lib.rs`")
        );
        assert!(plans.sync(&state, true).is_empty());
        state["todos"] = json!([{"id":1,"title":"Test"}]);
        assert!(matches!(
            plans.sync(&state, true).as_slice(),
            [SessionUpdate::PlanUpdate(_), SessionUpdate::PlanRemoved(_)]
        ));
        state["todos"] = json!([]);
        state["active_plan"] = json!("# Design");
        plans.sync(&state, true);
        state["flags"][0]["mode"] = json!("included");
        assert!(plans.sync(&state, true).is_empty());
        state["active_plan"] = Value::Null;
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        assert!(
            wire[1]["plan"]["content"]
                .as_str()
                .unwrap()
                .contains("Included: `src/lib.rs`")
        );
        assert!(matches!(
            plans.sync(&json!({}), true).as_slice(),
            [SessionUpdate::PlanRemoved(_)]
        ));
    }

    #[test]
    fn updates_only_changed_plans_and_removes_stale_ones() {
        let mut plans = Plans::default();
        let mut state = json!({"todos":[
            {"id":3,"title":"Ship","status":"blocked","dependencies":[1,2]},
            {"id":1,"title":"Build","status":"done"},
            {"id":2,"title":"Test","status":"in_progress"}
        ],"active_plan":"# Design"});
        let wire = serde_json::to_value(plans.sync(&state, true)).unwrap();
        let items = &wire[0]["plan"]["entries"];
        assert_eq!(items[0]["status"], "completed");
        assert_eq!(items[1]["status"], "in_progress");
        assert_eq!(items[2]["status"], "pending");
        assert_eq!(items[2]["content"], "Blocked · #3 Ship (after #1, #2)");
        assert_eq!(wire[1]["plan"]["content"], "# Design");
        assert!(plans.sync(&state, true).is_empty());
        state["todos"] = json!([]);
        let changes = plans.sync(&state, true);
        assert_eq!(changes.len(), 1);
        assert!(matches!(changes[0], SessionUpdate::PlanRemoved(_)));
        let review = plans
            .review(&json!({"plan_text":"# Final","plan_path":"/tmp/review.md"}))
            .unwrap();
        let wire = serde_json::to_value(review).unwrap();
        assert_eq!(wire["plan"]["path"], "/tmp/review.md");
        assert_eq!(wire["plan"]["content"], "# Final");
        assert!(matches!(
            plans.sync(&json!({}), true)[0],
            SessionUpdate::PlanRemoved(_)
        ));
    }

    #[test]
    fn switching_panels_does_not_require_daemon_changes() {
        let state = json!({"todos":[{"id":1,"title":"Build"}],"active_plan":"# Draft",
            "flags":[{"path":"/notes.md","mode":"referenced"}]});
        let mut plans = Plans::default();
        for (panel, expected) in [
            (Panel::Todos, Some(TODOS)),
            (Panel::Pins, Some(PINS)),
            (Panel::Plan, Some(DOCUMENT)),
            (Panel::Hidden, None),
        ] {
            plans.panel = panel;
            let updates = plans.sync(&state, true);
            assert!(!updates.is_empty());
            let wire = serde_json::to_value(updates).unwrap();
            let target = wire
                .as_array()
                .unwrap()
                .iter()
                .find_map(|u| u["plan"]["planId"].as_str());
            assert_eq!(target, expected, "{wire}");
            assert!(plans.sync(&state, true).is_empty());
        }
        assert!(plans.review(&json!({"plan_text":"# Draft"})).is_none());
        plans.panel = Panel::Auto;
        assert_eq!(plans.sync(&state, true).len(), 2);
    }

    #[test]
    fn unkeyed_clients_get_only_the_checklist() {
        let mut plans = Plans::default();
        let updates = plans.sync(
            &json!({"active_plan":"# Draft","todos":[{"id":1,"title":"Try","status":"pending"}]}),
            false,
        );
        assert_eq!(updates.len(), 1);
        assert!(matches!(updates[0], SessionUpdate::Plan(_)));
    }
}
