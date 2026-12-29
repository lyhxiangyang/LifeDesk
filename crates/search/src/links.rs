use crate::paths::{markdown_path, relative_url, valid_path, wiki_path, VaultPaths};
use crate::text::{Heading, Offsets};
use crate::TextRange;
use pulldown_cmark::{Event, LinkType, Options, Parser, Tag, TagEnd};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::ops::Range;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ReferenceKind {
    Link,
    Image,
    Wiki,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reference {
    pub kind: ReferenceKind,
    pub target: String,
    pub resolved_path: Option<String>,
    pub label: String,
    pub range: TextRange,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum IssueKind {
    Missing,
    Ambiguous,
    UnsafePath,
    External,
    Fragment,
    Embedded,
    Unsupported,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LinkIssue {
    pub kind: IssueKind,
    pub original: String,
    pub range: TextRange,
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReferenceReport {
    pub references: Vec<Reference>,
    pub issues: Vec<LinkIssue>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RewriteReport {
    pub text: String,
    /// Number of source edits, counting a shared reference definition once.
    pub changed: usize,
    pub issues: Vec<LinkIssue>,
}

struct Found {
    reference: Reference,
    // Markdown destination only, or the entire wiki node. An unresolved syntax
    // may still count toward attachment use, but must never become an edit.
    edit: Option<Range<usize>>,
}

pub(crate) struct Parsed {
    pub offsets: Offsets,
    pub content_start: usize,
    pub headings: Vec<Heading>,
    links: Vec<Found>,
    pub(crate) issues: Vec<LinkIssue>,
}

impl Parsed {
    pub(crate) fn report(self) -> ReferenceReport {
        ReferenceReport {
            references: self.links.into_iter().map(|f| f.reference).collect(),
            issues: self.issues,
        }
    }

    fn issue(&mut self, text: &str, span: Range<usize>, kind: IssueKind) {
        self.issues.push(LinkIssue {
            kind,
            original: text[span.clone()].to_string(),
            range: self.offsets.range(span),
        });
    }
}

/// Exclude only leading metadata, even with a BOM or CRLF. Treat an unterminated
/// opening delimiter conservatively so a partial front matter is never edited.
fn body_start(text: &str) -> Option<usize> {
    let body = text.strip_prefix('\u{feff}').unwrap_or(text);
    let mut offset = text.len() - body.len();
    let mut lines = body.split_inclusive('\n');
    let first = lines.next().unwrap_or_default();
    let delimiter = first.trim_end();
    if !matches!(delimiter, "---" | "+++") {
        return Some(offset);
    }
    offset += first.len();
    for line in lines {
        offset += line.len();
        if line.trim_end() == delimiter || (delimiter == "---" && line.trim_end() == "...") {
            return Some(offset);
        }
    }
    None
}

fn options() -> Options {
    Options::ENABLE_TABLES
        | Options::ENABLE_STRIKETHROUGH
        | Options::ENABLE_TASKLISTS
        | Options::ENABLE_FOOTNOTES
        | Options::ENABLE_GFM
        | Options::ENABLE_MATH
}

/// Compare the source spelling with the destination the AST actually parsed.
/// If there is no unique span (e.g. an HTML entity), decline the edit.
fn destination(text: &str, start: usize, target: &str) -> Option<Range<usize>> {
    let tail = text.get(start..)?.trim_start();
    let bracketed = tail.starts_with('<');
    let value = tail.strip_prefix('<').unwrap_or(tail);
    let from = text.len() - value.len();
    let mut chars = value.char_indices().peekable();
    let mut end = from;
    for expected in target.chars() {
        let (_, mut c) = chars.next()?;
        if c == '\\'
            && chars
                .peek()
                .is_some_and(|(_, next)| next.is_ascii_punctuation())
        {
            c = chars.next()?.1;
        }
        if c != expected {
            return None;
        }
        end = chars.peek().map_or(text.len(), |(i, _)| from + i);
    }
    let rest = &text[end..];
    if (bracketed && rest.starts_with('>'))
        || (!bracketed
            && (rest.is_empty() || rest.starts_with(')') || rest.starts_with(char::is_whitespace)))
    {
        Some(from..end)
    } else {
        None
    }
}

// Child offsets, including nested images and inline code, determine exactly
// where the label ends. Never search a label or a quoted title for a URL.
struct MarkdownNode {
    kind: ReferenceKind,
    span: Range<usize>,
    label: Range<usize>,
    target: String,
    link_type: LinkType,
    definition: Option<Range<usize>>,
}

impl MarkdownNode {
    fn finish(self, source: &str, text: &str, parsed: &mut Parsed) {
        if matches!(self.link_type, LinkType::Email | LinkType::Autolink) {
            parsed.issue(text, self.span, IssueKind::External);
            return;
        }
        let path = match markdown_path(source, &self.target) {
            Ok(path) => path,
            Err(kind) => {
                parsed.issue(text, self.span, kind);
                return;
            }
        };
        let edit = if self.link_type == LinkType::Inline && text[self.label.end..].starts_with("](")
        {
            destination(&text[..self.span.end], self.label.end + 2, &self.target)
        } else if let Some(definition) = self.definition {
            let raw = &text[definition.clone()];
            raw.find("]:")
                .and_then(|i| destination(raw, i + 2, &self.target))
                .map(|r| shifted(r, definition.start))
        } else {
            None
        };
        let edit = if self.target.contains(['#', '?']) {
            parsed.issue(text, self.span.clone(), IssueKind::Fragment);
            None
        } else {
            if edit.is_none() {
                parsed.issue(text, self.span.clone(), IssueKind::Unsupported);
            }
            edit
        };
        let reference = Reference {
            kind: self.kind,
            target: self.target,
            resolved_path: Some(path),
            label: text[self.label].to_owned(),
            range: parsed.offsets.range(self.span),
        };
        parsed.links.push(Found { reference, edit });
    }
}

fn shifted(span: Range<usize>, by: usize) -> Range<usize> {
    span.start + by..span.end + by
}

fn markdown(source: &str, text: &str, parsed: &mut Parsed) -> Vec<Range<usize>> {
    let base = parsed.content_start;
    let body = &text[base..];
    let mut events = Parser::new_ext(body, options()).into_offset_iter();
    let mut protected = Vec::new();
    let mut heading = None::<Heading>;
    let mut inline_code = None;
    let mut comment = None;
    let mut fenced = false;
    let mut links = Vec::<MarkdownNode>::new();
    while let Some((event, span)) = events.next() {
        let span = shifted(span, base);
        if matches!(event, Event::End(TagEnd::Link | TagEnd::Image)) {
            if let Some(node) = links.pop() {
                if inline_code.is_none() && comment.is_none() {
                    node.finish(source, text, parsed);
                }
            }
            continue;
        }
        if let Some(parent) = links.last_mut() {
            parent.label.end = parent.label.end.max(span.end);
        }
        match &event {
            Event::Start(Tag::Heading { .. }) => {
                heading = Some(Heading {
                    span: span.clone(),
                    label: String::new(),
                });
            }
            Event::Text(value) | Event::Code(value) => {
                if let Some(h) = &mut heading {
                    h.label.push_str(value);
                }
            }
            Event::End(TagEnd::Heading(_)) => {
                if let Some(h) = heading.take() {
                    parsed.headings.push(h);
                }
            }
            _ => (),
        }
        match event {
            Event::Start(Tag::CodeBlock(_)) => {
                fenced = true;
                protected.push(span);
            }
            Event::End(TagEnd::CodeBlock) => fenced = false,
            Event::Text(_) if !fenced && inline_code.is_none() && links.is_empty() => {
                // Obsidian comments are literal text to a CommonMark parser.
                for (offset, _) in text[span.clone()].match_indices("%%") {
                    let at = span.start + offset;
                    if !escaped(text, at) {
                        if let Some(start) = comment.take() {
                            protected.push(start..at + 2);
                        } else {
                            comment = Some(at);
                        }
                    }
                }
            }
            Event::Code(_) | Event::InlineMath(_) | Event::DisplayMath(_) => protected.push(span),
            Event::Start(Tag::HtmlBlock) | Event::InlineHtml(_) => {
                let raw = &text[span.clone()];
                let lower = raw.to_ascii_lowercase();
                if matches!(event, Event::InlineHtml(_)) {
                    if lower.starts_with("<code") || lower.starts_with("<pre") {
                        inline_code = Some(span.start);
                    } else if lower.starts_with("</code") || lower.starts_with("</pre") {
                        if let Some(from) = inline_code.take() {
                            protected.push(from..span.end);
                        }
                    }
                }
                if lower.contains("<img") || lower.contains("href=") || lower.contains("src=") {
                    parsed.issue(text, span.clone(), IssueKind::Unsupported);
                }
                protected.push(span);
            }
            Event::Start(tag @ (Tag::Link { .. } | Tag::Image { .. })) => {
                protected.push(span.clone());
                let kind = if matches!(tag, Tag::Image { .. }) {
                    ReferenceKind::Image
                } else {
                    ReferenceKind::Link
                };
                let (link_type, target, id) = match tag {
                    Tag::Link {
                        link_type,
                        dest_url,
                        id,
                        ..
                    }
                    | Tag::Image {
                        link_type,
                        dest_url,
                        id,
                        ..
                    } => (link_type, dest_url, id),
                    _ => unreachable!(),
                };
                let from = span.start + if kind == ReferenceKind::Image { 2 } else { 1 };
                let definition = events
                    .reference_definitions()
                    .get(&id)
                    .map(|def| shifted(def.span.clone(), base));
                if let Some(range) = &definition {
                    protected.push(range.clone());
                }
                links.push(MarkdownNode {
                    kind,
                    span,
                    target: target.to_string(),
                    label: from..from,
                    link_type,
                    definition,
                });
            }
            _ => (),
        }
    }
    if let Some(from) = inline_code {
        protected.push(from..text.len());
    }
    if let Some(from) = comment {
        protected.push(from..text.len());
        parsed.issue(text, from..text.len(), IssueKind::Unsupported);
    }
    protected
}

fn wiki_parts(raw: &str) -> Result<(&str, &str), IssueKind> {
    if raw.starts_with('!') {
        return Err(IssueKind::Embedded);
    }
    let inner = raw
        .strip_prefix("[[")
        .and_then(|s| s.strip_suffix("]]"))
        .ok_or(IssueKind::Unsupported)?;
    let (target, label) = inner.split_once('|').unwrap_or((inner, inner));
    let target = target.trim();
    if target.contains(['#', '^']) {
        return Err(IssueKind::Fragment);
    }
    if target.contains(':') || target.starts_with("//") {
        return Err(IssueKind::External);
    }
    if target.is_empty()
        || label.trim().is_empty()
        || label.contains('|')
        || inner.contains(['[', ']', '`', '\\', '\r', '\n', '<', '>'])
        || target.contains(['%', '?'])
    {
        return Err(IssueKind::Unsupported);
    }
    Ok((target, label))
}

fn escaped(text: &str, at: usize) -> bool {
    text[..at].bytes().rev().take_while(|b| *b == b'\\').count() % 2 == 1
}

fn wiki_and_unknown(
    source: &str,
    text: &str,
    parsed: &mut Parsed,
    mut protected: Vec<Range<usize>>,
) {
    let base = parsed.content_start;
    let body = &text[base..];
    if !body.contains("[[") && !body.contains("![") && !body.contains("](") && !body.contains("][")
    {
        return;
    }

    // A second pass keeps Markdown's own links, labels, examples and
    // destinations authoritative when the two syntaxes overlap.
    protected.sort_by_key(|span| span.start);
    let mut protected = protected.into_iter().peekable();
    let mut until = 0;
    let mut unknown_until = 0;
    for (event, local) in
        Parser::new_ext(body, options() | Options::ENABLE_WIKILINKS).into_offset_iter()
    {
        let span = shifted(local, base);
        while protected.peek().is_some_and(|r| r.start <= span.start) {
            until = until.max(protected.next().unwrap().end);
        }
        if span.start < until || span.start < unknown_until {
            continue;
        }
        let raw = &text[span.clone()];
        match event {
            Event::Start(
                Tag::Link {
                    link_type: LinkType::WikiLink { .. },
                    ..
                }
                | Tag::Image {
                    link_type: LinkType::WikiLink { .. },
                    ..
                },
            ) => {
                until = span.end;
                let before = &text[..span.start];
                let after = &text[span.end..];
                let nested = protected.peek().is_some_and(|r| r.start < span.end)
                    || before.ends_with('[')
                    || after.starts_with([']', '(']);
                if nested {
                    parsed.issue(text, span, IssueKind::Unsupported);
                    continue;
                }
                match wiki_parts(raw) {
                    Ok((target, label)) => {
                        if let Err(kind) = wiki_path(source, target) {
                            parsed.issue(text, span, kind);
                            continue;
                        }
                        let reference = Reference {
                            kind: ReferenceKind::Wiki,
                            target: target.to_string(),
                            label: label.to_string(),
                            resolved_path: None,
                            range: parsed.offsets.range(span.clone()),
                        };
                        parsed.links.push(Found {
                            reference,
                            edit: Some(span),
                        });
                    }
                    Err(kind) => parsed.issue(text, span, kind),
                }
            }
            Event::Text(_) if raw.starts_with(['[', '!']) && !escaped(text, span.start) => {
                let tail = text[span.start..].lines().next().unwrap_or_default();
                let wiki = tail.starts_with("[[") || tail.starts_with("![[");
                let malformed = tail.starts_with('[')
                    && tail
                        .split_once(']')
                        .is_some_and(|(_, r)| r.starts_with(['(', '[']));
                if !wiki && !tail.starts_with("![") && !malformed {
                    continue;
                }
                let end = if wiki {
                    tail.find("]]").map(|i| i + 2)
                } else {
                    tail.find(')').map(|i| i + 1)
                };
                unknown_until = span.start + end.unwrap_or(tail.len());
                parsed.issue(text, span.start..unknown_until, IssueKind::Unsupported);
                // Never rewrite an inline node inside an unrecognized construct.
                for found in &mut parsed.links {
                    if (span.start..unknown_until).contains(&found.reference.range.start) {
                        found.edit = None;
                    }
                }
            }
            _ => (),
        }
    }
}

pub(crate) fn scan(source_path: &str, text: &str) -> Parsed {
    let content_start = body_start(text);
    let mut parsed = Parsed {
        offsets: Offsets::new(text),
        content_start: content_start.unwrap_or(text.len()),
        headings: Vec::new(),
        links: Vec::new(),
        issues: Vec::new(),
    };
    if content_start.is_none() {
        parsed.issue(text, 0..text.len(), IssueKind::Unsupported);
        return parsed;
    }
    let protected = markdown(source_path, text, &mut parsed);
    wiki_and_unknown(source_path, text, &mut parsed, protected);
    parsed
        .links
        .sort_by_key(|found| found.reference.range.start);
    parsed.issues.sort_by_key(|issue| issue.range.start);
    parsed
}

/// Scan one document without consulting an inventory or following a path.
/// Ambiguous syntax is reported so attachment cleanup can fail closed.
pub fn parse_references(source_path: &str, text: &str) -> ReferenceReport {
    scan(source_path, text).report()
}

struct Changes<'a> {
    input: &'a str,
    edits: BTreeMap<usize, (usize, String)>,
    issues: Vec<LinkIssue>,
}

impl<'a> Changes<'a> {
    fn issue(&mut self, range: TextRange, kind: IssueKind) {
        self.issues.push(LinkIssue {
            kind,
            range,
            original: self.input[range.start..range.end].to_string(),
        });
    }

    fn finish(mut self) -> RewriteReport {
        self.issues.sort_by_key(|issue| issue.range.start);
        let mut text = String::with_capacity(self.input.len());
        let mut cursor = 0;
        let changed = self.edits.len();
        for (start, (end, replacement)) in self.edits {
            text.push_str(&self.input[cursor..start]);
            text.push_str(&replacement);
            cursor = end;
        }
        text.push_str(&self.input[cursor..]);
        RewriteReport {
            text,
            changed,
            issues: self.issues,
        }
    }
}

fn rewrite(
    source: &str,
    text: &str,
    paths: &VaultPaths,
    rename: Option<(&str, &str)>,
) -> RewriteReport {
    let parsed = scan(source, text);
    let mut changes = Changes {
        input: text,
        edits: BTreeMap::new(),
        issues: parsed.issues,
    };
    let valid = if !valid_path(source) {
        Err(IssueKind::UnsafePath)
    } else if let Some((old, new)) = rename {
        paths.check_move(old, new)
    } else {
        Ok(())
    };
    if let Err(kind) = valid {
        changes.issue(parsed.offsets.range(0..0), kind);
        return changes.finish();
    }

    for Found { reference, edit } in parsed.links {
        let Some(range) = edit else { continue };
        let replacement = if reference.kind == ReferenceKind::Wiki {
            let target = match paths.wiki(source, &reference.target) {
                Ok(p) => p,
                Err(kind) => {
                    changes.issue(reference.range, kind);
                    continue;
                }
            };
            if let Some((old, _)) = rename {
                if target == old || source == old {
                    changes.issue(reference.range, IssueKind::Unsupported);
                }
                continue;
            }
            format!("[{}]({})", reference.label, relative_url(source, target))
        } else {
            let Some(target) = reference.resolved_path.as_deref() else {
                continue;
            };
            if let Err(kind) = paths.check(target) {
                changes.issue(reference.range, kind);
                continue;
            }
            let Some((old, new)) = rename else { continue };
            let moved_source = if source == old { new } else { source };
            let moved_target = if target == old { new } else { target };
            if relative_url(source, target) == relative_url(moved_source, moved_target) {
                continue;
            }
            relative_url(moved_source, moved_target)
        };
        changes.edits.insert(range.start, (range.end, replacement));
    }
    changes.finish()
}

/// Preview converting only unambiguous ordinary note links in an imported copy.
pub fn convert_wiki_links(source_path: &str, text: &str, paths: &VaultPaths) -> RewriteReport {
    rewrite(source_path, text, paths, None)
}

/// Preview a rename against the *pre-move* inventory. Pass the original source
/// path even when moving that source itself. Wiki syntax is left for review.
pub fn rewrite_links_on_rename(
    source_path: &str,
    text: &str,
    old_path: &str,
    new_path: &str,
    paths: &VaultPaths,
) -> RewriteReport {
    rewrite(source_path, text, paths, Some((old_path, new_path)))
}
