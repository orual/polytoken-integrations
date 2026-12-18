use std::path::Path;

use napi::bindgen_prelude::*;
use napi_derive::napi;
use polytoken_core::comments::{self, Anchor as CommentAnchor};

use crate::{Shared, js_error};

#[napi]
pub async fn save_comment_anchors(
    db: String,
    project: String,
    session: String,
    anchors: Shared<Vec<CommentAnchor>>,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        comments::save(Path::new(&db), &project, &session, &anchors.0).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn load_comment_anchors(
    db: String,
    project: String,
    session: String,
) -> Result<Shared<Vec<CommentAnchor>>> {
    tokio::task::spawn_blocking(move || {
        comments::load(Path::new(&db), &project, &session)
            .map(Shared)
            .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn remove_comment_anchor(
    db: String,
    project: String,
    session: String,
    id: String,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        comments::remove(Path::new(&db), &project, &session, &id).map_err(js_error)
    })
    .await
    .map_err(js_error)?
}
