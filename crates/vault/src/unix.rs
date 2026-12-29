//! Each component is resolved against an open directory. The final operation
//! uses that same handle, even if an ancestor is concurrently replaced by a link.

use std::{
    ffi::OsString,
    fs::{File, Metadata},
    io,
    os::unix::{ffi::OsStringExt, fs::MetadataExt},
    path::Path,
};

use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, RenameFlags};

use crate::{paths::Kind, VaultError, VaultResult};

pub(crate) struct Dir {
    pub handle: File,
}

pub(crate) fn linked(meta: &Metadata) -> bool {
    meta.is_symlink()
}

pub(crate) fn identity(file: &File) -> VaultResult<String> {
    let meta = file.metadata()?;
    if !meta.is_dir() && (!meta.is_file() || meta.nlink() != 1) {
        return Err(VaultError::path());
    }
    Ok(format!("{}:{}", meta.dev(), meta.ino()))
}

pub(crate) fn reserve(file: &File) -> VaultResult<()> {
    file.try_lock().map_err(|_| VaultError::busy())
}

impl Dir {
    pub fn root(path: &Path) -> VaultResult<Self> {
        let fd = fs::open(
            path,
            OFlags::DIRECTORY | OFlags::NOFOLLOW | OFlags::CLOEXEC,
            Mode::empty(),
        )
        .map_err(io::Error::from)?;
        Ok(Self { handle: fd.into() })
    }

    pub fn child(&self, name: &str) -> VaultResult<Self> {
        let fd = self.open_at(name, OFlags::DIRECTORY)?;
        Ok(Self { handle: fd })
    }

    fn open_at(&self, name: &str, flags: OFlags) -> VaultResult<File> {
        let fd = fs::openat(
            &self.handle,
            name,
            flags | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC,
            Mode::from_raw_mode(0o600),
        )
        .map_err(io::Error::from)?;
        Ok(fd.into())
    }

    pub fn open(&self, name: &str, writable: bool) -> VaultResult<File> {
        let file = self.open_at(
            name,
            if writable {
                OFlags::RDWR
            } else {
                OFlags::RDONLY
            },
        )?;
        if !file.metadata()?.is_file() {
            return Err(VaultError::path());
        }
        identity(&file)?;
        Ok(file)
    }

    pub fn create(&self, name: &str) -> VaultResult<File> {
        self.open_at(name, OFlags::RDWR | OFlags::CREATE | OFlags::EXCL)
    }

    pub fn mkdir(&self, name: &str) -> VaultResult<()> {
        fs::mkdirat(&self.handle, name, Mode::from_raw_mode(0o700)).map_err(io::Error::from)?;
        self.sync()
    }

    pub fn entries(&self) -> VaultResult<Vec<OsString>> {
        let mut names = Vec::new();
        for item in fs::Dir::read_from(&self.handle).map_err(io::Error::from)? {
            let item = item.map_err(io::Error::from)?;
            let name = item.file_name().to_bytes();
            if name != b"." && name != b".." {
                names.push(OsString::from_vec(name.to_vec()));
            }
        }
        Ok(names)
    }

    pub fn kind(&self, name: &str) -> VaultResult<Option<Kind>> {
        let stat = match fs::statat(&self.handle, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => stat,
            Err(rustix::io::Errno::NOENT) => return Ok(None),
            Err(e) => return Err(io::Error::from(e).into()),
        };
        Ok(Some(match FileType::from_raw_mode(stat.st_mode) {
            FileType::Directory => Kind::Dir,
            FileType::RegularFile if stat.st_nlink == 1 => Kind::File,
            _ => Kind::Other,
        }))
    }

    /// On success the old inode is still available at the staging name.
    /// A filesystem without atomic exchange/no-replace support fails closed.
    pub fn publish(&self, tmp: &str, target: &str, replace: bool) -> VaultResult<()> {
        let flags = if replace {
            RenameFlags::EXCHANGE
        } else {
            RenameFlags::NOREPLACE
        };
        fs::renameat_with(&self.handle, tmp, &self.handle, target, flags)
            .map_err(io::Error::from)?;
        self.sync()
    }

    pub fn remove(&self, name: &str) -> VaultResult<()> {
        fs::unlinkat(&self.handle, name, AtFlags::empty()).map_err(io::Error::from)?;
        self.sync()
    }

    fn sync(&self) -> VaultResult<()> {
        fs::fsync(&self.handle).map_err(io::Error::from)?;
        Ok(())
    }

    pub fn backup_name(tmp: &str) -> String {
        tmp.to_owned()
    }
}
