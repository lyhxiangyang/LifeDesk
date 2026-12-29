//! Import an existing directory into a new, independent local vault.
//!
//! Keep the request and single-use plan in the native host. Run both operations
//! on a blocking worker. Only an `Ok(ImportedVault)` is eligible for registration.
//! The importer never registers a vault, edits the original or deletes a partial.

mod content;
mod inventory;
mod model;
mod paths;
#[cfg(unix)]
#[path = "unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "windows.rs"]
mod platform;
mod transfer;

pub use model::*;
pub use transfer::{execute_import, plan_import, ImportPlan};

type Result<T> = std::result::Result<T, ImportError>;
