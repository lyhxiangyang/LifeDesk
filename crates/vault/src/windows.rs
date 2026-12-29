//! Directory handles held without FILE_SHARE_DELETE prevent moving the checked
//! ancestors underneath a Windows path operation. Never traverse reparse points.

use std::{
    ffi::OsString,
    fs::{self, File, Metadata, OpenOptions},
    io,
    os::windows::{
        ffi::OsStrExt,
        fs::{MetadataExt, OpenOptionsExt},
        io::AsRawHandle,
    },
    path::{Path, PathBuf},
    sync::Arc,
};

use windows_sys::Win32::Storage::FileSystem::*;

use crate::{paths::Kind, VaultError, VaultResult};

pub(crate) struct Dir {
    pub handle: File,
    path: PathBuf,
    parents: Vec<Arc<File>>,
}

pub(crate) fn linked(meta: &Metadata) -> bool {
    meta.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0
}

pub(crate) fn identity(file: &File) -> VaultResult<String> {
    let mut data = BY_HANDLE_FILE_INFORMATION::default();
    // SAFETY: The handle stays open for the call and data is writable.
    if unsafe { GetFileInformationByHandle(file.as_raw_handle(), &mut data) } == 0 {
        return Err(io::Error::last_os_error().into());
    }
    if data.dwFileAttributes & (FILE_ATTRIBUTE_REPARSE_POINT | FILE_ATTRIBUTE_DEVICE) != 0
        || (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY == 0 && data.nNumberOfLinks != 1)
    {
        return Err(VaultError::path());
    }
    Ok(format!(
        "{}:{}:{}",
        data.dwVolumeSerialNumber, data.nFileIndexHigh, data.nFileIndexLow
    ))
}

pub(super) struct ReservedFile {
    pub file: File,
}

impl ReservedFile {
    pub fn try_acquire(file: File) -> VaultResult<Self> {
        // Writable handles already exclude writers via share_mode. Check for
        // pre-existing byte-range locks without locking out our verification read.
        file.try_lock().map_err(|_| VaultError::busy())?;
        file.unlock()?;
        Ok(Self { file })
    }
}

fn wide(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}

impl Dir {
    pub fn root(path: &Path) -> VaultResult<Self> {
        let handle = OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(path)?;
        if !handle.metadata()?.is_dir() {
            return Err(VaultError::path());
        }
        identity(&handle)?;
        Ok(Self {
            handle,
            path: path.to_owned(),
            parents: Vec::new(),
        })
    }

    pub fn child(&self, name: &str) -> VaultResult<Self> {
        let mut child = Self::root(&self.path.join(name))?;
        child.parents = self.parents.clone();
        child.parents.push(Arc::new(self.handle.try_clone()?));
        Ok(child)
    }

    pub fn open(&self, name: &str, writable: bool) -> VaultResult<File> {
        let mut options = OpenOptions::new();
        options
            .read(true)
            .write(writable)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT);
        if writable {
            options.share_mode(FILE_SHARE_READ | FILE_SHARE_DELETE);
        }
        let file = options.open(self.path.join(name))?;
        if !file.metadata()?.is_file() {
            return Err(VaultError::path());
        }
        identity(&file)?;
        Ok(file)
    }

    pub fn create(&self, name: &str) -> VaultResult<File> {
        Ok(OpenOptions::new()
            .read(true)
            .write(true)
            .create_new(true)
            .custom_flags(FILE_FLAG_OPEN_REPARSE_POINT)
            .open(self.path.join(name))?)
    }

    pub fn mkdir(&self, name: &str) -> VaultResult<()> {
        Ok(fs::create_dir(self.path.join(name))?)
    }

    pub fn entries(&self) -> VaultResult<Vec<OsString>> {
        Ok(fs::read_dir(&self.path)?
            .map(|e| e.map(|v| v.file_name()))
            .collect::<io::Result<_>>()?)
    }

    pub fn kind(&self, name: &str) -> VaultResult<Option<Kind>> {
        match fs::symlink_metadata(self.path.join(name)) {
            Ok(meta) => Ok(Some(if linked(&meta) {
                Kind::Other
            } else if meta.is_dir() {
                Kind::Dir
            } else if meta.is_file() {
                Kind::File
            } else {
                Kind::Other
            })),
            Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    pub fn publish(&self, tmp: &str, target: &str, replace: bool) -> VaultResult<()> {
        let source = wide(&self.path.join(tmp));
        let dest = wide(&self.path.join(target));
        let result = if replace {
            let backup = Self::backup_name(tmp);
            if self.kind(&backup)?.is_some() {
                return Err(VaultError::exists());
            }
            let saved = wide(&self.path.join(backup));
            // SAFETY: All paths are distinct, terminated UTF-16 strings kept
            // alive for the entire synchronous call. Reserved arguments are null.
            unsafe {
                ReplaceFileW(
                    dest.as_ptr(),
                    source.as_ptr(),
                    saved.as_ptr(),
                    0,
                    std::ptr::null(),
                    std::ptr::null(),
                )
            }
        } else {
            // SAFETY: Both buffers remain alive. No REPLACE_EXISTING flag.
            unsafe { MoveFileExW(source.as_ptr(), dest.as_ptr(), MOVEFILE_WRITE_THROUGH) }
        };
        if result == 0 {
            return Err(io::Error::last_os_error().into());
        }
        Ok(())
    }

    pub fn remove(&self, name: &str) -> VaultResult<()> {
        Ok(fs::remove_file(self.path.join(name))?)
    }

    pub fn backup_name(tmp: &str) -> String {
        format!("{tmp}.bak")
    }
}
