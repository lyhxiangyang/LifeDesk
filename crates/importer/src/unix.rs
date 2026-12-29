//! Resolve every name against the already checked directory descriptor. Even
//! a replaced ancestor cannot redirect an open, creation or rename into a link.

use std::{
    ffi::{OsStr, OsString},
    fs::File,
    os::unix::ffi::OsStringExt,
    path::{Component, Path},
    sync::Arc,
};

use rustix::fs::{self, AtFlags, FileType, Mode, OFlags, RenameFlags, Stat};

use crate::{
    paths::{Id, Kind, Space},
    ImportError, Result,
};

#[derive(Clone, Debug)]
pub(crate) struct Dir {
    handle: Arc<File>,
    pub id: Id,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Stamp {
    pub id: Id,
    pub len: u64,
    modified: (i64, u64),
    changed: (i64, u64),
}

// Device numbers and timestamp fields have different signedness on Darwin
// and Linux. Only equality on the same volume matters here.
#[allow(clippy::unnecessary_cast)]
fn kind(stat: Stat) -> Kind {
    let id = Id(stat.st_dev as u64, stat.st_ino as u64);
    match FileType::from_raw_mode(stat.st_mode) {
        FileType::Directory => Kind::Dir(id),
        FileType::RegularFile if stat.st_nlink == 1 && stat.st_size >= 0 => Kind::File(Stamp {
            id,
            len: stat.st_size as u64,
            modified: (stat.st_mtime as i64, stat.st_mtime_nsec as u64),
            changed: (stat.st_ctime as i64, stat.st_ctime_nsec as u64),
        }),
        FileType::Symlink => Kind::Link,
        _ => Kind::Special,
    }
}

pub(crate) fn stamp(file: &File) -> Result<Stamp> {
    match kind(fs::fstat(file)?) {
        Kind::File(state) => Ok(state),
        _ => Err(ImportError::new("unsafePath")),
    }
}

pub(crate) fn sync_file(file: &File) -> Result<()> {
    // On macOS File::sync_all requests a device-wide cache flush. Submit
    // each file with fsync, then use the full barrier at the batch boundary.
    fs::fsync(file)?;
    Ok(())
}

impl Dir {
    fn from_file(file: File) -> Result<Self> {
        let Kind::Dir(id) = kind(fs::fstat(&file)?) else {
            return Err(ImportError::new("unsafePath"));
        };
        Ok(Self {
            handle: Arc::new(file),
            id,
        })
    }

    pub fn root(path: &Path) -> Result<Self> {
        let fd = fs::open("/", OFlags::DIRECTORY | OFlags::CLOEXEC, Mode::empty())?;
        let mut dir = Self::from_file(fd.into())?;
        for part in path.components() {
            match part {
                Component::RootDir => (),
                Component::Normal(name) => dir = dir.child(name)?,
                _ => return Err(ImportError::new("unsafePath")),
            }
        }
        Ok(dir)
    }

    fn open(&self, name: &OsStr, flags: OFlags) -> Result<File> {
        let file = fs::openat(
            &*self.handle,
            name,
            flags | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::CLOEXEC | OFlags::NOCTTY,
            Mode::from_raw_mode(0o600),
        )?;
        Ok(file.into())
    }

    pub fn child(&self, name: &OsStr) -> Result<Self> {
        Self::from_file(self.open(name, OFlags::DIRECTORY)?)
    }

    pub fn mkdir(&self, name: &str) -> Result<()> {
        fs::mkdirat(&*self.handle, name, Mode::from_raw_mode(0o700))?;
        Ok(())
    }

    pub fn read(&self, name: &str) -> Result<File> {
        self.open(name.as_ref(), OFlags::RDONLY)
    }

    pub fn create(&self, name: &str) -> Result<File> {
        self.open(
            name.as_ref(),
            OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY,
        )
    }

    pub fn entries(&self) -> Result<Vec<OsString>> {
        let mut names = Vec::new();
        for entry in fs::Dir::read_from(&*self.handle)? {
            let entry = entry?;
            let name = entry.file_name().to_bytes();
            if !matches!(name, b"." | b"..") {
                names.push(OsString::from_vec(name.to_vec()));
            }
        }
        Ok(names)
    }

    pub fn inspect(&self, name: &str) -> Result<Option<Kind>> {
        match fs::statat(&*self.handle, name, AtFlags::SYMLINK_NOFOLLOW) {
            Ok(stat) => Ok(Some(kind(stat))),
            Err(rustix::io::Errno::NOENT) => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn space(&self) -> Result<Space> {
        fs::accessat(
            &*self.handle,
            ".",
            fs::Access::WRITE_OK | fs::Access::EXEC_OK,
            AtFlags::empty(),
        )
        .map_err(|_| ImportError::new("readOnly"))?;
        let stat = fs::fstatvfs(&*self.handle)?;
        let unit = if stat.f_frsize == 0 {
            stat.f_bsize
        } else {
            stat.f_frsize
        };
        Ok(Space {
            available: stat.f_bavail.saturating_mul(unit),
            unit,
        })
    }

    pub fn sync(&self) -> Result<()> {
        fs::fsync(&*self.handle)?;
        Ok(())
    }

    pub fn barrier(&self) -> Result<()> {
        self.handle.sync_all()?;
        Ok(())
    }

    pub fn publish(&self, from: &str, to: &str) -> Result<()> {
        fs::renameat_with(
            &*self.handle,
            from,
            &*self.handle,
            to,
            RenameFlags::NOREPLACE,
        )?;
        Ok(())
    }
}
