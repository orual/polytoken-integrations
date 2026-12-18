use serde::{Deserialize, Serialize};
use std::{collections::HashMap, sync::Arc};

#[derive(Default)]
pub struct Fingerprints(pub(super) Vec<Vec<[u8; 32]>>);

#[derive(Deserialize)]
#[cfg_attr(
    feature = "ts-rs",
    derive(ts_rs::TS),
    ts(rename = "AttributionDiffLine")
)]
#[serde(tag = "kind", content = "text", rename_all = "lowercase")]
pub enum DiffLine {
    Added(String),
    Context(String),
    Removed(String),
    Hunk(String),
}

#[derive(Default, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS), ts(rename = "AttributionLines"))]
pub struct LineMatch {
    pub exact: Vec<usize>,
    pub partial: Vec<usize>,
}

impl Fingerprints {
    pub fn match_lines(
        &self,
        document: &str,
        previews: &[Option<Arc<[DiffLine]>>],
    ) -> Vec<LineMatch> {
        let mut hits = Vec::with_capacity(self.0.len());
        if self.0.is_empty() {
            return hits;
        }
        let mut exact = HashMap::new();
        let mut positions = HashMap::new();
        let mut lines = Vec::new();
        let partial = previews.iter().flatten().any(|diff| !diff.is_empty());
        for (i, line) in document.lines().enumerate() {
            exact
                .entry(super::fingerprint(line))
                .and_modify(|p| *p = None)
                .or_insert(Some(i));
            if partial {
                let text = trim(line);
                lines.push(text);
                positions
                    .entry(text)
                    .and_modify(|p| *p = None)
                    .or_insert(Some(i));
            }
        }
        let mut owners = vec![None; lines.len()];
        for hashes in &self.0 {
            let mut hit = LineMatch::default();
            hit.exact.extend(
                hashes
                    .iter()
                    .filter_map(|hash| exact.get(hash).copied().flatten()),
            );
            hit.exact.sort_unstable();
            hit.exact.dedup();
            if partial {
                for &line in &hit.exact {
                    owners[line] = Some(Owner::Blocked);
                }
            }
            hits.push(hit);
        }
        for (i, preview) in previews.iter().take(hits.len()).enumerate() {
            let Some(diff) = preview else { continue };
            for hunk in diff.split(|line| matches!(line, DiffLine::Hunk(_))) {
                let mut block = hunk
                    .iter()
                    .filter_map(|line| match line {
                        DiffLine::Added(text) => Some((trim(text), true)),
                        DiffLine::Context(text) => Some((trim(text), false)),
                        _ => None,
                    })
                    .peekable();
                let mut previous = None;
                while let Some((text, added)) = block.next() {
                    let before = previous.replace(text);
                    if !added || !text.chars().any(char::is_alphanumeric) {
                        continue;
                    }
                    let after = block.peek().map(|&(text, _)| text);
                    let target = match positions.get(text) {
                        Some(pos) => *pos,
                        None => anchored(before, after, &positions).filter(|&pos| {
                            lines.get(pos).is_some_and(|line| {
                                positions[line] == Some(pos) && similar(text, line)
                            })
                        }),
                    };
                    if let Some(pos) = target {
                        owners[pos] = Some(if owners[pos].is_some() {
                            Owner::Blocked
                        } else {
                            Owner::Edit(i)
                        });
                    }
                }
            }
        }
        for (line, owner) in owners.into_iter().enumerate() {
            if let Some(Owner::Edit(i)) = owner {
                hits[i].partial.push(line);
            }
        }
        hits
    }
}

#[derive(Clone, Copy)]
enum Owner {
    Edit(usize),
    Blocked,
}

fn trim(line: &str) -> &str {
    line.trim_matches(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
}

fn anchored(
    before: Option<&str>,
    after: Option<&str>,
    positions: &HashMap<&str, Option<usize>>,
) -> Option<usize> {
    let anchor = |text: &str| {
        if !text.chars().any(char::is_alphanumeric) {
            return None;
        }
        positions.get(text).copied().flatten()
    };
    match (before.and_then(anchor), after.and_then(anchor)) {
        (Some(a), Some(b)) if a + 2 != b => None,
        (Some(a), _) => Some(a + 1),
        (_, Some(b)) => b.checked_sub(1),
        _ => None,
    }
}

fn similar(a: &str, b: &str) -> bool {
    if a.is_ascii() && b.is_ascii() {
        return similar_units(a.as_bytes(), b.as_bytes());
    }
    similar_units(
        &a.encode_utf16().collect::<Vec<_>>(),
        &b.encode_utf16().collect::<Vec<_>>(),
    )
}

fn similar_units<T: Eq>(a: &[T], b: &[T]) -> bool {
    let prefix = a.iter().zip(b).take_while(|(x, y)| x == y).count();
    let suffix = a[prefix..]
        .iter()
        .rev()
        .zip(b[prefix..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let common = prefix + suffix;
    common >= 10 && common * 10 >= a.len().max(b.len()) * 7
}
