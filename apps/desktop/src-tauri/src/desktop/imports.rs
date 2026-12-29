//! Pickers and import plans stay native. Only a verified, published copy can
//! reach the registry. The public report contains no source root or note text.
use std::{
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        MutexGuard, TryLockError,
    },
    time::{SystemTime, UNIX_EPOCH},
};

use lifedesk_importer::{
    execute_import, plan_import, ImportError, ImportPlan, ImportProgress, ImportReport,
    ImportRequest, ImportedVault,
};
use lifedesk_vault::{StateArea, VaultError, VaultInfo, VaultResult};
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::{invalid, Desktop};
use crate::{
    error,
    storage::{local_directory, valid_name},
};

pub(super) struct Pending {
    id: String,
    plan: ImportPlan,
    roots: Vec<PathBuf>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    PlanImport { folder_name: String },
    ExecuteImport { plan_id: String },
}

#[derive(Serialize)]
#[serde(untagged)]
pub(crate) enum Reply {
    Preview(Option<ImportPreview>),
    Published(ImportResult),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportPreview {
    id: String,
    source_name: String,
    folder_name: String,
    destination: String,
    report: ImportReport,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct ImportResult {
    vault: Option<VaultInfo>,
    report: ImportReport,
    destination: String,
    warnings: Vec<String>,
}

pub(crate) fn import_error(issue: VaultError) -> ImportError {
    ImportError {
        code: issue.code,
        message: issue.message,
        path: None,
        partial_dir: None,
    }
}

fn check_cancelled(stop: &AtomicBool) -> VaultResult<()> {
    if stop.load(Ordering::Relaxed) {
        return Err(error("cancelled", "已取消导入"));
    }
    Ok(())
}

fn plan_id() -> VaultResult<String> {
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| error("state", "无法生成导入编号，请重试。"))?;
    let stamp = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    Ok(format!(
        "import-{stamp:032}-{:032x}",
        u128::from_be_bytes(bytes)
    ))
}

impl Desktop {
    pub(super) fn registration_guard(&self) -> VaultResult<MutexGuard<'_, ()>> {
        self.registrations.try_lock().map_err(|e| match e {
            TryLockError::WouldBlock => error("busy", "正在导入或登记知识库，请稍后重试。"),
            TryLockError::Poisoned(_) => error("state", "知识库登记中断，请重启后核对。"),
        })
    }

    fn reserved_roots(&self) -> VaultResult<Vec<PathBuf>> {
        let mut roots = vec![self.storage.directory.clone()];
        roots.extend(
            self.storage
                .vault
                .list_vaults()?
                .into_iter()
                .map(|v| PathBuf::from(v.root)),
        );
        Ok(roots)
    }

    fn take_import(&self, id: &str) -> VaultResult<Pending> {
        if !id.starts_with("import-")
            || id.len() > 128
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
        {
            return Err(invalid());
        }
        let pending = self
            .import
            .lock()
            .map_err(|_| invalid())?
            .take_if(|p| p.id == id);
        if let Some(pending) = pending {
            return Ok(pending);
        }
        if self
            .storage
            .vault
            .get_json(StateArea::Imports, id)?
            .is_some()
        {
            return Err(error(
                "alreadyImported",
                "副本已生成，请查看导入报告。如需再次导入，请选择新位置。",
            ));
        }
        Err(error(
            "stalePlan",
            "导入预览已失效或已取消，请重新选择目录并检查。",
        ))
    }

    pub(super) fn discard_import(&self, id: &str) -> VaultResult<()> {
        self.take_import(id).map(drop)
    }

    pub(super) fn import_reports(&self) -> VaultResult<Vec<ImportResult>> {
        self.storage
            .vault
            .list_json(StateArea::Imports)?
            .into_iter()
            .rev()
            .filter(|row| row.key.starts_with("import-"))
            .map(|row| Ok(serde_json::from_value(row.value)?))
            .collect()
    }

    pub(crate) fn run_import(
        &self,
        command: Value,
        stop: &AtomicBool,
        mut pick: impl FnMut(&str) -> VaultResult<Option<PathBuf>>,
        progress: impl FnMut(ImportProgress),
    ) -> Result<Reply, ImportError> {
        match serde_json::from_value(command).map_err(|_| import_error(invalid()))? {
            Command::PlanImport { folder_name } => {
                valid_name(&folder_name).map_err(import_error)?;
                if folder_name.encode_utf16().count() > 255 {
                    return Err(import_error(invalid()));
                }
                let mut choose = |title: &str| {
                    check_cancelled(stop)?;
                    let path = pick(title)?;
                    check_cancelled(stop)?;
                    path.as_deref().map(local_directory).transpose()
                };
                let Some(source) = choose("选择原知识库（仅读取）").map_err(import_error)?
                else {
                    return Ok(Reply::Preview(None));
                };
                // The importer intentionally permits exact registered roots
                // as sources. The host's state directory is never a vault.
                if source.starts_with(&self.storage.directory)
                    || self.storage.directory.starts_with(&source)
                {
                    return Err(import_error(error(
                        "unsafePath",
                        "原库不能是应用数据目录、它的上级或下级目录。",
                    )));
                }
                let source_name = source
                    .file_name()
                    .and_then(|s| s.to_str())
                    .ok_or_else(|| import_error(invalid()))?
                    .to_owned();
                let title = format!("选择新副本「{folder_name}」的上级目录");
                let Some(destination_parent) = choose(&title).map_err(import_error)? else {
                    return Ok(Reply::Preview(None));
                };
                let target = destination_parent.join(&folder_name);
                let roots = self.reserved_roots().map_err(import_error)?;
                if roots.contains(&target) {
                    return Err(import_error(error(
                        "alreadyExists",
                        "目标位置已被使用。请直接打开已有副本，或选择新的文件夹名。",
                    )));
                }
                // Keep the canonical Windows prefix. The picker compares this
                // value with the registered root, including after a restart.
                let destination = target.to_string_lossy().into_owned();
                let request = ImportRequest {
                    source,
                    destination_parent,
                    folder_name: folder_name.clone(),
                    registered_roots: roots.clone(),
                };
                let plan = plan_import(request, stop, progress)?;
                let id = plan_id().map_err(import_error)?;
                let preview = ImportPreview {
                    id: id.clone(),
                    source_name,
                    folder_name,
                    destination,
                    report: plan.report().clone(),
                };
                check_cancelled(stop).map_err(import_error)?;
                // At most one potentially large inventory is kept for review.
                *self.import.lock().map_err(|_| import_error(invalid()))? =
                    Some(Pending { id, plan, roots });
                Ok(Reply::Preview(Some(preview)))
            }
            Command::ExecuteImport { plan_id } => {
                let _roots = self.registration_guard().map_err(import_error)?;
                let pending = self.take_import(&plan_id).map_err(import_error)?;
                check_cancelled(stop).map_err(import_error)?;
                if pending.roots != self.reserved_roots().map_err(import_error)? {
                    return Err(import_error(error(
                        "stalePlan",
                        "已登记的知识库发生变化，请重新检查导入范围。",
                    )));
                }
                let copy = execute_import(pending.plan, stop, progress)?;
                Ok(Reply::Published(self.finish_import(&plan_id, copy)))
            }
        }
    }

    fn save_report(&self, id: &str, result: &ImportResult) -> VaultResult<()> {
        self.storage
            .vault
            .put_json(StateArea::Imports, id, &serde_json::to_value(result)?)
    }

    // Beyond the publication point a failure is a warning on a real copy.
    // Save a receipt before scanning, so an interrupted scan cannot suggest
    // copying again. The ordinary picker can always open the published root.
    fn finish_import(&self, id: &str, copy: ImportedVault) -> ImportResult {
        let mut result = ImportResult {
            destination: copy.root.to_string_lossy().into_owned(),
            vault: None,
            report: copy.report,
            warnings: vec![],
        };
        match self.writes().and_then(|mut writes| {
            let info = self.storage.register(&copy.root, None)?;
            result.destination.clone_from(&info.root);
            result.vault = Some(info.clone());
            result
                .warnings
                .push("副本已登记，目录和图片可能尚未核对完成，请刷新知识库。".into());
            let _ = self.save_report(id, &result);
            result.warnings.clear();
            match self.storage.vault.register_imported_images(&info.id) {
                Ok(images) if !images.skipped.is_empty() => result.warnings.push(format!(
                    "有 {} 项无法核实，相关图片保留原位，未纳入清理。",
                    images.skipped.len()
                )),
                Err(_) => result
                    .warnings
                    .push("未能完成图片登记，图片已保留在副本中。".into()),
                Ok(_) => (),
            }
            match self.scan(&info.id, &mut writes) {
                Ok(catalog) if !catalog.skipped.is_empty() => result.warnings.push(format!(
                    "目录扫描跳过了 {} 项，请核对副本和导入报告。",
                    catalog.skipped.len()
                )),
                Err(_) => result
                    .warnings
                    .push("目录未能完整读取，请刷新知识库。".into()),
                Ok(_) => (),
            }
            if self.index.status().error.is_some() {
                result
                    .warnings
                    .push("检索索引可能不完整，请在设置中检查或重建。".into());
            }
            Ok(())
        }) {
            Ok(()) => (),
            Err(_) => result.warnings.push(
                "独立副本已生成，但登记未完成。请从下方位置直接打开副本，无需再次导入。".into(),
            ),
        }
        if self.save_report(id, &result).is_err() {
            result
                .warnings
                .push("未能保存完整的导入报告，请记下副本位置并检查本机空间。".into());
        }
        result
    }
}
