import type { ComponentType } from 'react';
import type { BatchResult, Catalog, DesktopApi, NoteInfo, VaultInfo } from '../bridge';

export interface ToolProps {
  api: DesktopApi;
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  refresh: (vaultId?: string, copy?: VaultInfo) => Promise<void>;
  syncRename?: (batch: BatchResult) => Promise<void>;
  runTool?: (task: () => Promise<void>) => Promise<void>;
  updated: (note: NoteInfo) => void;
  hasUnsaved: (vaultId?: string, noteId?: string) => boolean;
  openNote: (note: NoteInfo) => void;
  onBrowse: (vaultId?: string) => void;
  close: () => void;
  run: <T>(task: () => Promise<T>) => Promise<T>;
  withSavedDrafts: <T>(task: () => Promise<T>) => Promise<T>;
}

export type RenameRequest =
  { note: NoteInfo; recoveryBatchId?: never } | { recoveryBatchId: string; note?: never };

export interface ShellTools {
  import?: ComponentType<ToolProps>;
  cleanup?: ComponentType<ToolProps>;
  rename?: ComponentType<ToolProps & RenameRequest>;
}
