pub(crate) mod imports;
mod maintenance;

use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, MutexGuard},
};

use lifedesk_search::markdown_path;
use lifedesk_vault::{
    Catalog, Change, ConfirmRequest, Draft, NoteInfo, SaveRequest, StateArea, VaultError,
    VaultInfo, VaultResult,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::ipc::InvokeResponseBody;

use crate::{error, index::Index, storage::Storage};

pub struct Desktop {
    pub storage: Storage,
    pub index: Arc<Index>,
    // Serialize publication and cache invalidation in the same order. Never
    // hold this lock while displaying a native dialog or waiting on search.
    writes: Mutex<Publications>,
    // Keep root registration stable through a copy, without blocking regular
    // note saves or holding the vault's database lock during file transfers.
    registrations: Mutex<()>,
    import: Mutex<Option<imports::Pending>>,
}

#[derive(Default)]
struct Publications {
    paths: HashMap<String, HashMap<String, String>>,
    previews: HashMap<String, usize>,
    maintenance: HashMap<String, String>,
}

#[derive(Deserialize)]
#[serde(
    tag = "action",
    rename_all = "camelCase",
    rename_all_fields = "camelCase",
    deny_unknown_fields
)]
enum Command {
    ListVaults {},
    Scan {
        vault_id: String,
    },
    CreateDirectory {
        vault_id: String,
        path: String,
    },
    CreateNote {
        vault_id: String,
        path: String,
        content: String,
    },
    ReadNote {
        vault_id: String,
        note_id: String,
    },
    SaveNote {
        request: SaveRequest,
    },
    ListDrafts {
        vault_id: String,
    },
    PutDraft {
        draft: Draft,
    },
    DiscardDraft {
        vault_id: String,
        note_id: String,
        tab_id: String,
    },
    ResumeDraft {
        vault_id: String,
        note_id: String,
        tab_id: String,
        disk_version: String,
    },
    ResolveImage {
        vault_id: String,
        note_id: String,
        relative_path: String,
    },
    ResolveLink {
        vault_id: String,
        note_id: String,
        href: String,
    },
    Backlinks {
        vault_id: String,
        note_id: String,
    },
    IndexStatus {},
    RebuildIndex {},
    Preview {
        changes: Vec<Change>,
    },
    DiscardPreview {
        preview_id: String,
    },
    Confirm {
        request: ConfirmRequest,
    },
    Batches {},
    RecoveryItems {
        batch_id: String,
    },
    RecoveryCopy {
        batch_id: String,
        item_id: String,
    },
    Get {
        area: String,
        key: String,
    },
    Put {
        area: String,
        key: String,
        value: Value,
    },
    Remove {
        area: String,
        key: String,
    },
    List {
        area: String,
    },
}

fn area(name: &str) -> VaultResult<StateArea> {
    match name {
        "workspace" => Ok(StateArea::Workspace),
        "conversations" => Ok(StateArea::Conversations),
        "memories" => Ok(StateArea::Memories),
        "schedule" => Ok(StateArea::Schedule),
        "projects" => Ok(StateArea::Projects),
        _ => Err(error("permissionDenied", "无权访问此数据区域")),
    }
}

pub fn invalid() -> VaultError {
    error("invalidInput", "请核对请求内容和参数")
}

fn json<T: Serialize>(value: T) -> VaultResult<InvokeResponseBody> {
    Ok(InvokeResponseBody::Json(serde_json::to_string(&value)?))
}

impl Desktop {
    pub fn open(directory: PathBuf) -> VaultResult<Self> {
        let storage = Storage::open(directory).map_err(|e| {
            let message = match e.code.as_str() {
                "busy" => "本机资料正由另一实例使用，已停止写入。请关闭其他窗口后重启。",
                "noSpace" => "本机空间不足，已停止写入。请腾出空间后重启。",
                "readOnly" | "unsafePath" => "无法安全访问应用数据目录，已停止写入。请检查目录和读写权限后重启。",
                _ => "本机状态文件缺失、损坏或版本不兼容，已停止写入。请保留现有文件，在独立目录核对备份后恢复。",
            };
            error(&e.code, message)
        })?;
        let index = Index::open(
            Arc::clone(&storage.vault),
            storage.directory.join("search.sqlite3"),
        );
        Ok(Self {
            storage,
            index,
            writes: Mutex::default(),
            registrations: Mutex::default(),
            import: Mutex::default(),
        })
    }

    fn writes(&self) -> VaultResult<MutexGuard<'_, Publications>> {
        self.writes
            .lock()
            .map_err(|_| error("state", "无法确认保存状态，请重启后核对。"))
    }

    pub fn register(&self, picked: &Path, child: Option<&str>) -> VaultResult<VaultInfo> {
        let _roots = self.registration_guard()?;
        let _writes = self.writes()?;
        self.storage.register(picked, child)
    }

    pub fn backup(&self, picked: &Path) -> VaultResult<()> {
        let _writes = self.writes()?;
        self.storage.backup(picked)
    }

    fn scan(&self, vault_id: &str, writes: &mut Publications) -> VaultResult<Catalog> {
        let catalog = self.storage.vault.scan(vault_id)?;
        writes.paths.insert(
            vault_id.to_owned(),
            catalog
                .notes
                .iter()
                .map(|n| (n.path.clone(), n.id.clone()))
                .collect(),
        );
        self.index.scan(vault_id, &catalog.notes);
        Ok(catalog)
    }

    fn resolve_link(&self, vault: &str, note: &str, href: &str) -> VaultResult<Option<NoteInfo>> {
        let source = self.storage.vault.read_note(vault, note)?.info;
        let Ok(path) = markdown_path(&source.path, href) else {
            return Ok(None);
        };
        let mut writes = self.writes()?;
        if !writes.paths.contains_key(vault) {
            self.scan(vault, &mut writes)?;
        }
        let Some(id) = writes.paths.get(vault).and_then(|p| p.get(&path)) else {
            return Ok(None);
        };
        let target = self.storage.vault.read_note(vault, id)?.info;
        Ok((target.path == path).then_some(target))
    }

    pub fn execute(&self, command: Value) -> VaultResult<InvokeResponseBody> {
        let vault = &self.storage.vault;
        match serde_json::from_value(command).map_err(|_| invalid())? {
            Command::ListVaults {} => json(vault.list_vaults()?),
            Command::Scan { vault_id } => {
                let mut writes = self.writes()?;
                json(self.scan(&vault_id, &mut writes)?)
            }
            Command::CreateDirectory { vault_id, path } => {
                json(vault.create_directory(&vault_id, &path)?)
            }
            Command::CreateNote {
                vault_id,
                path,
                content,
            } => {
                let mut writes = self.writes()?;
                let note = vault.create_note(&vault_id, &path, &content)?;
                if let Some(paths) = writes.paths.get_mut(&vault_id) {
                    paths.insert(path, note.info.id.clone());
                }
                self.index
                    .changed(&vault_id, std::slice::from_ref(&note.info.id));
                json(note)
            }
            Command::ReadNote { vault_id, note_id } => {
                let note = vault.read_note(&vault_id, &note_id)?;
                self.index.observed(&note.info);
                json(note)
            }
            Command::SaveNote { request } => {
                let _writes = self.writes()?;
                let vault_id = request.vault_id.clone();
                let note_id = request.note_id.clone();
                let note = vault.save_note(request).inspect_err(|issue| {
                    if issue.code == "conflict" {
                        self.index.conflicted(&vault_id, &note_id);
                    }
                })?;
                self.index
                    .changed(&note.info.vault_id, std::slice::from_ref(&note.info.id));
                json(note)
            }
            Command::ListDrafts { vault_id } => json(vault.list_drafts(&vault_id)?),
            Command::PutDraft { draft } => json(vault.put_draft(draft)?),
            Command::DiscardDraft {
                vault_id,
                note_id,
                tab_id,
            } => json(vault.discard_draft(&vault_id, &note_id, &tab_id)?),
            Command::ResumeDraft {
                vault_id,
                note_id,
                tab_id,
                disk_version,
            } => json(vault.resume_draft(&vault_id, &note_id, &tab_id, &disk_version)?),
            Command::ResolveImage {
                vault_id,
                note_id,
                relative_path,
            } => match vault.read_note_image(&vault_id, &note_id, &relative_path) {
                Ok(bytes) => Ok(InvokeResponseBody::Raw(bytes)),
                Err(e) if matches!(e.code.as_str(), "notFound" | "unsafePath" | "invalidInput") => {
                    json(None::<()>)
                }
                Err(e) => Err(e),
            },
            Command::ResolveLink {
                vault_id,
                note_id,
                href,
            } => json(self.resolve_link(&vault_id, &note_id, &href)?),
            Command::Backlinks { vault_id, note_id } => {
                json(self.index.backlinks(vault_id, &note_id)?)
            }
            Command::IndexStatus {} => json(self.index.status()),
            Command::RebuildIndex {} => {
                self.index.rebuild()?;
                self.writes()?.paths.clear();
                json(())
            }
            Command::Preview { changes } => {
                const LIMIT: usize = 64 * 1024 * 1024;
                let mut writes = self.writes()?;
                let used: usize = writes.previews.values().sum();
                let proposed: usize = changes.iter().map(|change| change.content.len()).sum();
                let too_large = || error("tooLarge", "预览内容过多，请关闭未用预览或拆分变更。");
                if writes.previews.len() >= 32 || changes.len() > 128 || used + proposed > LIMIT {
                    return Err(too_large());
                }
                // Bound large batches before freezing them. Probe via preview
                // so a replaced file cannot acquire a new binding via read_note.
                let updates: Vec<_> = changes.iter().filter(|c| c.note_id.is_some()).collect();
                if updates.len() > 2 {
                    let mut size = proposed;
                    for change in updates {
                        let probe = vault.preview(vec![change.clone()])?;
                        vault.discard_preview(&probe.id)?;
                        size += probe.items[0].before.as_ref().map_or(0, String::len);
                        if used + size > LIMIT {
                            return Err(too_large());
                        }
                    }
                }
                let preview = vault.preview(changes)?;
                let size = proposed
                    + preview
                        .items
                        .iter()
                        .filter_map(|i| i.before.as_ref())
                        .map(String::len)
                        .sum::<usize>();
                if used + size > LIMIT {
                    vault.discard_preview(&preview.id)?;
                    return Err(too_large());
                }
                writes.previews.insert(preview.id.clone(), size);
                json(preview)
            }
            Command::DiscardPreview { preview_id } => {
                let mut writes = self.writes()?;
                vault.discard_preview(&preview_id)?;
                writes.previews.remove(&preview_id);
                writes.maintenance.remove(&preview_id);
                json(())
            }
            Command::Confirm { request } => {
                if request.preview_id.starts_with("rename-")
                    || request.preview_id.starts_with("cleanup-")
                {
                    return Err(error(
                        "invalidInput",
                        "请返回改名或图片清理页面重新核对并确认。",
                    ));
                }
                let mut writes = self.writes()?;
                let batch = vault.confirm(request)?;
                if writes.previews.remove(&batch.preview_id).is_none() {
                    // A replay returns the original receipt. Its paths may
                    // have been retired and reassigned since publication.
                    return json(batch);
                }
                let mut changed: HashMap<&str, Vec<String>> = HashMap::new();
                for item in &batch.items {
                    if item.status != "completed" {
                        // A failed update can reveal an external edit. Never publish
                        // its proposed path or treat a failed creation as a binding.
                        if item.before_version.is_some()
                            && item.error.as_ref().is_some_and(|e| e.code == "conflict")
                        {
                            self.index.conflicted(&item.vault_id, &item.note_id);
                        }
                        continue;
                    }
                    if let Some(paths) = writes.paths.get_mut(&item.vault_id) {
                        paths.insert(item.path.clone(), item.note_id.clone());
                    }
                    changed
                        .entry(&item.vault_id)
                        .or_default()
                        .push(item.note_id.clone());
                }
                for (id, ids) in changed {
                    self.index.changed(id, &ids);
                }
                json(batch)
            }
            Command::Batches {} => json(vault.batches()?),
            Command::RecoveryItems { batch_id } => json(vault.recovery_items(&batch_id)?),
            Command::RecoveryCopy { batch_id, item_id } => {
                json(vault.recovery_copy(&batch_id, &item_id)?)
            }
            Command::Get { area: name, key } => json(vault.get_json(area(&name)?, &key)?),
            Command::List { area: name } => json(vault.list_json(area(&name)?)?),
            Command::Remove { area: name, key } => json(vault.delete_json(area(&name)?, &key)?),
            Command::Put {
                area: name,
                key,
                value,
            } => {
                let area = area(&name)?;
                if serde_json::to_vec(&value)?.len() > 16 * 1024 * 1024 {
                    return Err(error("tooLarge", "单条记录过大，请拆分后保存。"));
                }
                json(vault.put_json(area, &key, &value)?)
            }
        }
    }
}
