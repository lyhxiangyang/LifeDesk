use lifedesk_vault::{ConfirmRequest, RecycleBin, VaultResult};
use serde::Deserialize;
use serde_json::Value;
use tauri::ipc::InvokeResponseBody;

use super::{invalid, json, Desktop, Publications};
use crate::{error, storage::valid_name};

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Operation {
    DiscardImport {
        plan_id: String,
    },
    ImportReports {},
    PreviewRename {
        vault_id: String,
        note_id: String,
        new_name: String,
    },
    PreviewRenameRecovery {
        batch_id: String,
    },
    ConfirmRename {
        preview_id: String,
        version: String,
        operation_id: String,
    },
    PreviewImageCleanup {
        vault_id: String,
    },
    ConfirmImageCleanup {
        preview_id: String,
        version: String,
        operation_id: String,
        selected: Vec<String>,
    },
    CleanupHistory {
        vault_id: String,
    },
    RestoreInterruptedImage {
        cleanup_id: String,
        path: String,
    },
}

fn id(value: &str) -> VaultResult<()> {
    if value.len() != 32 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(invalid());
    }
    Ok(())
}

fn confirmation(prefix: &str, preview: &str, version: &str, operation: &str) -> VaultResult<()> {
    id(preview.strip_prefix(prefix).ok_or_else(invalid)?)?;
    if version.len() != 64
        || !version.bytes().all(|b| b.is_ascii_hexdigit())
        || operation.trim().is_empty()
        || operation.len() > 512
        || operation.chars().any(char::is_control)
    {
        return Err(invalid());
    }
    Ok(())
}

fn image_path(path: &str) -> VaultResult<()> {
    if path.split('/').count() > 64 {
        return Err(invalid());
    }
    for part in path.split('/') {
        valid_name(part)?;
    }
    Ok(())
}

impl Desktop {
    fn maintenance_preview(&self) -> VaultResult<std::sync::MutexGuard<'_, Publications>> {
        let writes = self.writes()?;
        if writes.maintenance.len() >= 8 {
            return Err(error("tooLarge", "请先关闭未使用的改名或清理预览。"));
        }
        Ok(writes)
    }

    fn refresh_after_maintenance(&self, writes: &mut Publications, preview: &str) {
        // An acknowledged replay may be much older than the current paths.
        // Always use a fresh catalog, never the paths stored in a receipt.
        if let Some(vault) = writes.maintenance.remove(preview) {
            writes.paths.remove(&vault);
            if self.scan(&vault, writes).is_err() {
                self.index.scan_failed(&vault);
            }
        }
    }

    pub fn operation(
        &self,
        command: Value,
        bin: &dyn RecycleBin,
    ) -> VaultResult<InvokeResponseBody> {
        let vault = &self.storage.vault;
        match serde_json::from_value(command).map_err(|_| invalid())? {
            Operation::DiscardImport { plan_id } => json(self.discard_import(&plan_id)?),
            Operation::ImportReports {} => json(self.import_reports()?),
            Operation::PreviewRename {
                vault_id,
                note_id,
                new_name,
            } => {
                id(&vault_id)?;
                id(&note_id)?;
                valid_name(&new_name)?;
                if !new_name.to_ascii_lowercase().ends_with(".md")
                    || new_name.encode_utf16().count() > 255
                {
                    return Err(error("invalidInput", "请输入带 .md 扩展名的有效文件名。"));
                }
                let mut writes = self.maintenance_preview()?;
                let preview = vault.preview_rename(&vault_id, &note_id, &new_name)?;
                writes.maintenance.insert(preview.id.clone(), vault_id);
                json(preview)
            }
            Operation::PreviewRenameRecovery { batch_id } => {
                id(&batch_id)?;
                let mut writes = self.maintenance_preview()?;
                let preview = vault.preview_rename_recovery(&batch_id)?;
                writes
                    .maintenance
                    .insert(preview.id.clone(), preview.vault_id.clone());
                json(preview)
            }
            Operation::ConfirmRename {
                preview_id,
                version,
                operation_id,
            } => {
                confirmation("rename-", &preview_id, &version, &operation_id)?;
                let mut writes = self.writes()?;
                let result = vault.confirm_rename(&preview_id, &version, &operation_id);
                if result.is_ok()
                    || result
                        .as_ref()
                        .is_err_and(|e| e.batch_id.is_some() && e.code != "operationConflict")
                {
                    self.refresh_after_maintenance(&mut writes, &preview_id);
                }
                json(result?)
            }
            Operation::PreviewImageCleanup { vault_id } => {
                id(&vault_id)?;
                let mut writes = self.maintenance_preview()?;
                let preview = vault.preview_image_cleanup(&vault_id)?;
                writes.maintenance.insert(preview.id.clone(), vault_id);
                json(preview)
            }
            Operation::ConfirmImageCleanup {
                preview_id,
                version,
                operation_id,
                selected,
            } => {
                confirmation("cleanup-", &preview_id, &version, &operation_id)?;
                if selected.is_empty() {
                    return Err(error("invalidInput", "请勾选需要移入回收站的图片。"));
                }
                for path in &selected {
                    image_path(path)?;
                }
                let mut writes = self.writes()?;
                let request = ConfirmRequest {
                    preview_id: preview_id.clone(),
                    version,
                    operation_id,
                    selected,
                };
                let result = vault.confirm_image_cleanup(request, bin)?;
                self.refresh_after_maintenance(&mut writes, &preview_id);
                json(result)
            }
            Operation::CleanupHistory { vault_id } => {
                id(&vault_id)?;
                json(vault.cleanup_history(&vault_id)?)
            }
            Operation::RestoreInterruptedImage { cleanup_id, path } => {
                id(&cleanup_id)?;
                image_path(&path)?;
                let _writes = self.writes()?;
                json(vault.restore_interrupted_image(&cleanup_id, &path)?)
            }
        }
    }
}
