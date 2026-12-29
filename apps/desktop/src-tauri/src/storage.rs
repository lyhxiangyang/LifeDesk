//! Only native picker results reach this module. No command accepts a root,
//! application directory, backup destination or attachment filesystem path.
use std::{
    fs,
    io::ErrorKind,
    path::{Component, Path, PathBuf},
    sync::Arc,
};

use lifedesk_vault::{Vault, VaultError, VaultInfo, VaultResult};

use crate::error;

pub struct Storage {
    pub vault: Arc<Vault>,
    pub directory: PathBuf,
}

fn unsafe_path() -> VaultError {
    error(
        "unsafePath",
        "请选择独立的本机目录，避开链接、其他知识库和应用数据目录。",
    )
}

fn linked(meta: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        const REPARSE_POINT: u32 = 0x400;
        meta.file_attributes() & REPARSE_POINT != 0
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        meta.is_symlink() || (meta.is_file() && meta.nlink() != 1)
    }
}

pub fn check_file(path: &Path) -> VaultResult<()> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() && !linked(&meta) => Ok(()),
        Ok(_) => Err(unsafe_path()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e.into()),
    }
}

pub(crate) fn local_directory(path: &Path) -> VaultResult<PathBuf> {
    if !path.is_absolute() || path.components().any(|part| part == Component::ParentDir) {
        return Err(unsafe_path());
    }
    #[cfg(windows)]
    {
        use std::path::Prefix;
        if !matches!(path.components().next(), Some(Component::Prefix(p)) if matches!(p.kind(), Prefix::Disk(_) | Prefix::VerbatimDisk(_)))
        {
            return Err(unsafe_path());
        }
    }
    for ancestor in path.ancestors() {
        let meta = fs::symlink_metadata(ancestor)?;
        if !meta.is_dir() || linked(&meta) {
            return Err(unsafe_path());
        }
    }
    let directory = path.canonicalize()?;
    // An interrupted import is never a library, including through the
    // ordinary Open dialog or a picker aimed at one of its subdirectories.
    if directory.iter().filter_map(|s| s.to_str()).any(|s| {
        let name = s.to_ascii_lowercase();
        name.starts_with(".lifedesk-import-") && name.ends_with(".partial")
    }) {
        return Err(unsafe_path());
    }
    Ok(directory)
}

pub fn valid_name(name: &str) -> VaultResult<()> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or_default()
        .trim_end()
        .to_ascii_uppercase();
    if name.is_empty()
        || name.trim() != name
        || name.starts_with('.')
        || name.ends_with('.')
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
        return Err(error(
            "invalidInput",
            "请输入有效的单个名称，不能包含目录分隔符或系统保留名。",
        ));
    }
    Ok(())
}

#[cfg(unix)]
fn create_child(parent: &Path, name: &str) -> VaultResult<()> {
    use rustix::fs::{mkdirat, open, Mode, OFlags};
    let handle = open(
        parent,
        OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
        Mode::empty(),
    )
    .map_err(std::io::Error::from)?;
    mkdirat(handle, name, Mode::from_raw_mode(0o700)).map_err(std::io::Error::from)?;
    Ok(())
}

#[cfg(windows)]
fn create_child(parent: &Path, name: &str) -> VaultResult<()> {
    use std::os::windows::fs::OpenOptionsExt;
    const OPEN_DIRECTORY: u32 = 0x02000000 | 0x00200000; // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
    let _handles = parent
        .ancestors()
        .map(|path| {
            let file = fs::OpenOptions::new()
                .read(true)
                .share_mode(3)
                .custom_flags(OPEN_DIRECTORY)
                .open(path)?;
            if linked(&file.metadata()?) {
                return Err(unsafe_path());
            }
            Ok(file)
        })
        .collect::<VaultResult<Vec<_>>>()?;
    fs::create_dir(parent.join(name))?;
    Ok(())
}

impl Storage {
    pub fn open(directory: PathBuf) -> VaultResult<Self> {
        fs::create_dir_all(&directory)?;
        if linked(&fs::symlink_metadata(&directory)?) {
            return Err(unsafe_path());
        }
        let directory = directory.canonicalize()?;
        for name in [
            "vault.lock",
            "state.sqlite3",
            "state.sqlite3-journal",
            "state.sqlite3-wal",
            "state.sqlite3-shm",
        ] {
            check_file(&directory.join(name))?;
        }
        if !directory.join("state.sqlite3").try_exists()? && directory.read_dir()?.next().is_some()
        {
            return Err(error(
                "state",
                "本机状态文件缺失，已停止写入。请从独立备份恢复。",
            ));
        }
        let vault = Arc::new(Vault::open(&directory)?);
        Ok(Self { vault, directory })
    }

    fn separate(&self, path: &Path, registering: bool) -> VaultResult<()> {
        let overlaps = |root: &Path| path.starts_with(root) || root.starts_with(path);
        if overlaps(&self.directory)
            || self.vault.list_vaults()?.iter().any(|existing| {
                let root = Path::new(&existing.root);
                overlaps(root) && !(registering && path == root)
            })
        {
            return Err(unsafe_path());
        }
        Ok(())
    }

    pub fn register(&self, picked: &Path, child: Option<&str>) -> VaultResult<VaultInfo> {
        let parent = local_directory(picked)?;
        let root = if let Some(name) = child {
            valid_name(name)?;
            let root = parent.join(name);
            self.separate(&root, false)?;
            create_child(&parent, name)?;
            root
        } else {
            self.separate(&parent, true)?;
            parent
        };
        self.vault.register_root(root)
    }

    pub fn backup(&self, picked: &Path) -> VaultResult<()> {
        let parent = local_directory(picked.parent().ok_or_else(unsafe_path)?)?;
        let name = picked
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(unsafe_path)?;
        valid_name(name)?;
        let destination = parent.join(name);
        self.separate(&destination, false)?;
        self.vault.backup_state(destination)
    }
}
