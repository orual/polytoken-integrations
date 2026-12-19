use serde_json::Value;
use std::future::Future;

pub mod images;

use crate::Daemon;

const PAGE_SIZE: usize = 128;
const SNAPSHOT_ATTEMPTS: usize = 4;

#[derive(Debug, thiserror::Error)]
pub enum Error {
    #[error(transparent)]
    Daemon(#[from] crate::Error),
    #[error("History changed during replay")]
    Changed,
    #[error("History session ID mismatch")]
    SessionMismatch,
    #[error("Missing history revision")]
    MissingRevision,
    #[error("Missing history total")]
    MissingTotal,
    #[error("Unexpected history offset")]
    UnexpectedOffset,
    #[error("Missing history items")]
    MissingItems,
    #[error("Invalid history page size")]
    InvalidPageSize,
    #[error("History length overflow")]
    LengthOverflow,
    #[error("Incomplete history page")]
    IncompletePage,
}

type Result<T> = std::result::Result<T, Error>;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct HistoryRevision(pub u64);

#[derive(Default)]
pub struct HistoryPages {
    pub offset: usize,
    pub revision: Option<HistoryRevision>,
    pub total: Option<u64>,
    pub items: Vec<Value>,
}

pub async fn snapshot_pages(daemon: &Daemon, id: &str) -> Result<HistoryPages> {
    snapshot_from(daemon, id, 0).await
}

pub async fn page_before(
    daemon: &Daemon,
    id: &str,
    before: u32,
    revision: HistoryRevision,
) -> Result<Option<HistoryPages>> {
    if before == 0 {
        return Ok(None);
    }
    let offset = before.saturating_sub(PAGE_SIZE as u32);
    let limit = before - offset;
    let page = match daemon
        .get(&format!("/history?offset={offset}&limit={limit}"))
        .await
    {
        Err(crate::Error::HttpStatus(reqwest::StatusCode::BAD_REQUEST)) => return Ok(None),
        result => result?,
    };
    validate_before(id, before, revision, page)
}

fn validate_before(
    id: &str,
    before: u32,
    revision: HistoryRevision,
    page: Value,
) -> Result<Option<HistoryPages>> {
    let offset = before.saturating_sub(PAGE_SIZE as u32) as usize;
    let mut pages = HistoryPages {
        offset,
        ..Default::default()
    };
    pages.push(id, page)?;
    if pages.revision != Some(revision)
        || pages.total.is_some_and(|total| total < u64::from(before))
    {
        return Ok(None);
    }
    let expected = before as usize - offset;
    if pages.items.len() != expected {
        return Err(Error::IncompletePage);
    }
    Ok(Some(pages))
}

/// The count hint only selects a starting offset. The returned suffix must
/// still reach the end of a single revision, even if new rows arrived.
pub async fn recent_pages(daemon: &Daemon, id: &str) -> Result<HistoryPages> {
    // The first page can contain large tool results. Only ask for the
    // session marker while discovering where the last page starts.
    let first = daemon.get("/history?offset=0&limit=1").await?;
    let mut pages = HistoryPages::default();
    if pages.push(id, first)? {
        return Ok(pages);
    }
    let total = pages.total.ok_or(Error::MissingTotal)?;
    let offset =
        u32::try_from(total.saturating_sub(PAGE_SIZE as u64)).map_err(|_| Error::LengthOverflow)?;
    drop(pages);
    snapshot_from(daemon, id, offset).await
}

/// Reads a stable suffix, including the caller's boundary row for comparison.
/// A concurrent rewind can invalidate the offset; retry from the beginning.
pub async fn snapshot_from(daemon: &Daemon, id: &str, offset: u32) -> Result<HistoryPages> {
    read_pages(id, offset as usize, |offset| async move {
        Ok(daemon
            .get(&format!("/history?offset={offset}&limit={PAGE_SIZE}"))
            .await?)
    })
    .await
}

async fn read_pages<F, Fut>(id: &str, mut offset: usize, mut get_page: F) -> Result<HistoryPages>
where
    F: FnMut(usize) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    for attempt in 0..SNAPSHOT_ATTEMPTS {
        let mut pages = HistoryPages {
            offset,
            ..Default::default()
        };
        loop {
            let next = offset
                .checked_add(pages.items.len())
                .ok_or(Error::LengthOverflow)?;
            let page = match get_page(next).await {
                Err(Error::Daemon(crate::Error::HttpStatus(reqwest::StatusCode::BAD_REQUEST)))
                    if offset != 0 && attempt + 1 < SNAPSHOT_ATTEMPTS =>
                {
                    offset = 0;
                    break;
                }
                page => page?,
            };
            match pages.push(id, page) {
                Ok(true) => return Ok(pages),
                Ok(false) => {}
                Err(Error::Changed) if attempt + 1 < SNAPSHOT_ATTEMPTS => {
                    break;
                }
                Err(error) => return Err(error),
            }
        }
    }
    unreachable!("the last attempt returns a snapshot or an error")
}

impl HistoryPages {
    fn push(&mut self, id: &str, mut page: Value) -> Result<bool> {
        if page["session_id"] != id {
            return Err(Error::SessionMismatch);
        }
        let revision = page["history_revision"]
            .as_u64()
            .map(HistoryRevision)
            .ok_or(Error::MissingRevision)?;
        let total = page["total_projected_items"]
            .as_u64()
            .ok_or(Error::MissingTotal)?;
        let start = self
            .offset
            .checked_add(self.items.len())
            .ok_or(Error::LengthOverflow)?;
        if page["offset"].as_u64() != Some(start as u64) {
            return Err(Error::UnexpectedOffset);
        }
        if !self.revision.is_none_or(|r| r == revision) || !self.total.is_none_or(|t| t == total) {
            return Err(Error::Changed);
        }
        let Some(Value::Array(items)) = page.get_mut("items") else {
            return Err(Error::MissingItems);
        };
        if items.len() > PAGE_SIZE {
            return Err(Error::InvalidPageSize);
        }
        let end = (start as u64)
            .checked_add(items.len() as u64)
            .ok_or(Error::LengthOverflow)?;
        if end > total || (end != total && items.is_empty()) {
            return Err(Error::IncompletePage);
        }
        self.revision = Some(revision);
        self.total = Some(total);
        if self.items.is_empty() {
            self.items = std::mem::take(items);
        } else {
            self.items.append(items);
        }
        Ok(end == total)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::{cell::RefCell, collections::VecDeque, future::ready};

    fn page(offset: usize, total: usize, revision: u64, items: Value) -> Value {
        json!({"session_id":"s", "offset":offset, "total_projected_items":total,
            "history_revision":revision, "items":items})
    }

    #[test]
    fn pagination_validates_identity_revision_and_progress() {
        let mut pages = HistoryPages::default();
        assert!(!pages.push("s", page(0, 2, 1, json!([{}]))).unwrap());
        assert!(pages.push("s", page(1, 2, 2, json!([{}]))).is_err());
        assert!(pages.push("other", page(1, 2, 1, json!([{}]))).is_err());
        assert!(pages.push("s", page(1, 2, 1, json!([]))).is_err());
        assert!(pages.push("s", page(1, 2, 1, json!([{}]))).unwrap());
        assert!(
            HistoryPages::default()
                .push("s", page(0, 0, 1, json!([])))
                .unwrap()
        );
    }

    #[tokio::test]
    async fn rewind_invalidating_a_suffix_discards_partial_pages() {
        let mut offsets = Vec::new();
        let pages = read_pages("s", 200, |offset| {
            offsets.push(offset);
            ready(match offset {
                200 => Ok(page(200, 202, 2, json!(["old"]))),
                201 => Err(Error::Daemon(crate::Error::HttpStatus(
                    reqwest::StatusCode::BAD_REQUEST,
                ))),
                0 => Ok(page(0, 1, 3, json!(["new"]))),
                _ => panic!("unexpected offset {offset}"),
            })
        })
        .await
        .expect("rewound history is readable");
        assert_eq!(offsets, [200, 201, 0]);
        assert_eq!(pages.offset, 0);
        assert_eq!(pages.items, ["new"]);
    }

    #[test]
    fn earlier_page_requires_the_requested_revision_and_contiguous_rows() {
        let rows: Vec<_> = (72..200).collect();
        let result = validate_before("s", 200, HistoryRevision(3), page(72, 220, 3, json!(rows)))
            .expect("valid earlier page")
            .expect("revision matches");
        assert_eq!(result.offset, 72);
        assert_eq!(result.items.len(), 128);
        assert_eq!(result.items[0], 72);
        assert_eq!(result.items[127], 199);
        assert!(
            validate_before("s", 200, HistoryRevision(2), page(72, 220, 3, json!(rows)))
                .expect("valid page")
                .is_none()
        );
        assert!(matches!(
            validate_before("s", 200, HistoryRevision(3), page(72, 220, 3, json!([72]))),
            Err(Error::IncompletePage)
        ));
        assert!(matches!(
            validate_before(
                "other",
                200,
                HistoryRevision(3),
                page(72, 220, 3, json!(rows))
            ),
            Err(Error::SessionMismatch)
        ));
    }

    #[tokio::test]
    async fn changed_history_restarts_from_zero_without_mixing_revisions() {
        let responses = RefCell::new(VecDeque::from([
            page(0, 2, 1, json!(["old"])),
            page(1, 3, 2, json!(["changed"])),
            page(0, 3, 2, json!(["new"])),
            page(1, 3, 2, json!(["second", "third"])),
        ]));
        let offsets = RefCell::new(Vec::new());
        let result = read_pages("s", 0, |offset| {
            offsets.borrow_mut().push(offset);
            ready(Ok(responses
                .borrow_mut()
                .pop_front()
                .expect("expected page")))
        })
        .await
        .expect("stable history is returned");
        assert_eq!(*offsets.borrow(), [0, 1, 0, 1]);
        assert_eq!(result.revision, Some(HistoryRevision(2)));
        assert_eq!(result.items, ["new", "second", "third"]);
    }

    #[tokio::test]
    async fn retries_are_bounded_and_other_errors_are_not_retried() {
        let calls = RefCell::new(0);
        let error = read_pages("s", 0, |offset| {
            let mut calls = calls.borrow_mut();
            *calls += 1;
            ready(Ok(page(offset, 2, *calls as u64, json!(["item"]))))
        })
        .await
        .err()
        .expect("changing history must eventually fail");
        assert!(matches!(error, Error::Changed));
        assert_eq!(*calls.borrow(), SNAPSHOT_ATTEMPTS * 2);

        let calls = RefCell::new(0);
        let error = read_pages("s", 0, |_| {
            *calls.borrow_mut() += 1;
            ready(Ok(json!({"session_id": "wrong"})))
        })
        .await
        .err()
        .expect("invalid page must fail");
        assert!(matches!(error, Error::SessionMismatch));
        assert_eq!(*calls.borrow(), 1);
    }
}
