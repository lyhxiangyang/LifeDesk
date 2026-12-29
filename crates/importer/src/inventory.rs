use std::{
    collections::{BTreeMap, HashSet},
    fs::File,
    sync::atomic::AtomicBool,
};

use crate::{
    check_cancel,
    paths::{folded, safe_name, Kind, Selection},
    platform::{stamp, Dir, Stamp},
    ImportDiagnostic, ImportError, Result,
};

/// Files and empty directories share a namespace. The order puts each parent
/// before its children, independent of the order returned by the filesystem.
#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct Inventory {
    pub entries: BTreeMap<String, Kind>,
    pub skipped: Vec<ImportDiagnostic>,
}

fn private_dir(name: &str) -> bool {
    matches!(
        name,
        "cache"
            | "caches"
            | "trash"
            | "trashes"
            | "recycle bin"
            | "回收站"
            | "缓存"
            | "$recycle.bin"
            | "recycler"
            | "system volume information"
            | "__macosx"
            | "__pycache__"
    )
}

fn display_name(name: &str) -> String {
    name.replace(|c: char| c.is_control() || matches!(c, '\\' | ':'), "�")
}

impl Inventory {
    pub fn scan(
        root: &Dir,
        selection: &Selection,
        cancel: &AtomicBool,
        mut visited: impl FnMut(usize) -> Result<()>,
    ) -> Result<Self> {
        let mut inventory = Self::default();
        inventory.walk(root, "", selection, cancel, &mut visited)?;
        Ok(inventory)
    }

    fn walk(
        &mut self,
        dir: &Dir,
        prefix: &str,
        selection: &Selection,
        cancel: &AtomicBool,
        visited: &mut dyn FnMut(usize) -> Result<()>,
    ) -> Result<()> {
        check_cancel(cancel)?;
        let mut names = dir
            .entries()
            .map_err(|e| e.at(prefix.trim_end_matches('/')))?;
        names.sort_unstable();
        let mut seen = HashSet::new();
        for raw in names {
            check_cancel(cancel)?;
            let path = format!("{prefix}{}", display_name(&raw.to_string_lossy()));
            let skip = |reason| ImportDiagnostic::file(&path, reason);
            let Some(name) = raw.to_str() else {
                self.skipped.push(skip("invalidName"));
                continue;
            };
            let key = folded(name);
            if name.starts_with('.') || matches!(key.as_str(), "thumbs.db" | "desktop.ini") {
                self.skipped.push(skip("private"));
                continue;
            }
            if !safe_name(name) {
                self.skipped.push(skip("invalidName"));
                continue;
            }
            selection.check_length(&path)?;
            let kind = dir
                .inspect(name)
                .map_err(|e| e.at(&path))?
                .ok_or_else(|| ImportError::new("sourceChanged").at(&path))?;
            let reason = match kind {
                Kind::Link => Some("link"),
                Kind::Special => Some("special"),
                Kind::Dir(id) if id.0 != dir.id.0 => Some("outsideRoot"),
                Kind::File(file) if file.id.0 != dir.id.0 => Some("outsideRoot"),
                Kind::Dir(_) if private_dir(&key) => Some("private"),
                _ => None,
            };
            if let Some(reason) = reason {
                self.skipped.push(skip(reason));
                continue;
            }
            if !seen.insert(key) {
                return Err(ImportError::new("collision").at(&path));
            }
            self.entries.insert(path.clone(), kind);
            visited(self.entries.len())?;
            if let Kind::Dir(id) = kind {
                let child = dir.child(&raw).map_err(|e| e.at(&path))?;
                if child.id != id {
                    return Err(ImportError::new("sourceChanged").at(&path));
                }
                self.walk(&child, &format!("{path}/"), selection, cancel, visited)?;
            }
        }
        Ok(())
    }

    pub fn files(&self) -> impl Iterator<Item = (&str, Stamp)> {
        self.entries.iter().filter_map(|(path, entry)| match entry {
            Kind::File(state) => Some((path.as_str(), *state)),
            _ => None,
        })
    }

    pub fn sync_directories(&self, root: &Dir, cancel: &AtomicBool) -> Result<()> {
        for (path, entry) in self.entries.iter().rev() {
            let Kind::Dir(id) = entry else { continue };
            check_cancel(cancel)?;
            let (dir, name) = self.parent(root, path, "verificationFailed")?;
            let child = dir.child(name.as_ref()).map_err(|e| e.at(path))?;
            if child.id != *id {
                return Err(ImportError::new("verificationFailed").at(path));
            }
            child.sync().map_err(|e| e.at(path))?;
        }
        root.sync()
    }

    /// Reopen only through directories matching the scan. No path from a
    /// Markdown link is ever passed to this function or to an OS file API.
    pub fn parent<'a>(&self, root: &Dir, path: &'a str, code: &str) -> Result<(Dir, &'a str)> {
        let mut dir = root.clone();
        let mut start = 0;
        for (end, _) in path.match_indices('/') {
            dir = dir
                .child(path[start..end].as_ref())
                .map_err(|_| ImportError::new(code).at(path))?;
            if self.entries.get(&path[..end]) != Some(&Kind::Dir(dir.id)) {
                return Err(ImportError::new(code).at(path));
            }
            start = end + 1;
        }
        Ok((dir, &path[start..]))
    }

    pub fn open(&self, root: &Dir, path: &str, expected: Stamp, code: &str) -> Result<File> {
        let (dir, name) = self.parent(root, path, code)?;
        let changed = || ImportError::new(code).at(path);
        // Reject a device, FIFO or hard link before open. Verify the actual
        // handle as well, in case the directory entry changed between calls.
        if dir.inspect(name).map_err(|_| changed())? != Some(Kind::File(expected)) {
            return Err(changed());
        }
        let file = dir.read(name).map_err(|e| e.at(path))?;
        if stamp(&file).map_err(|_| changed())? != expected {
            return Err(changed());
        }
        Ok(file)
    }

    pub fn verify_tree(
        &self,
        dir: &Dir,
        selection: &Selection,
        cancel: &AtomicBool,
        code: &str,
    ) -> Result<()> {
        let actual = Self::scan(dir, selection, cancel, |_| Ok(())).map_err(|e| {
            if e.code == "cancelled" {
                e
            } else {
                ImportError::new(code).at(e.path.as_deref().unwrap_or(""))
            }
        })?;
        if *self == actual {
            return Ok(());
        }
        let path = self
            .entries
            .keys()
            .chain(actual.entries.keys())
            .find(|p| self.entries.get(*p) != actual.entries.get(*p));
        let skipped = self
            .skipped
            .iter()
            .zip(&actual.skipped)
            .take_while(|(old, new)| old == new)
            .count();
        let changed = actual
            .skipped
            .get(skipped)
            .or_else(|| self.skipped.get(skipped));
        Err(ImportError::new(code).at(path
            .map(String::as_str)
            .or_else(|| changed.map(|item| item.path.as_str()))
            .unwrap_or("")))
    }
}
