//! Rehydrate only image references belonging to visible human prompts.
//! Paths in history are labels, never a source of image bytes.

use std::collections::{HashMap, HashSet};

use super::HistoryRevision;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

#[derive(Debug, thiserror::Error)]
enum Error {
    #[error(transparent)]
    Daemon(#[from] crate::Error),
    #[error(transparent)]
    Base64(#[from] base64::DecodeError),
    #[error("missing raw index")]
    MissingRawIndex,
    #[error("duplicate raw index")]
    DuplicateRawIndex,
    #[error("missing checkpoint")]
    MissingCheckpoint,
    #[error("missing public total")]
    MissingPublicTotal,
    #[error("checkpoint changed")]
    CheckpointChanged,
    #[error("public total changed")]
    PublicTotalChanged,
    #[error("missing public items")]
    MissingPublicItems,
    #[error("image identity mismatch")]
    ImageIdentityMismatch,
    #[error("duplicate public image")]
    DuplicatePublicImage,
    #[error("invalid page token")]
    InvalidPageToken,
    #[error("repeated page token")]
    RepeatedPageToken,
    #[error("history changed")]
    HistoryChanged,
    #[error("invalid artifact")]
    InvalidArtifact,
    #[error("missing media type")]
    MissingMediaType,
    #[error("unsupported image")]
    UnsupportedImage,
    #[error("missing size")]
    MissingSize,
    #[error("image too large")]
    ImageTooLarge,
    #[error("too many image chunks")]
    TooManyImageChunks,
    #[error("invalid image chunk")]
    InvalidImageChunk,
    #[error("missing chunk data")]
    MissingChunkData,
    #[error("oversized chunk")]
    OversizedChunk,
    #[error("invalid chunk length")]
    InvalidChunkLength,
}

type Result<T> = std::result::Result<T, Error>;

const MAX_PAGES: usize = 256;
const MAX_IMAGES: usize = 128;
const MAX_IMAGE_BYTES: usize = 5_000_000;
const MAX_TOTAL_BYTES: usize = 64 * 1024 * 1024;
const MAX_CHUNKS: usize = 256;

fn safe_token(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 4096
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_')
}

pub fn safe_page_token(s: &str) -> bool {
    let Some((claims, mac)) = s.split_once('.') else {
        return false;
    };
    safe_token(claims) && safe_token(mac) && s.len() <= 4096
}

fn targets(items: &[Value]) -> HashMap<usize, Value> {
    let prompts: HashSet<&str> = items
        .iter()
        .filter(|item| {
            item["type"] == "user" && (item["kind"].is_null() || item["kind"] == "human")
        })
        .filter_map(|item| item["prompt_id"].as_str().filter(|s| !s.is_empty()))
        .collect();
    items
        .iter()
        .enumerate()
        .filter(|(_, item)| {
            item["type"] == "image_reference"
                && item["prompt_id"]
                    .as_str()
                    .is_some_and(|id| prompts.contains(id))
        })
        .map(|(i, _)| (i, json!({"type":"text", "text":"[Image unavailable]"})))
        .collect()
}

pub async fn rehydrate(
    daemon: &crate::Daemon,
    session: &str,
    revision: Option<HistoryRevision>,
    total: Option<u64>,
    items: &[Value],
) -> HashMap<usize, Value> {
    let mut result = targets(items);
    if result.is_empty() || result.len() > MAX_IMAGES {
        return result;
    }
    if let Ok(attachments) =
        find_attachments(daemon, session, revision, total, items, &result).await
    {
        let mut remaining = MAX_TOTAL_BYTES;
        for (index, attachment) in attachments {
            if let Ok(content) = fetch_image(daemon, &attachment, remaining).await {
                remaining -= attachment["byte_length"].as_u64().unwrap_or(0) as usize;
                result.insert(index, content);
            }
        }
    }
    result
}

async fn find_attachments(
    daemon: &crate::Daemon,
    session: &str,
    revision: Option<HistoryRevision>,
    total: Option<u64>,
    items: &[Value],
    targets: &HashMap<usize, Value>,
) -> Result<Vec<(usize, Value)>> {
    let mut by_raw = HashMap::new();
    for &index in targets.keys() {
        let raw = items[index]["raw_history_index"]
            .as_u64()
            .ok_or(Error::MissingRawIndex)?;
        if by_raw.insert(raw, index).is_some() {
            return Err(Error::DuplicateRawIndex);
        }
    }
    let mut found = Vec::new();
    let mut checkpoint = None;
    let mut expected_total = None;
    let mut seen_tokens = HashSet::new();
    let mut token = "fresh".to_owned();
    for _ in 0..MAX_PAGES {
        let page = daemon.get(&format!("/history?checkpoint={token}")).await?;
        let id = page["checkpoint_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .ok_or(Error::MissingCheckpoint)?;
        let count = page["total_items"]
            .as_u64()
            .ok_or(Error::MissingPublicTotal)?;
        if !checkpoint.as_deref().is_none_or(|v| v == id) {
            return Err(Error::CheckpointChanged);
        }
        if !expected_total.is_none_or(|v| v == count) {
            return Err(Error::PublicTotalChanged);
        }
        checkpoint = Some(id.to_owned());
        expected_total = Some(count);
        for public in page["items"].as_array().ok_or(Error::MissingPublicItems)? {
            let Some(&index) = public["raw_index"].as_u64().and_then(|n| by_raw.get(&n)) else {
                continue;
            };
            let item = &items[index];
            if !(public["body"]["type"] == "image_reference"
                && public["prompt_id"].as_str().is_some()
                && public["prompt_id"] == item["prompt_id"]
                && public["lineage"].as_str().is_some_and(|s| !s.is_empty())
                && public["body"]["attachment"]["media_type"] == item["media_type"]
                && public["body"]["attachment"]["byte_length"] == item["file_size_bytes"])
            {
                return Err(Error::ImageIdentityMismatch);
            }
            if found.iter().any(|(i, _)| *i == index) {
                return Err(Error::DuplicatePublicImage);
            }
            found.push((index, public["body"]["attachment"].clone()));
        }
        if found.len() == targets.len() || page["next_page"].is_null() {
            break;
        }
        let next = page["next_page"]
            .as_str()
            .filter(|s| safe_page_token(s))
            .ok_or(Error::InvalidPageToken)?;
        if !seen_tokens.insert(next.to_owned()) {
            return Err(Error::RepeatedPageToken);
        }
        token = next.to_owned();
    }
    // The public checkpoint has no revision field. Bracket its capture with
    // the internal snapshot revision, and require the same session and total.
    let check = daemon.get("/history?offset=0&limit=1").await?;
    if !(revision.is_some()
        && total.is_some()
        && check["session_id"] == session
        && check["history_revision"].as_u64().map(HistoryRevision) == revision
        && check["total_projected_items"].as_u64() == total
        && check["offset"].as_u64() == Some(0))
    {
        return Err(Error::HistoryChanged);
    }
    Ok(found)
}

async fn fetch_image(
    daemon: &crate::Daemon,
    attachment: &Value,
    remaining: usize,
) -> Result<Value> {
    let id = attachment["artifact_id"]
        .as_str()
        .filter(|s| safe_token(s))
        .ok_or(Error::InvalidArtifact)?;
    let mime = attachment["media_type"]
        .as_str()
        .ok_or(Error::MissingMediaType)?;
    if !(attachment["availability"] == "available"
        && matches!(
            mime,
            "image/png" | "image/jpeg" | "image/gif" | "image/webp"
        ))
    {
        return Err(Error::UnsupportedImage);
    }
    let length = attachment["byte_length"]
        .as_u64()
        .ok_or(Error::MissingSize)?;
    if length == 0 || length > MAX_IMAGE_BYTES.min(remaining) as u64 {
        return Err(Error::ImageTooLarge);
    }
    let mut bytes = Vec::new();
    for _ in 0..MAX_CHUNKS {
        let chunk = daemon
            .get(&format!("/attachments/{id}?offset={}", bytes.len()))
            .await?;
        append_chunk(&mut bytes, &chunk, id, mime, length)?;
        if bytes.len() as u64 == length {
            return Ok(json!({"type":"image", "mimeType":mime, "data":STANDARD.encode(bytes)}));
        }
    }
    Err(Error::TooManyImageChunks)
}

fn append_chunk(
    bytes: &mut Vec<u8>,
    chunk: &Value,
    id: &str,
    mime: &str,
    length: u64,
) -> Result<()> {
    // The attachment route uses octet-stream without a media hint. The
    // checkpoint already bound the MIME type to this artifact and prompt.
    if !(chunk["artifact_id"] == id
        && (chunk["media_type"] == mime || chunk["media_type"] == "application/octet-stream")
        && chunk["total_length"].as_u64() == Some(length)
        && chunk["offset"].as_u64() == Some(bytes.len() as u64))
    {
        return Err(Error::InvalidImageChunk);
    }
    let data = chunk["data_base64"]
        .as_str()
        .ok_or(Error::MissingChunkData)?;
    if data.len() > (length as usize).div_ceil(3) * 4 {
        return Err(Error::OversizedChunk);
    }
    let decoded = STANDARD.decode(data)?;
    if decoded.is_empty() || decoded.len() > length as usize - bytes.len() {
        return Err(Error::InvalidChunkLength);
    }
    bytes.extend(decoded);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn targets_only_images_for_visible_human_prompts() {
        let items = vec![
            json!({"type":"image_reference","prompt_id":"a","path":"/not/read"}),
            json!({"type":"user","prompt_id":"a","kind":"human"}),
            json!({"type":"image_reference","prompt_id":"b"}),
            json!({"type":"user","prompt_id":"b","kind":"reiterated"}),
            json!({"type":"image_reference","prompt_id":"c"}),
        ];
        let targets = targets(&items);
        assert_eq!(targets.len(), 1);
        assert_eq!(targets[&0]["text"], "[Image unavailable]");
    }

    #[test]
    fn chunks_require_identity_progress_and_length() {
        let mut bytes = Vec::new();
        let mut chunk = json!({"artifact_id":"abc","media_type":"image/png","total_length":3,"offset":0,"data_base64":"YWI="});
        append_chunk(&mut bytes, &chunk, "abc", "image/png", 3).unwrap();
        assert_eq!(bytes, b"ab");
        assert!(append_chunk(&mut bytes, &chunk, "abc", "image/png", 3).is_err());
        chunk["offset"] = json!(2);
        chunk["data_base64"] = json!("Yw==");
        chunk["media_type"] = json!("application/octet-stream");
        append_chunk(&mut bytes, &chunk, "abc", "image/png", 3).unwrap();
        assert_eq!(bytes, b"abc");
        assert!(!safe_token("../bad"));
        assert!(!safe_token("x?y"));
        assert!(safe_page_token("claims.mac"));
        assert!(!safe_page_token("claims.mac.extra"));
    }

    #[test]
    fn invalid_base64_preserves_decode_error() {
        let mut bytes = Vec::new();
        let chunk = json!({"artifact_id":"abc","media_type":"image/png","total_length":3,"offset":0,"data_base64":"!!!!"});
        let error = append_chunk(&mut bytes, &chunk, "abc", "image/png", 3)
            .expect_err("invalid base64 must fail");
        assert!(matches!(error, Error::Base64(_)));
        assert!(bytes.is_empty());
    }
}
