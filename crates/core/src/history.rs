use serde_json::Value;
use std::future::Future;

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

#[derive(Default)]
pub struct HistoryPages {
    pub revision: Option<u64>,
    pub total: Option<u64>,
    pub items: Vec<Value>,
}

pub async fn snapshot_pages(daemon: &Daemon, id: &str) -> Result<HistoryPages> {
    read_pages(id, |offset| async move {
        Ok(daemon
            .get(&format!("/history?offset={offset}&limit={PAGE_SIZE}"))
            .await?)
    })
    .await
}

async fn read_pages<F, Fut>(id: &str, mut get_page: F) -> Result<HistoryPages>
where
    F: FnMut(usize) -> Fut,
    Fut: Future<Output = Result<Value>>,
{
    for attempt in 0..SNAPSHOT_ATTEMPTS {
        let mut pages = HistoryPages::default();
        loop {
            let page = get_page(pages.items.len()).await?;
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
    fn push(&mut self, id: &str, page: Value) -> Result<bool> {
        if page["session_id"] != id {
            return Err(Error::SessionMismatch);
        }
        let revision = page["history_revision"]
            .as_u64()
            .ok_or(Error::MissingRevision)?;
        let total = page["total_projected_items"]
            .as_u64()
            .ok_or(Error::MissingTotal)?;
        if page["offset"].as_u64() != Some(self.items.len() as u64) {
            return Err(Error::UnexpectedOffset);
        }
        if !self.revision.is_none_or(|r| r == revision) || !self.total.is_none_or(|t| t == total) {
            return Err(Error::Changed);
        }
        let items = page["items"].as_array().ok_or(Error::MissingItems)?;
        if items.len() > PAGE_SIZE {
            return Err(Error::InvalidPageSize);
        }
        let end = (self.items.len() as u64)
            .checked_add(items.len() as u64)
            .ok_or(Error::LengthOverflow)?;
        if end > total || (end != total && items.is_empty()) {
            return Err(Error::IncompletePage);
        }
        self.revision = Some(revision);
        self.total = Some(total);
        self.items.extend(items.iter().cloned());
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
    async fn changed_history_restarts_from_zero_without_mixing_revisions() {
        let responses = RefCell::new(VecDeque::from([
            page(0, 2, 1, json!(["old"])),
            page(1, 3, 2, json!(["changed"])),
            page(0, 3, 2, json!(["new"])),
            page(1, 3, 2, json!(["second", "third"])),
        ]));
        let offsets = RefCell::new(Vec::new());
        let result = read_pages("s", |offset| {
            offsets.borrow_mut().push(offset);
            ready(Ok(responses
                .borrow_mut()
                .pop_front()
                .expect("expected page")))
        })
        .await
        .expect("stable history is returned");
        assert_eq!(*offsets.borrow(), [0, 1, 0, 1]);
        assert_eq!(result.revision, Some(2));
        assert_eq!(result.items, ["new", "second", "third"]);
    }

    #[tokio::test]
    async fn retries_are_bounded_and_other_errors_are_not_retried() {
        let calls = RefCell::new(0);
        let error = read_pages("s", |offset| {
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
        let error = read_pages("s", |_| {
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
