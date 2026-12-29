use crate::IssueKind;
use percent_encoding::percent_decode_str;
use std::collections::{HashMap, HashSet};
use std::fmt::Write;

type Resolution<T> = Result<T, IssueKind>;

/// An immutable inventory from one vault, including attachments. Construct once
/// for a batch of transforms. No filesystem access or symlink resolution occurs.
#[derive(Debug, Default)]
pub struct VaultPaths {
    exact: HashMap<String, HashSet<String>>,
    notes: HashMap<String, Vec<String>>,
}

impl VaultPaths {
    pub fn new(paths: impl IntoIterator<Item = impl Into<String>>) -> Self {
        let mut catalog = Self::default();
        for path in paths {
            let path = path.into();
            if valid_path(&path)
                && catalog
                    .exact
                    .entry(path.to_lowercase())
                    .or_default()
                    .insert(path.clone())
                && is_note(&path)
            {
                catalog
                    .notes
                    .entry(filename(&path).to_lowercase())
                    .or_default()
                    .push(path);
            }
        }
        catalog
    }

    /// Markdown addresses are exact. Case folding is used to detect collisions,
    /// never to infer the identity of a differently spelled file.
    pub(crate) fn check(&self, path: &str) -> Resolution<()> {
        match self.exact.get(&path.to_lowercase()) {
            Some(files) if files.len() > 1 => Err(IssueKind::Ambiguous),
            Some(files) if files.contains(path) => Ok(()),
            _ => Err(IssueKind::Missing),
        }
    }

    pub(crate) fn check_move(&self, old: &str, new: &str) -> Resolution<()> {
        if !valid_path(old) || !valid_path(new) {
            return Err(IssueKind::UnsafePath);
        }
        self.check(old)?;
        if self
            .exact
            .get(&new.to_lowercase())
            .is_some_and(|files| files.iter().any(|p| p != old))
        {
            return Err(IssueKind::Ambiguous);
        }
        Ok(())
    }

    pub(crate) fn wiki(&self, source: &str, target: &str) -> Resolution<&str> {
        let (name, explicit) = wiki_path(source, target)?;
        let mut lower = name.to_lowercase();
        if !is_note(&name) {
            // The same spelling could name an attachment or a note without its extension.
            if self.exact.contains_key(&lower) {
                return Err(IssueKind::Unsupported);
            }
            lower.push_str(".md");
        }
        let mut matches = self
            .notes
            .get(filename(&lower))
            .into_iter()
            .flatten()
            .filter(|p| {
                if explicit {
                    p.to_lowercase() == lower
                } else if lower.contains('/') {
                    let path = p.to_lowercase();
                    path == lower
                        || path
                            .strip_suffix(&lower)
                            .is_some_and(|dir| dir.ends_with('/'))
                } else {
                    true
                }
            });
        let found = matches.next().ok_or(IssueKind::Missing)?;
        if matches.next().is_some() {
            return Err(IssueKind::Ambiguous);
        }
        Ok(found)
    }
}

pub(crate) fn wiki_path(source: &str, target: &str) -> Resolution<(String, bool)> {
    if target.starts_with("./") || target.starts_with("../") {
        Ok((resolve(source, target)?, true))
    } else if valid_path(target) {
        Ok((target.to_owned(), false))
    } else {
        Err(IssueKind::UnsafePath)
    }
}

pub(crate) fn filename(path: &str) -> &str {
    path.rsplit('/').next().unwrap_or_default()
}

fn is_note(path: &str) -> bool {
    path.rsplit_once('.')
        .is_some_and(|(_, ext)| ext.eq_ignore_ascii_case("md"))
}

pub(crate) fn title(path: &str) -> &str {
    let file = filename(path);
    if is_note(file) {
        &file[..file.len() - 3]
    } else {
        file
    }
}

pub(crate) fn valid_path(path: &str) -> bool {
    !path.contains(['\\', ':'])
        && !path.chars().any(char::is_control)
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

fn parent(path: &str) -> Vec<&str> {
    let mut parts: Vec<_> = path.split('/').collect();
    parts.pop();
    parts
}

fn resolve(source: &str, target: &str) -> Resolution<String> {
    if !valid_path(source) || target.starts_with('/') || target.ends_with('/') {
        return Err(IssueKind::UnsafePath);
    }
    let mut parts = parent(source);
    for part in target.split('/') {
        match part {
            "" => return Err(IssueKind::UnsafePath),
            "." => (),
            ".." => {
                parts.pop().ok_or(IssueKind::UnsafePath)?;
            }
            _ => parts.push(part),
        }
    }
    let path = parts.join("/");
    if !valid_path(&path) || matches!(filename(target), "." | "..") {
        return Err(IssueKind::UnsafePath);
    }
    Ok(path)
}

/// Resolve the path component only. Encoded separators and encoded dot segments
/// can change path structure between consumers, so keep them out of edits.
pub(crate) fn markdown_path(source: &str, target: &str) -> Resolution<String> {
    let path = target.split(['#', '?']).next().unwrap_or_default();
    if path.is_empty() {
        return Err(IssueKind::Unsupported);
    }
    if path.contains(':') || path.starts_with("//") {
        return Err(IssueKind::External);
    }
    let mut decoded = Vec::new();
    for part in path.split('/') {
        let mut bytes = part.bytes();
        while let Some(byte) = bytes.next() {
            if byte == b'%' && !(0..2).all(|_| bytes.next().is_some_and(|b| b.is_ascii_hexdigit()))
            {
                return Err(IssueKind::Unsupported);
            }
        }
        let value = percent_decode_str(part)
            .decode_utf8()
            .map_err(|_| IssueKind::Unsupported)?;
        if value.contains(['/', '\\', ':'])
            || (value != part && matches!(value.as_ref(), "." | ".."))
            || value.chars().any(char::is_control)
        {
            return Err(IssueKind::UnsafePath);
        }
        decoded.push(value);
    }
    resolve(source, &decoded.join("/"))
}

pub(crate) fn relative_url(source: &str, target: &str) -> String {
    let base = parent(source);
    let dest: Vec<_> = target.split('/').collect();
    let common = base
        .iter()
        .zip(&dest[..dest.len() - 1])
        .take_while(|(a, b)| a == b)
        .count();
    let mut url = "../".repeat(base.len() - common);
    for c in dest[common..].join("/").chars() {
        if c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.' | '~') {
            url.push(c);
        } else if c.is_ascii() || c.is_whitespace() {
            for byte in c.encode_utf8(&mut [0; 4]).bytes() {
                write!(url, "%{byte:02X}").expect("writing to String");
            }
        } else {
            url.push(c);
        }
    }
    url
}
