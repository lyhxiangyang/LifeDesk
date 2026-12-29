//! The host supplies the recycle service. There is deliberately no delete
//! fallback. Only a verified, privately staged file can be passed to it.

use std::path::Path;

use crate::{platform::Dir, VaultError, VaultResult};

pub struct RecycleTarget<'a> {
    pub(crate) path: &'a Path,
    pub(crate) parent: &'a Dir,
    pub(crate) identity: &'a str,
    pub(crate) version: &'a str,
}

impl RecycleTarget<'_> {
    pub fn path(&self) -> &Path {
        self.path
    }

    pub fn verify(&self) -> VaultResult<()> {
        let name = self
            .path
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or_else(VaultError::path)?;
        if self.path.canonicalize()? != self.path {
            return Err(VaultError::path());
        }
        let path = self.path.parent().ok_or_else(VaultError::path)?;
        if crate::platform::identity(&Dir::root(path)?.handle)?
            != crate::platform::identity(&self.parent.handle)?
        {
            return Err(VaultError::conflict());
        }
        self.parent.verify(name, self.identity, self.version)
    }
}

pub trait RecycleBin {
    /// Move to a recoverable system location or leave the item alone and
    /// return an error. Never permanently delete or re-enter the vault.
    fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()>;
}

pub struct SystemRecycleBin;

fn unavailable() -> VaultError {
    VaultError::new("recycleUnavailable", "无法安全移入系统回收站，已停止清理")
}

impl RecycleBin for SystemRecycleBin {
    #[cfg(target_os = "macos")]
    fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
        use objc2_foundation::{NSFileManager, NSURL};
        let url = NSURL::from_file_path(target.path()).ok_or_else(unavailable)?;
        let reference = url.fileReferenceURL().ok_or_else(unavailable)?;
        target.verify()?;
        if reference.to_file_path().as_deref() != Some(target.path()) {
            return Err(VaultError::conflict());
        }
        NSFileManager::defaultManager()
            .trashItemAtURL_resultingItemURL_error(&reference, None)
            .map_err(|_| unavailable())
    }

    #[cfg(windows)]
    fn recycle(&self, target: &RecycleTarget<'_>) -> VaultResult<()> {
        target.verify()?;
        // Shell operations require a dedicated single-threaded apartment.
        let path = target.path().to_path_buf();
        let id = target.identity.to_owned();
        let version = target.version.to_owned();
        std::thread::Builder::new()
            .spawn(move || shell::recycle(&path, id, version))?
            .join()
            .map_err(|_| unavailable())?
    }

    #[cfg(not(any(target_os = "macos", windows)))]
    fn recycle(&self, _: &RecycleTarget<'_>) -> VaultResult<()> {
        Err(unavailable())
    }
}

#[cfg(windows)]
mod shell {
    use super::*;
    use std::{
        mem::size_of,
        path::PathBuf,
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
    };
    use windows::{
        core::{implement, Ref, Result as WinResult, HRESULT, HSTRING, PCWSTR},
        Win32::{
            Foundation::E_ABORT,
            Storage::FileSystem::GetDriveTypeW,
            System::{Com::*, WindowsProgramming::DRIVE_FIXED},
            UI::Shell::*,
        },
    };

    #[implement(IFileOperationProgressSink)]
    struct RecycleOnly {
        path: PathBuf,
        id: String,
        version: String,
        recycled: Arc<AtomicBool>,
    }

    impl IFileOperationProgressSink_Impl for RecycleOnly_Impl {
        fn PreDeleteItem(&self, flags: u32, _: Ref<IShellItem>) -> WinResult<()> {
            if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
                return Err(E_ABORT.into());
            }
            let path = &self.path;
            let valid = path
                .parent()
                .zip(path.file_name().and_then(|s| s.to_str()))
                .is_some_and(|(parent, name)| {
                    Dir::root(parent)
                        .and_then(|d| d.verify(name, &self.id, &self.version))
                        .is_ok()
                });
            if !valid {
                return Err(E_ABORT.into());
            }
            Ok(())
        }
        fn PostDeleteItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            hr: HRESULT,
            result: Ref<IShellItem>,
        ) -> WinResult<()> {
            hr.ok()?;
            self.recycled.store(!result.is_null(), Ordering::Release);
            Ok(())
        }
        fn StartOperations(&self) -> WinResult<()> {
            Ok(())
        }
        fn FinishOperations(&self, hr: HRESULT) -> WinResult<()> {
            hr.ok()
        }
        fn UpdateProgress(&self, _: u32, _: u32) -> WinResult<()> {
            Ok(())
        }
        fn ResetTimer(&self) -> WinResult<()> {
            Ok(())
        }
        fn PauseTimer(&self) -> WinResult<()> {
            Ok(())
        }
        fn ResumeTimer(&self) -> WinResult<()> {
            Ok(())
        }
        fn PreRenameItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> WinResult<()> {
            Err(E_ABORT.into())
        }
        fn PostRenameItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            hr: HRESULT,
            _: Ref<IShellItem>,
        ) -> WinResult<()> {
            hr.ok()
        }
        fn PreMoveItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
        ) -> WinResult<()> {
            Err(E_ABORT.into())
        }
        fn PostMoveItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            hr: HRESULT,
            _: Ref<IShellItem>,
        ) -> WinResult<()> {
            hr.ok()
        }
        fn PreCopyItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
        ) -> WinResult<()> {
            Err(E_ABORT.into())
        }
        fn PostCopyItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            hr: HRESULT,
            _: Ref<IShellItem>,
        ) -> WinResult<()> {
            hr.ok()
        }
        fn PreNewItem(&self, _: u32, _: Ref<IShellItem>, _: &PCWSTR) -> WinResult<()> {
            Err(E_ABORT.into())
        }
        fn PostNewItem(
            &self,
            _: u32,
            _: Ref<IShellItem>,
            _: &PCWSTR,
            _: &PCWSTR,
            _: u32,
            hr: HRESULT,
            _: Ref<IShellItem>,
        ) -> WinResult<()> {
            hr.ok()
        }
    }

    pub(super) fn recycle(path: &Path, id: String, version: String) -> VaultResult<()> {
        let raw = path.to_str().ok_or_else(unavailable)?;
        let normal = raw.strip_prefix(r"\\?\").unwrap_or(raw);
        if !normal
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_alphabetic)
            || normal.get(1..3) != Some(":\\")
            || normal.encode_utf16().count() >= 260
        {
            return Err(unavailable());
        }
        let root = HSTRING::from(&normal[..3]);
        let name = HSTRING::from(normal);
        let recycled = Arc::new(AtomicBool::new(false));
        // SAFETY: Both UTF-16 strings stay live throughout the synchronous
        // operation. COM objects are dropped in this STA before uninitializing.
        unsafe {
            CoInitializeEx(None, COINIT_APARTMENTTHREADED)
                .ok()
                .map_err(|_| unavailable())?;
            let outcome = (|| -> WinResult<()> {
                if GetDriveTypeW(&root) != DRIVE_FIXED {
                    return Err(E_ABORT.into());
                }
                let mut query = SHQUERYRBINFO {
                    cbSize: size_of::<SHQUERYRBINFO>() as u32,
                    ..Default::default()
                };
                SHQueryRecycleBinW(&root, &mut query)?;
                let item: IShellItem = SHCreateItemFromParsingName(&name, None)?;
                let operation: IFileOperation =
                    CoCreateInstance(&FileOperation, None, CLSCTX_INPROC_SERVER)?;
                let sink: IFileOperationProgressSink = RecycleOnly {
                    path: path.into(),
                    id,
                    version,
                    recycled: recycled.clone(),
                }
                .into();
                operation.SetOperationFlags(
                    FOFX_RECYCLEONDELETE
                        | FOFX_EARLYFAILURE
                        | FOF_NO_CONNECTED_ELEMENTS
                        | FOF_NOERRORUI
                        | FOF_SILENT
                        | FOF_NORECURSION,
                )?;
                operation.DeleteItem(&item, &sink)?;
                operation.PerformOperations()?;
                if operation.GetAnyOperationsAborted()?.as_bool()
                    || !recycled.load(Ordering::Acquire)
                {
                    return Err(E_ABORT.into());
                }
                Ok(())
            })();
            CoUninitialize();
            outcome.map_err(|_| unavailable())
        }
    }
}
