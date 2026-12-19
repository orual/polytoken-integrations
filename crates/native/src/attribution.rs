use std::{path::Path, sync::Arc};

use napi::bindgen_prelude::*;
use napi_derive::napi;
use polytoken_core::attribution::{
    self, Author as AttributionAuthor, DiffLine as AttributionDiffLine, Edit as AttributionEdit,
    IndexStats as AttributionStats, LineMatch as AttributionLines, Match as AttributionMatch,
    ShellWrite,
};

use crate::{DaemonJson, Shared, js_error};

#[napi(object, object_from_js = false)]
pub struct SavedEditPreview {
    pub call_id: String,
    pub tool: String,
    #[napi(ts_type = "unknown")]
    pub preview: DaemonJson,
}

#[napi]
pub fn shell_writes(
    project: String,
    command: String,
    stderr: String,
    cwd: Option<String>,
) -> Shared<Vec<ShellWrite>> {
    Shared(attribution::shell_writes(
        Path::new(&project),
        cwd.as_deref().map(Path::new),
        &command,
        &stderr,
    ))
}

#[napi]
pub async fn index_edits(
    db: String,
    project: String,
    session: String,
    title: String,
    author: Shared<AttributionAuthor>,
    edits: Shared<Vec<AttributionEdit>>,
) -> Result<()> {
    tokio::task::spawn_blocking(move || {
        attribution::replace(
            Path::new(&db),
            &project,
            &session,
            &title,
            &author.0,
            &edits.0,
        )
        .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn index_saved_edits(
    db: String,
    root: String,
    project: String,
    session: String,
    title: String,
) -> Result<bool> {
    tokio::task::spawn_blocking(move || {
        attribution::index_saved(Path::new(&db), Path::new(&root), &project, &session, &title)
            .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn saved_edit_previews(
    root: String,
    project: String,
    session: String,
    path: String,
    worker: Option<String>,
) -> Result<Vec<SavedEditPreview>> {
    tokio::task::spawn_blocking(move || {
        let previews = attribution::saved_previews(
            Path::new(&root),
            &project,
            &session,
            worker.as_deref(),
            &path,
        )
        .map_err(js_error)?;
        Ok(previews
            .into_iter()
            .map(|p| SavedEditPreview {
                call_id: p.call_id,
                tool: p.tool,
                preview: DaemonJson(p.preview),
            })
            .collect())
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub async fn manage_attribution(
    db: String,
    project: String,
    clear: bool,
) -> Result<Shared<AttributionStats>> {
    tokio::task::spawn_blocking(move || {
        attribution::manage_index(Path::new(&db), &project, clear)
            .map(Shared)
            .map_err(js_error)
    })
    .await
    .map_err(js_error)?
}

#[napi]
pub struct AttributionPreview {
    lines: Arc<[AttributionDiffLine]>,
}

#[napi]
impl AttributionPreview {
    #[napi(constructor)]
    pub fn new(lines: Shared<Vec<AttributionDiffLine>>) -> Self {
        Self {
            lines: lines.0.into(),
        }
    }
}

#[napi]
pub struct AttributionMatcher {
    fingerprints: Arc<attribution::Fingerprints>,
}

#[napi]
impl AttributionMatcher {
    #[napi]
    pub fn match_lines<'env>(
        &self,
        env: &'env Env,
        document: String,
        previews: Vec<Option<ClassInstance<'env, AttributionPreview>>>,
    ) -> Result<PromiseRaw<'env, Shared<Vec<AttributionLines>>>> {
        let fingerprints = self.fingerprints.clone();
        let previews: Vec<_> = previews
            .into_iter()
            .map(|preview| preview.map(|p| p.lines.clone()))
            .collect();
        env.spawn_future(async move {
            tokio::task::spawn_blocking(move || {
                Shared(fingerprints.match_lines(&document, &previews))
            })
            .await
            .map_err(js_error)
        })
    }
}

#[napi(object, object_from_js = false)]
pub struct AttributionCandidates {
    pub edits: Shared<Vec<AttributionMatch>>,
    pub matcher: AttributionMatcher,
}

#[napi]
pub async fn attribution_candidates(
    db: String,
    paths: Vec<String>,
    projects: Option<Vec<String>>,
) -> Result<AttributionCandidates> {
    tokio::task::spawn_blocking(move || {
        let (edits, fingerprints) =
            attribution::candidates(Path::new(&db), &paths, projects.as_deref())
                .map_err(js_error)?;
        Ok(AttributionCandidates {
            edits: Shared(edits),
            matcher: AttributionMatcher {
                fingerprints: fingerprints.into(),
            },
        })
    })
    .await
    .map_err(js_error)?
}
