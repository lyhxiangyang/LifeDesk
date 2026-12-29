use std::path::{Component, Path, PathBuf};

use unicase::UniCase;
use unicode_normalization::UnicodeNormalization;

use crate::{
    platform::{Dir, Stamp},
    ImportError, ImportRequest, Result,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Id(pub u64, pub u64);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Dir(Id),
    File(Stamp),
    Link,
    Special,
}

pub(crate) struct Space {
    pub available: u64,
    pub unit: u64,
}

impl Space {
    pub fn allocation(&self, bytes: u64) -> u64 {
        let unit = self.unit.max(1);
        bytes.max(1).div_ceil(unit).saturating_mul(unit)
    }

    pub fn require(&self, bytes: u64) -> Result<()> {
        if bytes > self.available || bytes == u64::MAX {
            return Err(ImportError::new("noSpace"));
        }
        Ok(())
    }
}

pub(crate) fn folded(name: &str) -> String {
    UniCase::new(name.nfc().collect::<String>()).to_folded_case()
}

pub(crate) fn safe_name(name: &str) -> bool {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    !name.is_empty()
        && !name.starts_with('.')
        && !name.ends_with(['.', ' '])
        && !name
            .chars()
            .any(|c| c.is_control() || r#"<>:"/\|?*"#.contains(c))
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        )
        && !((stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(
                &stem[3..],
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            ))
}

fn normalize(path: &Path) -> Result<PathBuf> {
    if !path.is_absolute()
        || path.to_str().is_none()
        || path.components().any(|p| p == Component::ParentDir)
    {
        return Err(ImportError::new("unsafePath"));
    }

    // Allow only the system shorthand for these known macOS directories.
    // No user-controlled symlink in the selected path is followed.
    #[cfg(target_os = "macos")]
    for base in ["/var", "/tmp", "/etc"] {
        if let Ok(tail) = path.strip_prefix(base) {
            return Ok(PathBuf::from(format!("/private{base}")).join(tail));
        }
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        let Some(Component::Prefix(prefix)) = path.components().next() else {
            return Err(ImportError::new("unsafePath"));
        };
        if !matches!(
            prefix.kind(),
            Prefix::Disk(_) | Prefix::VerbatimDisk(_) | Prefix::UNC(..) | Prefix::VerbatimUNC(..)
        ) {
            return Err(ImportError::new("unsafePath"));
        }
    }
    Ok(path.to_owned())
}

fn key(path: &Path) -> PathBuf {
    let name = folded(&path.to_string_lossy());
    #[cfg(windows)]
    let name = name
        .replace(r"\\?\unc\", r"\\")
        .trim_start_matches(r"\\?\")
        .to_string();
    name.into()
}

fn overlap(a: &Path, b: &Path) -> bool {
    a.starts_with(b) || b.starts_with(a)
}

fn too_long(path: &Path) -> bool {
    #[cfg(windows)]
    {
        path.to_string_lossy().encode_utf16().count() >= 260
    }
    #[cfg(target_os = "macos")]
    {
        path.as_os_str().len() >= 1024
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        path.as_os_str().len() >= 4096
    }
}

#[derive(Debug)]
pub(crate) struct Root {
    pub path: PathBuf,
    pub id: Id,
}

impl Root {
    fn select(path: &Path) -> Result<Self> {
        let selected = normalize(path)?;
        let dir = Dir::root(&selected).map_err(|_| ImportError::new("unsafePath"))?;
        let path = selected.canonicalize()?;
        if path.iter().filter_map(|s| s.to_str()).any(|segment| {
            let name = segment.to_ascii_lowercase();
            name.starts_with(".lifedesk-import-") && name.ends_with(".partial")
        }) {
            return Err(ImportError::new("unsafePath"));
        }
        let root = Self { path, id: dir.id };
        root.open("unsafePath")?;
        Ok(root)
    }

    pub fn open(&self, code: &str) -> Result<Dir> {
        match Dir::root(&self.path) {
            Ok(dir) if self.id == dir.id => Ok(dir),
            _ => Err(ImportError::new(code)),
        }
    }
}

#[derive(Debug)]
pub(crate) struct Selection {
    pub source: Root,
    pub parent: Root,
    pub name: String,
    pub partial: String,
}

impl Selection {
    pub fn new(request: ImportRequest) -> Result<Self> {
        let name = request.folder_name;
        if !safe_name(&name) || name.trim() != name {
            return Err(ImportError::new("invalidInput"));
        }
        let source = Root::select(&request.source)?;
        let parent = Root::select(&request.destination_parent)?;
        if source
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .is_some_and(|name| {
                matches!(
                    folded(name).as_str(),
                    ".git" | ".obsidian" | ".cache" | ".trash" | "$recycle.bin"
                )
            })
        {
            return Err(ImportError::new("unsafePath"));
        }
        let original = key(&source.path);
        let target = key(&parent.path.join(&name));
        if source.id == parent.id || overlap(&original, &target) {
            return Err(ImportError::new("nestedRoot"));
        }
        for registered in request.registered_roots {
            // Registered paths may be offline. Preserve the exclusion even
            // then, without probing private vault contents or resolving links.
            let path = key(&normalize(&registered)?);
            if overlap(&path, &target) || (path != original && overlap(&path, &original)) {
                return Err(ImportError::new("nestedRoot"));
            }
        }
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|_| ImportError::new("io"))?;
        let partial = format!(
            ".lifedesk-import-{:032x}.partial",
            u128::from_le_bytes(random)
        );
        let selection = Self {
            source,
            parent,
            name,
            partial,
        };
        selection.check_length("")?;
        Ok(selection)
    }

    pub fn check_length(&self, path: &str) -> Result<()> {
        let name = if path.is_empty() {
            &self.name
        } else {
            path.rsplit('/').next().unwrap()
        };
        if name.encode_utf16().count() > 255
            || path.split('/').count() > 64
            || too_long(&self.source.path.join(path))
            || too_long(&self.parent.path.join(&self.name).join(path))
            || too_long(&self.parent.path.join(&self.partial).join(path))
        {
            return Err(ImportError::new("pathTooLong").at(path));
        }
        Ok(())
    }

    pub fn vacant_parent(&self) -> Result<Dir> {
        let parent = self.parent.open("unsafePath")?;
        let target = folded(&self.name);
        if parent.inspect(&self.name)?.is_some()
            || parent
                .entries()?
                .iter()
                .any(|item| item.to_str().is_some_and(|s| folded(s) == target))
        {
            return Err(ImportError::new("alreadyExists"));
        }
        Ok(parent)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn allocation_rounds_each_file_and_saturates() {
        let space = Space {
            available: 8192,
            unit: 4096,
        };
        assert_eq!(space.allocation(0), 4096);
        assert_eq!(space.allocation(4096), 4096);
        assert_eq!(space.allocation(4097), 8192);
        assert_eq!(space.allocation(u64::MAX), u64::MAX);
        assert_eq!(space.require(8193).unwrap_err().code, "noSpace");
    }

    #[test]
    fn collision_keys_cover_case_and_canonical_unicode_forms() {
        assert_eq!(folded("RePORT.MD"), folded("report.md"));
        assert_eq!(folded("Maße.md"), folded("MASSE.MD"));
        assert_eq!(folded("SÉRIE.md"), folded("se\u{301}rie.md"));
    }
}
