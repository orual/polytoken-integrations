use napi_derive::napi;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[napi(object, object_from_js = false)]
pub struct FileSearch {
    pub files: Vec<String>,
    pub building: bool,
    pub truncated: bool,
}

impl From<Value> for FileSearch {
    fn from(page: Value) -> Self {
        let files = page["files"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|path| path.as_str().map(str::to_owned))
            .collect();
        Self {
            files,
            building: page["building"] == true,
            truncated: page["truncated"] == true,
        }
    }
}

#[napi(object, object_from_js = false)]
pub struct ShellOutput {
    pub command: String,
    pub stdout: String,
    pub stderr: String,
    #[napi(js_name = "shared_with_agent")]
    pub shared_with_agent: bool,
    #[napi(js_name = "emitted_at")]
    pub emitted_at: Option<String>,
    #[napi(js_name = "exit_code")]
    pub exit_code: Option<i32>,
}

impl ShellOutput {
    pub fn from_response(value: Value, command: String, shared_with_agent: bool) -> Self {
        Self {
            command,
            shared_with_agent,
            stdout: value["stdout"].as_str().unwrap_or_default().to_owned(),
            stderr: value["stderr"].as_str().unwrap_or_default().to_owned(),
            emitted_at: value["emitted_at"].as_str().map(str::to_owned),
            exit_code: value["exit_code"]
                .as_i64()
                .and_then(|code| code.try_into().ok()),
        }
    }
}

#[napi(object)]
#[derive(Serialize, Deserialize)]
pub struct PromptImage {
    #[napi(js_name = "media_type")]
    pub media_type: String,
    pub data: String,
}

#[napi(object, object_from_js = false)]
#[derive(Deserialize)]
pub struct WithdrawnMessage {
    #[napi(ts_type = "import('../src/identity').QueueItemId")]
    pub id: String,
    pub content: String,
    #[serde(default)]
    pub images: Vec<PromptImage>,
}

#[napi(object, object_from_js = false)]
pub struct ImagePreview {
    #[napi(js_name = "type")]
    pub kind: String,
    pub mime_type: Option<String>,
    pub data: Option<String>,
}

impl From<Value> for ImagePreview {
    fn from(mut value: Value) -> Self {
        let data = match value.get_mut("data").map(Value::take) {
            Some(Value::String(data)) => Some(data),
            _ => None,
        };
        Self {
            kind: value["type"].as_str().unwrap_or("text").to_owned(),
            mime_type: value["mimeType"].as_str().map(str::to_owned),
            data,
        }
    }
}
