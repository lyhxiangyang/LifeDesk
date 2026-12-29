use crate::TextRange;
use std::ops::Range;

/// Record only points where UTF-8 and UTF-16 advance by different amounts.
pub(crate) struct Offsets(Vec<(usize, usize)>);

impl Offsets {
    pub(crate) fn new(text: &str) -> Self {
        let mut delta = 0;
        let mut points = Vec::new();
        for (i, c) in text.char_indices().filter(|(_, c)| !c.is_ascii()) {
            delta += c.len_utf8() - c.len_utf16();
            points.push((i + c.len_utf8(), delta));
        }
        Self(points)
    }

    pub(crate) fn utf16(&self, byte: usize) -> usize {
        let i = self.0.partition_point(|&(end, _)| end <= byte);
        byte - if i == 0 { 0 } else { self.0[i - 1].1 }
    }

    pub(crate) fn range(&self, span: Range<usize>) -> TextRange {
        TextRange {
            start: span.start,
            end: span.end,
            start_utf16: self.utf16(span.start),
            end_utf16: self.utf16(span.end),
        }
    }
}

impl TextRange {
    pub(crate) fn in_block(text: &str, bytes: Range<usize>, base: usize, base16: usize) -> Self {
        let start_utf16 = base16 + text[..bytes.start].encode_utf16().count();
        Self {
            start: base + bytes.start,
            end: base + bytes.end,
            start_utf16,
            end_utf16: start_utf16 + text[bytes].encode_utf16().count(),
        }
    }
}

// The index and position recovery use the same transformation. Never compute
// input offsets by counting bytes in the folded string.
fn folded_chars(text: &str) -> impl Iterator<Item = (char, usize)> + '_ {
    let mut space = true;
    text.char_indices()
        .filter_map(move |(start, c)| {
            if c.is_whitespace() {
                if space {
                    return None;
                }
                space = true;
                return Some((' ', start));
            }
            space = false;
            let narrow = match c {
                '\u{ff01}'..='\u{ff5e}' => char::from((c as u32 - 0xfee0) as u8),
                _ => c,
            };
            Some((narrow, start))
        })
        .flat_map(|(c, i)| c.to_lowercase().map(move |lower| (lower, i)))
}

pub(crate) fn fold(text: &str) -> String {
    let mut value: String = folded_chars(text).map(|(c, _)| c).collect();
    if value.ends_with(' ') {
        value.pop();
    }
    value
}

pub(crate) fn original_range(text: &str, folded: Range<usize>) -> Option<Range<usize>> {
    let mut start = None;
    let mut pos = 0;
    for (c, i) in folded_chars(text) {
        pos += c.len_utf8();
        if pos > folded.start {
            start.get_or_insert(i);
        }
        if pos >= folded.end {
            let end = i + text[i..].chars().next()?.len_utf8();
            return Some(start?..end);
        }
    }
    None
}

fn han(c: char) -> bool {
    matches!(c as u32, 0x3400..=0x4dbf | 0x4e00..=0x9fff | 0xf900..=0xfaff
        | 0x20000..=0x2fa1f | 0x30000..=0x323af)
}

fn word(c: char) -> bool {
    c.is_alphanumeric() && !han(c)
}

/// Runs of Han script are indexed as overlapping pairs. Adjacent Latin
/// letters and digits stay together, including identifiers such as "x509".
pub(crate) fn runs(mut text: &str) -> impl Iterator<Item = &str> {
    std::iter::from_fn(move || {
        text = text.trim_start_matches(|c: char| !han(c) && !word(c));
        let first = text.chars().next()?;
        let rest = if han(first) {
            text.trim_start_matches(han)
        } else {
            text.trim_start_matches(word)
        };
        let run = &text[..text.len() - rest.len()];
        text = rest;
        Some(run)
    })
}

pub(crate) fn terms(run: &str, mut push: impl FnMut(&str)) {
    let mut chars = run.char_indices();
    let Some((mut prev, first)) = chars.next() else {
        return;
    };
    if !han(first) {
        push(run);
        return;
    }
    for (i, c) in chars {
        push(&run[prev..i + c.len_utf8()]);
        prev = i;
    }
}

pub(crate) fn index_terms(folded: &str) -> String {
    let mut out = String::with_capacity(folded.len());
    for run in runs(folded) {
        terms(run, |term| {
            out.push_str(term);
            out.push(' ');
        });
    }
    out
}

pub(crate) fn find_run(text: &str, run: &str) -> Option<usize> {
    let left_boundary = run.starts_with(word);
    let right_boundary = run.ends_with(word);
    if !left_boundary && !right_boundary {
        return text.find(run);
    }
    text.match_indices(run).map(|(i, _)| i).find(|i| {
        (!left_boundary || !text[..*i].ends_with(word))
            && (!right_boundary || !text[i + run.len()..].starts_with(word))
    })
}

#[derive(Default)]
pub(crate) struct Heading {
    pub span: Range<usize>,
    pub label: String,
}

pub(crate) struct Block<'a> {
    pub start: usize,
    pub value: &'a str,
    pub section: Option<&'a str>,
    pub is_heading: bool,
}

/// Keep soft-wrapped lines together, and always start a new block at a heading.
pub(crate) fn blocks<'a>(text: &'a str, start: usize, headings: &'a [Heading]) -> Vec<Block<'a>> {
    let mut out = Vec::new();
    let mut section = None;
    let mut from = start;
    for heading in headings.iter().map(Some).chain([None]) {
        let end = heading.map_or(text.len(), |h| h.span.start);
        let mut cursor = from;
        for line in text[from..end].split_inclusive('\n').chain([""]) {
            if line.trim().is_empty() {
                let value = text[from..cursor].trim_end_matches(['\r', '\n']);
                if !value.is_empty() {
                    out.push(Block {
                        start: from,
                        value,
                        section,
                        is_heading: false,
                    });
                }
                from = cursor + line.len();
            }
            cursor += line.len();
        }
        if let Some(heading) = heading {
            let value = text[heading.span.clone()].trim_end_matches(['\r', '\n']);
            section = Some(heading.label.as_str());
            out.push(Block {
                start: heading.span.start,
                value,
                section,
                is_heading: true,
            });
            from = heading.span.end;
        }
    }
    out
}
