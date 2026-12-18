use arborium::tree_sitter::{Node, Parser, Tree};
use std::collections::{BTreeSet, HashMap};

fn parse(language: &str, source: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser
        .set_language(&arborium::get_language(language)?)
        .ok()?;
    let tree = parser.parse(source, None)?;
    (!tree.root_node().has_error()).then_some(tree)
}

pub(super) fn possible_targets(command: &str) -> BTreeSet<&str> {
    let mut paths = BTreeSet::new();
    match invocation(command) {
        Some(Invocation::Sed(args)) => sed(&args, &mut paths),
        Some(Invocation::Python(code)) => python(code, &mut paths),
        None => {}
    }
    paths
}

enum Invocation<'a> {
    Sed(Vec<&'a str>),
    Python(&'a str),
}

// Only accept a single foreground command. Don't follow pipes, command lists,
// shell expansion or references to external scripts.
fn invocation(command: &str) -> Option<Invocation<'_>> {
    if command.len() > 256 * 1024 || !(command.starts_with("sed") || command.starts_with("python"))
    {
        return None;
    }
    let tree = parse("bash", command)?;
    let root = tree.root_node();
    let mut cmd = root.named_child(0)?;
    if root.named_child_count() != 1 || !matches!(&command[cmd.end_byte()..], "" | ";") {
        return None;
    }
    let mut script = None;
    if cmd.kind() == "redirected_statement" {
        let redirect = cmd.child_by_field_name("redirect")?;
        if redirect.kind() != "heredoc_redirect" || redirect.named_child_count() != 3 {
            return None;
        }
        let delimiter = &command[redirect.named_child(0)?.byte_range()];
        let body = redirect.named_child(1)?;
        let source = &command[body.byte_range()];
        if body.kind() != "heredoc_body"
            || (quoted(delimiter).is_none() && source.contains(['$', '`', '\\']))
        {
            return None;
        }
        script = Some(source);
        cmd = cmd.child_by_field_name("body")?;
    }
    if cmd.kind() != "command" || cmd.child_by_field_name("redirect").is_some() {
        return None;
    }
    let name = cmd.child_by_field_name("name")?;
    let args: Vec<_> = cmd
        .children_by_field_name("argument", &mut cmd.walk())
        .map(|node| &command[node.byte_range()])
        .collect();
    match &command[name.byte_range()] {
        "sed" if script.is_none() => Some(Invocation::Sed(args)),
        "python" | "python3" => {
            let code = match (args.as_slice(), script) {
                ([] | ["-"], Some(body)) => body,
                (["-c", source], None) => quoted(source)?,
                _ => return None,
            };
            Some(Invocation::Python(code))
        }
        _ => None,
    }
}

fn quoted(value: &str) -> Option<&str> {
    if let Some(inner) = value.strip_prefix('\'').and_then(|v| v.strip_suffix('\'')) {
        return (!inner.contains('\'')).then_some(inner);
    }
    let inner = value.strip_prefix('"')?.strip_suffix('"')?;
    (!inner.contains(['"', '\\', '$', '`'])).then_some(inner)
}

fn sed<'a>(args: &[&'a str], paths: &mut BTreeSet<&'a str>) {
    let mut inplace = false;
    let mut expression = false;
    let mut args = args.iter().copied().peekable();
    while let Some(&arg) = args.peek() {
        if expression && !arg.starts_with('-') {
            break;
        }
        args.next();
        match arg {
            "-i" | "--in-place" | "-Ei" | "-ri" => {
                inplace = true;
                if matches!(args.peek().copied(), Some("''" | "\"\"")) {
                    args.next();
                }
            }
            s if s.starts_with("-i.") || s.starts_with("--in-place=") => inplace = true,
            "-E" | "-r" | "-n" => {}
            "-e" | "--expression" => {
                if args.next().is_none() {
                    return;
                }
                expression = true;
            }
            "--" => {
                if !expression {
                    args.next();
                }
                break;
            }
            s if s.starts_with('-') => return,
            _ => expression = true,
        }
    }
    if inplace && !args.clone().any(|s| s.starts_with('-')) {
        paths.extend(args.filter_map(super::destination));
    }
}

fn python<'a>(code: &'a str, paths: &mut BTreeSet<&'a str>) {
    if code.contains("chdir") || !(code.contains("write") || code.contains("open")) {
        return;
    }
    let Some(tree) = parse("python", code) else {
        return;
    };
    let mut bindings = HashMap::new();
    let text = |node: Node| &code[node.byte_range()];
    let root = tree.root_node();
    for statement in root.named_children(&mut root.walk()) {
        let mut expr = statement;
        match statement.kind() {
            "with_statement" => {
                let Some(value) = statement
                    .named_child(0)
                    .and_then(|clause| clause.named_child(0))
                    .and_then(|item| item.child_by_field_name("value"))
                else {
                    continue;
                };
                expr = value;
                if expr.kind() == "as_pattern" {
                    let Some(call) = expr.named_child(0) else {
                        continue;
                    };
                    expr = call;
                }
            }
            "call" | "assignment" => {}
            "import_statement" | "import_from_statement" | "comment" | "assert_statement" => {
                continue;
            }
            _ => {
                bindings.clear();
                continue;
            }
        }
        if expr.kind() == "assignment" {
            let Some(left) = expr.child_by_field_name("left") else {
                continue;
            };
            let Some(right) = expr.child_by_field_name("right") else {
                continue;
            };
            let path = python_path(right, code, &bindings);
            bindings.remove(text(left));
            if let Some(path) = path {
                bindings.insert(text(left), path);
            }
            expr = right;
        }
        if let Some(path) = write_target(expr, code).and_then(|n| python_path(n, code, &bindings)) {
            paths.insert(path);
        }
    }
}

fn write_target<'tree>(mut call: Node<'tree>, code: &str) -> Option<Node<'tree>> {
    let mut function = call.child_by_field_name("function")?;
    if let Some(method) = function.child_by_field_name("attribute")
        && matches!(&code[method.byte_range()], "write" | "writelines")
    {
        call = function.child_by_field_name("object")?;
        function = call.child_by_field_name("function")?;
    }
    let args = call.child_by_field_name("arguments")?;
    if &code[function.byte_range()] == "open" && writable(args, 1, code) {
        return args.named_child(0);
    }
    let method = function.child_by_field_name("attribute")?;
    match &code[method.byte_range()] {
        "write_text" | "write_bytes" => function.child_by_field_name("object"),
        "open" if writable(args, 0, code) => function.child_by_field_name("object"),
        _ => None,
    }
}

fn writable(args: Node, index: u32, code: &str) -> bool {
    let Some(mut mode) = args.named_child(index) else {
        return false;
    };
    if mode.kind() == "keyword_argument" {
        let Some(name) = mode.child_by_field_name("name") else {
            return false;
        };
        if &code[name.byte_range()] != "mode" {
            return false;
        }
        let Some(value) = mode.child_by_field_name("value") else {
            return false;
        };
        mode = value;
    }
    mode.kind() == "string"
        && code[mode.byte_range()]
            .trim_matches(['\'', '"'])
            .starts_with(['w', 'a', 'x'])
}

fn python_path<'a>(
    mut node: Node,
    code: &'a str,
    bindings: &HashMap<&str, &'a str>,
) -> Option<&'a str> {
    if node.kind() == "call" {
        let name = node.child_by_field_name("function")?;
        if !matches!(&code[name.byte_range()], "Path" | "pathlib.Path") {
            return None;
        }
        let args = node.child_by_field_name("arguments")?;
        if args.named_child_count() != 1 {
            return None;
        }
        node = args.named_child(0)?;
    }
    let raw = &code[node.byte_range()];
    match node.kind() {
        "identifier" => bindings.get(raw).copied(),
        "string" if raw.starts_with(['\'', '"']) && !raw.contains('\\') => super::destination(raw),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn in_place_sed_only_reports_operands() {
        for command in [
            "sed -i 's/from/to/g' a 'dir/b file'",
            "sed -i.bak -e 's/from/to/' -e 's/other/new/' -- a 'dir/b file'",
            "sed -i '' 's/from/to/' a 'dir/b file'",
        ] {
            assert_eq!(
                possible_targets(command),
                BTreeSet::from(["a", "dir/b file"]),
                "{command}"
            );
        }
    }

    #[test]
    fn python_tracks_literal_write_targets() {
        let guarded = "python3 - <<PY\np=Path('src/a')\ns=p.read_text()\nassert 'x' in s\np.write_text(s.replace('x', 'y'))\nPY";
        assert_eq!(possible_targets(guarded), BTreeSet::from(["src/a"]));
        let command = "python3 - <<'PY'\nfrom pathlib import Path\np = Path('a')\ns = p.read_text()\np.write_text(s.replace('x', 'y'))\nwith open('b', mode='wb') as out:\n    out.write(data)\nPY";
        assert_eq!(possible_targets(command), BTreeSet::from(["a", "b"]));
        assert_eq!(
            possible_targets("python -c 'pathlib.Path(\"one\").write_bytes(data)'"),
            BTreeSet::from(["one"])
        );
        assert_eq!(
            possible_targets("python3 -c \"open('a', 'a')\""),
            BTreeSet::from(["a"])
        );
    }

    #[test]
    fn excludes_reads_and_unresolved_destinations() {
        for command in [
            "sed -n '1p' a",
            "sed -i 's/x/y/' \"$file\"",
            "sed -i 's/x/y/' *.txt",
            "sed -i 's/x/y/' a || true",
            "python -c 'p = Path(\"x\"); p = resolve(); p.write_text(data)'",
            "python3 -c 'open(\"foo\", \"r\"); Path(\"bar\").read_text()'",
            "python3 -c 'Path(f\"{name}\").write_text(data)'",
            "python3 - <<'PY'\n# open('a', 'w')\nprint(\"open('b','w')\")\nPY",
            "python3 script.py a",
            "python3 - <<PY\nopen('$file', 'w')\nPY",
            "python3 -c 'os.chdir(\"other\");open(\"a\", \"w\")'",
        ] {
            assert!(possible_targets(command).is_empty(), "{command}");
        }
    }
}
