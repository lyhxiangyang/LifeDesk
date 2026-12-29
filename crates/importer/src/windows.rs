//! Pin the entire chain of checked directories without FILE_SHARE_DELETE.
//! Never dereference reparse points, including junctions and cloud placeholders.

use std::{
    ffi::{OsStr, OsString},
    fs::{self, File, OpenOptions},
    io,
    os::windows::{ffi::OsStrExt, fs::OpenOptionsExt, io::AsRawHandle},
    path::{Path, PathBuf},
    ptr,
    sync::Arc,
};

use windows_sys::Win32::Storage::FileSystem::*;

use crate::{
    paths::{Id, Kind, Space},
    ImportError, Result,
};

#[derive(Clone, Debug)]
pub(crate) struct Dir {
    chain: Vec<Arc<File>>,
    path: PathBuf,
    pub id: Id,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Stamp {
    pub id: Id,
    pub len: u64,
    modified: u64,
}

fn combine(high: u32, low: u32) -> u64 {
    u64::from(high) << 32 | u64::from(low)
}

fn kind(file: &File) -> Result<Kind> {
    let mut info = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: file owns a live handle and info is writable for this call.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut info) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    let id = Id(
        u64::from(info.dwVolumeSerialNumber),
        combine(info.nFileIndexHigh, info.nFileIndexLow),
    );
    let attrs = info.dwFileAttributes;
    Ok(if attrs & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
        Kind::Link
    } else if attrs & FILE_ATTRIBUTE_DEVICE != 0 {
        Kind::Special
    } else if attrs & FILE_ATTRIBUTE_DIRECTORY != 0 {
        Kind::Dir(id)
    } else if info.nNumberOfLinks == 1 {
        let modified = info.ftLastWriteTime;
        Kind::File(Stamp {
            id,
            len: combine(info.nFileSizeHigh, info.nFileSizeLow),
            modified: combine(modified.dwHighDateTime, modified.dwLowDateTime),
        })
    } else {
        Kind::Special
    })
}

pub(crate) fn stamp(file: &File) -> Result<Stamp> {
    match kind(file)? {
        Kind::File(state) => Ok(state),
        _ => Err(ImportError::new("unsafePath")),
    }
}

pub(crate) fn sync_file(file: &File) -> Result<()> {
    file.sync_all()?;
    Ok(())
}

fn attributes(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .access_mode(0)
        .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(path)
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

impl Dir {
    fn pin(path: &Path, chain: &mut Vec<Arc<File>>) -> Result<Id> {
        let file = attributes(path)?;
        let Kind::Dir(id) = kind(&file)? else {
            return Err(ImportError::new("unsafePath"));
        };
        chain.push(Arc::new(file));
        Ok(id)
    }

    pub fn root(path: &Path) -> Result<Self> {
        let mut chain = Vec::new();
        let ancestors: Vec<_> = path.ancestors().skip(1).collect();
        for ancestor in ancestors.into_iter().rev() {
            if ancestor.is_absolute() {
                Self::pin(ancestor, &mut chain)?;
            }
        }
        let id = Self::pin(path, &mut chain)?;
        Ok(Self {
            chain,
            path: path.to_owned(),
            id,
        })
    }

    pub fn child(&self, name: &OsStr) -> Result<Self> {
        let path = self.path.join(name);
        let mut chain = self.chain.clone();
        let id = Self::pin(&path, &mut chain)?;
        Ok(Self { chain, path, id })
    }

    pub fn mkdir(&self, name: &str) -> Result<()> {
        Ok(fs::create_dir(self.path.join(name))?)
    }

    pub fn read(&self, name: &str) -> Result<File> {
        Ok(OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?)
    }

    pub fn create(&self, name: &str) -> Result<File> {
        Ok(OpenOptions::new()
            .write(true)
            .create_new(true)
            .share_mode(FILE_SHARE_READ)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?)
    }

    pub fn entries(&self) -> Result<Vec<OsString>> {
        Ok(fs::read_dir(&self.path)?
            .map(|e| e.map(|f| f.file_name()))
            .collect::<io::Result<_>>()?)
    }

    pub fn inspect(&self, name: &str) -> Result<Option<Kind>> {
        match attributes(&self.path.join(name)) {
            Ok(file) => Ok(Some(kind(&file)?)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error.into()),
        }
    }

    pub fn space(&self) -> Result<Space> {
        // Request directory creation rights without writing a probe file.
        let parent = OpenOptions::new()
            .access_mode(FILE_ADD_SUBDIRECTORY)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&self.path)
            .map_err(|_| ImportError::new("readOnly"))?;
        if kind(&parent)? != Kind::Dir(self.id) {
            return Err(ImportError::new("unsafePath"));
        }
        let directory = wide(&self.path);
        let mut available = 0;
        // SAFETY: directory is terminated UTF-16. Only the caller's available
        // byte count is requested. This accounts for user quotas.
        if unsafe {
            GetDiskFreeSpaceExW(
                directory.as_ptr(),
                &mut available,
                ptr::null_mut(),
                ptr::null_mut(),
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        let root = wide(self.path.ancestors().last().unwrap());
        let (mut sectors, mut bytes, mut free, mut total) = (0, 0, 0, 0);
        // SAFETY: the root buffer is NUL-terminated and all output pointers
        // refer to distinct writable integers for the duration of the call.
        if unsafe {
            GetDiskFreeSpaceW(
                root.as_ptr(),
                &mut sectors,
                &mut bytes,
                &mut free,
                &mut total,
            )
        } == 0
        {
            return Err(io::Error::last_os_error().into());
        }
        Ok(Space {
            available,
            unit: u64::from(sectors) * u64::from(bytes),
        })
    }

    pub fn sync(&self) -> Result<()> {
        // File contents are flushed individually. Publish requests write-through.
        Ok(())
    }

    pub fn barrier(&self) -> Result<()> {
        self.sync()
    }

    pub fn publish(&self, from: &str, to: &str) -> Result<()> {
        let from = wide(&self.path.join(from));
        let to = wide(&self.path.join(to));
        // SAFETY: live, NUL-terminated UTF-16 buffers. Same pinned parent,
        // no copy fallback and no MOVEFILE_REPLACE_EXISTING.
        if unsafe { MoveFileExW(from.as_ptr(), to.as_ptr(), MOVEFILE_WRITE_THROUGH) } == 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    }
}
