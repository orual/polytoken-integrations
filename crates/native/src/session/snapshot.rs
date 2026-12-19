use crate::DaemonJson;
use napi_derive::napi;
use serde_json::Value;

#[napi(object)]
pub struct CompletedTurn {
    pub offset: u32,
    #[napi(ts_type = "import('../src/identity').PromptId")]
    pub prompt_id: String,
    pub ended_at: String,
}

impl CompletedTurn {
    pub fn matches(&self, row: &Value) -> bool {
        row["type"] == "turn_outcome_v1"
            && row["outcome"] == "completed"
            && row["prompt_id"] == self.prompt_id
            && row["ended_at"] == self.ended_at
            && row["superseded_by"].is_null()
    }
}

// Keep the daemon's extensible records opaque. The envelope and the state
// fields we extract are part of the generated extension API.
#[napi(object, object_from_js = false, use_nullable = true)]
pub struct NativeSnapshot {
    #[napi(ts_type = "Record<string, unknown>")]
    pub sync: DaemonJson,
    #[napi(ts_type = "import('../src/identity').HistoryRevision")]
    pub history_revision: Option<String>,
    #[napi(ts_type = "unknown[]")]
    pub history: Option<DaemonJson>,
    pub history_offset: u32,
    pub turn_in_flight: bool,
    pub state: SessionState,
}

#[napi(object, object_from_js = false)]
pub struct NativeHistoryPage {
    #[napi(ts_type = "unknown[]")]
    pub history: DaemonJson,
    pub history_offset: u32,
    pub history_total: u32,
}

#[napi(object, object_from_js = false)]
pub struct SessionState {
    #[napi(ts_type = "unknown[]")]
    pub flags: DaemonJson,
    #[napi(js_name = "conversation_updates", ts_type = "unknown[]")]
    pub conversation_updates: DaemonJson,
    #[napi(ts_type = "unknown[]")]
    pub todos: DaemonJson,
    #[napi(js_name = "available_models", ts_type = "unknown[]")]
    pub available_models: DaemonJson,
    #[napi(js_name = "model_groups")]
    pub model_groups: Vec<String>,
    #[napi(js_name = "available_skills")]
    pub available_skills: Vec<String>,
    #[napi(js_name = "available_subagents")]
    pub available_subagents: Vec<String>,
    #[napi(js_name = "active_model")]
    pub active_model: Option<String>,
    #[napi(js_name = "active_facet")]
    pub active_facet: Option<String>,
    #[napi(js_name = "adventurous_handoff_active")]
    pub adventurous_handoff_active: bool,
    #[napi(js_name = "session_title")]
    pub session_title: String,
    pub cwd: Option<String>,
    #[napi(js_name = "active_plan")]
    pub active_plan: Option<String>,
    #[napi(js_name = "session_dir")]
    pub session_dir: Option<String>,
    #[napi(js_name = "plan_path")]
    pub plan_path: Option<String>,
    #[napi(js_name = "context_usage", ts_type = "unknown")]
    pub context_usage: DaemonJson,
    #[napi(js_name = "active_backoff", ts_type = "unknown")]
    pub active_backoff: DaemonJson,
    #[napi(js_name = "active_cooldown", ts_type = "unknown")]
    pub active_cooldown: DaemonJson,
    #[napi(js_name = "systemic_failure", ts_type = "unknown")]
    pub systemic_failure: DaemonJson,
    #[napi(js_name = "source_control", ts_type = "unknown")]
    pub source_control: DaemonJson,
    #[napi(js_name = "current_goal", ts_type = "unknown")]
    pub current_goal: DaemonJson,
}

fn rows(state: &mut Value, field: &str) -> DaemonJson {
    DaemonJson(match state.get_mut(field).map(Value::take) {
        Some(items @ Value::Array(_)) => items,
        None | Some(Value::Null) => Value::Array(Vec::new()),
        Some(_) => {
            eprintln!("Polytoken: expected a list at state.{field}");
            Value::Array(vec![Value::Null])
        }
    })
}

fn names(state: &Value, field: &str) -> Vec<String> {
    state[field]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|name| name.as_str().map(str::to_owned))
        .collect()
}

impl From<Value> for SessionState {
    fn from(mut state: Value) -> Self {
        let plan_path = polytoken_core::plans::plan_path(&state)
            .and_then(|path| path.into_os_string().into_string().ok());
        let model_groups = state["model_groups"]["groups"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|group| group["name"].as_str().map(str::to_owned))
            .collect();
        let text = |key: &str| state[key].as_str().map(str::to_owned);
        Self {
            active_model: text("active_model"),
            active_facet: text("active_facet"),
            session_title: text("session_title").unwrap_or_default(),
            cwd: text("cwd"),
            active_plan: text("active_plan"),
            session_dir: text("session_dir"),
            plan_path,
            adventurous_handoff_active: state["adventurous_handoff_active"] == true,
            available_skills: names(&state, "available_skills"),
            available_subagents: names(&state, "available_subagents"),
            model_groups,
            flags: rows(&mut state, "flags"),
            conversation_updates: rows(&mut state, "conversation_updates"),
            todos: rows(&mut state, "todos"),
            available_models: rows(&mut state, "available_models"),
            context_usage: DaemonJson::take(&mut state, "context_usage"),
            active_backoff: DaemonJson::take(&mut state, "active_backoff"),
            active_cooldown: DaemonJson::take(&mut state, "active_cooldown"),
            systemic_failure: DaemonJson::take(&mut state, "systemic_failure"),
            source_control: DaemonJson::take(&mut state, "source_control"),
            current_goal: DaemonJson::take(&mut state, "current_goal"),
        }
    }
}
