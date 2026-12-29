//! Local Markdown storage and a durable, independently recoverable write journal.
//!
//! Keep one [Vault] per application data directory and share it between windows.
//! File operations are synchronous. Run them on a blocking thread. Only the
//! native folder picker should call [Vault::register_root]. Rebuildable search
//! indexes have their own database and are not opened by this crate.
//!
//! A [Change] contains the entire proposed Markdown body. New notes have no
//! note ID or base version. Updates require both, plus the registered path.
//! Declare dependencies using change IDs. A selection must include them all.
//! After [Vault::confirm], check each [ItemResult]. Files are published one
//! at a time and a later failure never rolls back another writer's work.
//! [Vault::open] only reconciles interrupted publications. To proceed with
//! pending or disputed changes, compare [Vault::recovery_items] with the
//! current disk state and obtain a new confirmation.
//!
//! For user-initiated renames, call [Vault::preview_rename] and then
//! [Vault::confirm_rename]. A partial move can be replanned with
//! [Vault::preview_rename_recovery]. Use [Vault::register_imported_images]
//! only for a newly imported copy. Image cleanup has separate preview and
//! confirmation methods and requires a [RecycleBin]. Persist all open editor
//! drafts and pause their changes while confirming either operation.
//!
//! Paths are root-relative, UTF-8 and slash-separated. Files above 32 MiB or
//! paths deeper than 64 components are skipped, never truncated. The sole
//! relative image resolver [Vault::read_note_image] also accepts parent
//! segments when they remain within the selected root.

mod cleanup;
mod journal;
mod library;
mod maintenance;
mod model;
mod paths;
#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
mod recycle;
mod rename;
mod state;
mod writer;

use std::{
    collections::HashMap,
    fs::File,
    path::PathBuf,
    sync::{Mutex, MutexGuard},
};

pub use cleanup::{CleanupItem, CleanupPreview, CleanupResult, ImageRegistration, ManagedImage};
pub use maintenance::MaintenanceIssue;
pub use model::*;
pub use recycle::{RecycleBin, RecycleTarget, SystemRecycleBin};
pub use rename::{RenameImpact, RenamePreview};

pub struct Vault(Mutex<Store>);

struct Store {
    db: rusqlite::Connection,
    previews: HashMap<String, writer::Proposal>,
    renames: HashMap<String, rename::RenameProposal>,
    cleanups: HashMap<String, CleanupPreview>,
    data_dir: PathBuf,
    #[cfg(test)]
    fault: Option<tests::Fault>,
    // Fields drop in declaration order. Keep the lock until SQLite has closed.
    _instance: FileLock,
}

struct FileLock {
    file: File,
}

impl FileLock {
    fn try_acquire(file: File) -> VaultResult<Self> {
        file.try_lock().map_err(|_| VaultError::busy())?;
        Ok(Self { file })
    }
}

impl Drop for FileLock {
    fn drop(&mut self) {
        // A child being spawned can briefly share the open file on Unix.
        // Closing just our descriptor would leave its flock in place.
        let _ = self.file.unlock();
    }
}

impl Vault {
    fn store(&self) -> VaultResult<MutexGuard<'_, Store>> {
        self.0.lock().map_err(|_| VaultError::state())
    }
}

#[cfg(test)]
mod tests;
