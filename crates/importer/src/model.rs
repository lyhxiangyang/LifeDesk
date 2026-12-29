use std::{
    fmt, io,
    path::PathBuf,
    sync::atomic::{AtomicBool, Ordering},
};

use lifedesk_search::TextRange;
use serde::{Deserialize, Serialize};

use crate::Result;

/// The two directories must come from a trusted native picker. The destination
/// is an existing parent plus exactly one new component, never an arbitrary path.
#[derive(Debug)]
pub struct ImportRequest {
    pub source: PathBuf,
    pub destination_parent: PathBuf,
    pub folder_name: String,
    /// Supply registered vaults and any reserved state directories.
    pub registered_roots: Vec<PathBuf>,
}

/// A committed copy. Recheck registration policy in the host before opening.
#[derive(Debug)]
pub struct ImportedVault {
    pub root: PathBuf,
    pub report: ImportReport,
    pub images: Vec<ImportedImage>,
}

/// A confirmed local reference at import time, never authority to remove a file.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportedImage {
    pub image_path: String,
    pub note_path: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportReport {
    pub summary: ImportSummary,
    pub diagnostics: Vec<ImportDiagnostic>,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportSummary {
    /// Regular files admitted by the scan. Skipped subtrees are counted once.
    pub source_files: usize,
    /// Zero during preview, verified file count after publication.
    pub copied_files: usize,
    pub notes: usize,
    pub skipped: usize,
    pub converted_links: usize,
    pub source_bytes: u64,
    pub required_bytes: u64,
    pub available_bytes: u64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportDiagnostic {
    pub path: String,
    pub reason: String,
    /// Zero-based, half-open offsets into the original note, before conversion.
    pub range: Option<TextRange>,
}

impl ImportDiagnostic {
    pub(crate) fn file(path: &str, reason: &str) -> Self {
        Self {
            path: path.into(),
            reason: reason.into(),
            range: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ImportPhase {
    Scan,
    Analyze,
    Copy,
    Verify,
    Publish,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportProgress {
    pub phase: ImportPhase,
    pub completed: usize,
    pub total: Option<usize>,
}

pub(crate) struct Progress<'a> {
    pub cancel: &'a AtomicBool,
    pub notify: &'a mut dyn FnMut(ImportProgress),
}

impl Progress<'_> {
    pub fn emit(
        &mut self,
        phase: ImportPhase,
        completed: usize,
        total: Option<usize>,
    ) -> Result<()> {
        check_cancel(self.cancel)?;
        (self.notify)(ImportProgress {
            phase,
            completed,
            total,
        });
        check_cancel(self.cancel)
    }
}

pub(crate) fn check_cancel(cancel: &AtomicBool) -> Result<()> {
    if cancel.load(Ordering::Relaxed) {
        Err(ImportError::new("cancelled"))
    } else {
        Ok(())
    }
}

/// Only display-safe messages and relative paths cross the host boundary.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportError {
    pub code: String,
    pub message: String,
    pub path: Option<String>,
    /// A single, untrusted name under the selected destination parent, for
    /// manual inspection only. Never resume, register or delete it by name.
    pub partial_dir: Option<String>,
}

impl ImportError {
    pub(crate) fn new(code: &str) -> Self {
        let message = match code {
            "cancelled" => "已取消导入",
            "invalidInput" => "请输入有效的新文件夹名称",
            "unsafePath" => "请重新选择真实目录，路径中不能有链接或不安全的名称",
            "nestedRoot" => "新库、原库和已注册目录不能相互包含",
            "alreadyExists" => "目标已存在，请换用新名称",
            "collision" => "原库含大小写或字符规范化后重名的项目",
            "pathTooLong" => "路径过长或目录层级过深，请缩短后重试",
            "noSpace" => "目标磁盘可用空间不足",
            "readOnly" => "目标位置不可写，请选择其他目录",
            "sourceChanged" => "原库已变化或无法复核，请重新扫描",
            "verificationFailed" => "副本核对未通过，未登记新库",
            _ => "导入读写失败，请检查目录、文件占用和权限",
        };
        Self {
            code: code.into(),
            message: message.into(),
            path: None,
            partial_dir: None,
        }
    }

    pub(crate) fn at(mut self, path: &str) -> Self {
        if !path.is_empty() && self.path.is_none() {
            self.path = Some(path.into());
        }
        self
    }
}

impl fmt::Display for ImportError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.message)
    }
}

impl std::error::Error for ImportError {}

impl From<io::Error> for ImportError {
    fn from(error: io::Error) -> Self {
        use io::ErrorKind::*;
        Self::new(match error.kind() {
            StorageFull | QuotaExceeded => "noSpace",
            AlreadyExists => "alreadyExists",
            InvalidFilename => "pathTooLong",
            _ => "io",
        })
    }
}

#[cfg(unix)]
impl From<rustix::io::Errno> for ImportError {
    fn from(error: rustix::io::Errno) -> Self {
        io::Error::from(error).into()
    }
}
