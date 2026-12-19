use std::{
    cell::RefCell,
    sync::{Arc, LazyLock},
};

use arborium::{
    GrammarStore, Highlighter,
    advanced::{CompiledGrammar, GrammarConfig},
    lang_fsharp, lang_perl,
};
use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts-rs", derive(ts_rs::TS))]
pub struct Span {
    pub start: u32,
    pub end: u32,
    pub kind: String,
}

static GRAMMARS: LazyLock<Arc<GrammarStore>> = LazyLock::new(|| Arc::new(GrammarStore::new()));

thread_local! {
    static HIGHLIGHTER: RefCell<Highlighter> = RefCell::new(Highlighter::with_store(GRAMMARS.clone()));
}

/// Highlights a language name or file path, returning UTF-16 ranges.
///
/// Unknown languages return an empty vector. Ranges are ordered and do not
/// overlap; unhighlighted text is omitted.
pub fn highlight(language: &str, source: &str) -> Result<Vec<Span>, arborium::Error> {
    let language = language
        .split_whitespace()
        .next()
        .unwrap_or("")
        .to_lowercase();
    let Some(language) = arborium::detect_language(&language) else {
        return Ok(Vec::new());
    };
    if arborium::get_language(language).is_none() {
        return Ok(Vec::new());
    }
    // Arborium 2.18.2 queries children of abstract supertypes that its
    // Tree-sitter runtime rejects. Prefer the upstream queries once fixed.
    if matches!(language, "fsharp" | "perl") && GRAMMARS.get(language).is_none() {
        let config = if language == "fsharp" {
            GrammarConfig {
                language: lang_fsharp::language().into(),
                highlights_query: &lang_fsharp::HIGHLIGHTS_QUERY
                    .replace("(_type\n", "(simple_type\n"),
                injections_query: lang_fsharp::INJECTIONS_QUERY,
                locals_query: lang_fsharp::LOCALS_QUERY,
            }
        } else {
            GrammarConfig {
                language: lang_perl::language().into(),
                highlights_query: &lang_perl::HIGHLIGHTS_QUERY
                    .replace("(postfix_deref ", "(_ ")
                    .replace("(slices\n", "(_\n"),
                injections_query: lang_perl::INJECTIONS_QUERY,
                locals_query: lang_perl::LOCALS_QUERY,
            }
        };
        if let Ok(grammar) = CompiledGrammar::new(config) {
            GRAMMARS.insert(language, Arc::new(grammar));
        }
    }
    HIGHLIGHTER.with_borrow_mut(|highlighter| {
        let spans = highlighter.highlight_spans(language, source)?;
        let tokens = arborium_highlight::spans_to_flat_tokens(source, spans);
        let mut byte_offset = 0;
        let mut utf16_offset = 0;
        let mut ranges = Vec::with_capacity(tokens.len());
        for token in tokens {
            let start = token.start as usize;
            let end = token.end as usize;
            utf16_offset += source[byte_offset..start].encode_utf16().count() as u32;
            let utf16_start = utf16_offset;
            utf16_offset += source[start..end].encode_utf16().count() as u32;
            byte_offset = end;
            ranges.push(Span {
                start: utf16_start,
                end: utf16_offset,
                kind: arborium_theme::tag_to_name(token.tag)
                    .unwrap_or(token.tag)
                    .into(),
            });
        }
        Ok(ranges)
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn highlights_utf16_and_filenames() {
        let source = "// 😀\nfn main() {}";
        let ranges = highlight("src/main.rs", source).expect("Rust grammar loads");
        let keyword = ranges
            .iter()
            .find(|span| span.kind == "keyword")
            .expect("fn is highlighted");
        assert_eq!((keyword.start, keyword.end), (6, 8));
        assert_eq!(
            highlight("unknown", source).expect("unknown language is plain text"),
            vec![]
        );
        assert!(
            highlight("nginx", "server { listen 8080; }")
                .expect("unbundled language is plain text")
                .is_empty()
        );
    }

    #[test]
    fn highlights_multiline_nix() {
        let source = "let x = ''\nhello\nworld\n''; in x";
        let ranges = highlight("nix", source).expect("Nix grammar loads");
        assert!(
            ranges
                .iter()
                .any(|span| span.kind == "string" && span.end - span.start > 10)
        );
    }

    #[test]
    fn highlights_code_fences_and_diff_extensions() {
        for (language, source) in [
            ("nix", "let x = 1; in x"),
            ("rust", "fn main() {}"),
            ("typescript", "const x: number = 1;"),
            ("tsx", "const x = <div />;"),
            ("javascript", "const x = 1;"),
            ("python", "def f(): pass"),
            ("bash", "echo hello"),
            ("json", "{\"x\": true}"),
            ("yaml", "x: true"),
            ("toml", "x = true"),
            ("css", "body { color: red; }"),
            ("html", "<div>hello</div>"),
            ("main.go", "package main\nfunc main() {}"),
            ("svelte", "<script>let x = 1;</script><p>{x}</p>"),
            ("sql", "SELECT name FROM accounts;"),
            ("cpp", "int main() { return 0; }"),
            ("zig", "const x: u32 = 42;"),
            ("fsharp", "let answer: int = 42"),
            ("perl", "my $answer = 42;"),
        ] {
            let ranges = highlight(language, source).expect("grammar loads");
            assert!(
                !ranges.is_empty(),
                "{language} produced no highlighted ranges"
            );
        }
    }
}
