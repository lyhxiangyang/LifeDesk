use std::{
    fs::{self, File},
    io::{Read, Seek, Write},
    path::{Component, Path, PathBuf},
};

use unicode_normalization::UnicodeNormalization;

use crate::{
    model::hash,
    platform::{identity, linked, Dir},
    VaultError, VaultInfo, VaultResult,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Kind {
    Dir,
    File,
    Other,
}

pub(crate) const MAX_DEPTH: usize = 64;
pub(crate) const MAX_BYTES: usize = 32 * 1024 * 1024;

pub(crate) fn check_size(len: u64) -> VaultResult<()> {
    if len > MAX_BYTES as u64 {
        return Err(VaultError::new("tooLarge", "文件大于 32 MiB，未读取或覆盖"));
    }
    Ok(())
}

pub(crate) struct Root {
    pub info: VaultInfo,
    pub identity: String,
}

pub(crate) fn selected_directory(path: &Path) -> VaultResult<PathBuf> {
    if !path.is_absolute() || path.components().any(|c| c == Component::ParentDir) {
        return Err(VaultError::path());
    }
    for ancestor in path.ancestors() {
        let meta = fs::symlink_metadata(ancestor)?;
        #[cfg(target_os = "macos")]
        if matches!(ancestor.to_str(), Some("/tmp" | "/var" | "/etc")) {
            continue;
        }
        if !meta.is_dir() || linked(&meta) {
            return Err(VaultError::path());
        }
    }
    Ok(path.canonicalize()?)
}

pub(crate) fn folded(name: &str) -> String {
    name.nfc().collect::<String>().to_lowercase()
}

pub(crate) fn component(name: &str) -> VaultResult<()> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.starts_with('.')
        || name.ends_with(['.', ' '])
        || name
            .chars()
            .any(|ch| ch.is_control() || r#"<>:"/\|?*"#.contains(ch))
        || matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$" | "CLOCK$"
        )
        || (stem.starts_with("COM") || stem.starts_with("LPT"))
            && matches!(
                &stem[3..],
                "0" | "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"
            )
    {
        return Err(VaultError::path());
    }
    Ok(())
}

pub(crate) fn relative(path: &str) -> VaultResult<()> {
    if path.split('/').count() > MAX_DEPTH {
        return Err(VaultError::path());
    }
    for part in path.split('/') {
        component(part)?;
    }
    Ok(())
}

pub(crate) fn markdown(path: &str) -> VaultResult<()> {
    relative(path)?;
    if !path.to_ascii_lowercase().ends_with(".md") {
        return Err(VaultError::path());
    }
    Ok(())
}

impl Root {
    pub fn dir(&self) -> VaultResult<Dir> {
        let root = Path::new(&self.info.root);
        if root.canonicalize()? != root {
            return Err(VaultError::path());
        }
        let dir = Dir::root(root)?;
        if identity(&dir.handle)? != self.identity {
            return Err(VaultError::path());
        }
        Ok(dir)
    }

    pub fn parent<'p>(&self, path: &'p str) -> VaultResult<(Dir, &'p str)> {
        self.resolve_parent(path, false)
    }

    // New bindings must use the native directory spelling. On insensitive
    // volumes a case alias would otherwise acquire a second ID at next scan.
    pub fn new_parent<'p>(&self, path: &'p str) -> VaultResult<(Dir, &'p str)> {
        self.resolve_parent(path, true)
    }

    fn resolve_parent<'p>(&self, path: &'p str, exact: bool) -> VaultResult<(Dir, &'p str)> {
        relative(path)?;
        let mut dir = self.dir()?;
        let mut parts = path.split('/');
        let name = parts.next_back().ok_or_else(VaultError::path)?;
        for part in parts {
            let child = dir.checked_child(part)?;
            if exact && !dir.entries()?.iter().any(|s| s == part) {
                return Err(VaultError::path());
            }
            dir = child;
        }
        Ok((dir, name))
    }
}

impl Dir {
    pub fn checked_child(&self, name: &str) -> VaultResult<Dir> {
        component(name)?;
        match self.kind(name)? {
            Some(Kind::Dir) => {
                // Avoid aliases (including Windows short names) in stored paths.
                if cfg!(windows)
                    && name.contains('~')
                    && !self
                        .entries()?
                        .iter()
                        .any(|entry| entry.to_str().is_some_and(|s| s.nfc().eq(name.nfc())))
                {
                    return Err(VaultError::path());
                }
                self.child(name)
            }
            None => Err(VaultError::missing()),
            _ => Err(VaultError::path()),
        }
    }

    pub fn vacant(&self, name: &str) -> VaultResult<()> {
        component(name)?;
        let key = folded(name);
        if self.kind(name)?.is_some()
            || self
                .entries()?
                .iter()
                .any(|e| e.to_str().is_some_and(|s| folded(s) == key))
        {
            return Err(VaultError::exists());
        }
        Ok(())
    }

    pub fn regular(&self, name: &str, writable: bool) -> VaultResult<File> {
        match self.kind(name)? {
            Some(Kind::File) => self.open(name, writable),
            None => Err(VaultError::missing()),
            _ => Err(VaultError::path()),
        }
    }

    pub fn verify(&self, name: &str, expected_id: &str, version: &str) -> VaultResult<()> {
        let mut file = self.regular(name, false)?;
        if identity(&file)? != expected_id || hash(&read_bytes(&mut file)?) != version {
            return Err(VaultError::conflict());
        }
        Ok(())
    }

    pub fn stage(&self, name: &str, bytes: &[u8], original: Option<&File>) -> VaultResult<String> {
        let mut tmp = self.create(name)?;
        let id = identity(&tmp)?;
        tmp.write_all(bytes)?;
        #[cfg(unix)]
        if let Some(original) = original {
            use std::os::unix::fs::PermissionsExt;
            let mode = original.metadata()?.permissions().mode() & 0o777;
            tmp.set_permissions(fs::Permissions::from_mode(mode))?;
        }
        #[cfg(windows)]
        let _ = original;
        tmp.sync_all()?;
        if read_bytes(&mut tmp)? != bytes {
            return Err(VaultError::conflict());
        }
        Ok(id)
    }
}

pub(crate) fn read_bytes(file: &mut File) -> VaultResult<Vec<u8>> {
    check_size(file.metadata()?.len())?;
    file.rewind()?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES as u64 + 1).read_to_end(&mut bytes)?;
    check_size(bytes.len() as u64)?;
    Ok(bytes)
}

pub(crate) fn read_text(file: &mut File) -> VaultResult<String> {
    let bytes = read_bytes(file)?;
    if bytes.contains(&0) {
        return Err(VaultError::new("encoding", "无法安全编辑二进制文件"));
    }
    String::from_utf8(bytes).map_err(|_| VaultError::new("encoding", "只支持 UTF-8 笔记"))
}
