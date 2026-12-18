use napi::bindgen_prelude::*;
use napi_derive::napi;
use polytoken_highlight::Span;

pub mod attribution;
pub mod comments;
mod daemon_json;
pub mod session;
mod shared;
use daemon_json::DaemonJson;
use shared::Shared;

fn js_error(error: impl std::fmt::Display) -> Error {
    Error::from_reason(error.to_string())
}

#[napi]
pub async fn highlight(language: String, source: String) -> Result<Shared<Vec<Span>>> {
    if source.len() > 256 * 1024 || language.len() > 64 {
        return Ok(Shared(Vec::new()));
    }
    tokio::task::spawn_blocking(move || {
        polytoken_highlight::highlight(&language, &source)
            .map(Shared)
            .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}
