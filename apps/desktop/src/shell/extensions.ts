import type { ComponentType } from 'react';
import type { Catalog, DesktopApi, NoteInfo, VaultInfo } from '../bridge';

export interface ToolProps {
  api: DesktopApi;
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  refresh: (vaultId?: string) => Promise<void>;
  updated: (note: NoteInfo) => void;
  hasUnsaved: (vaultId?: string, noteId?: string) => boolean;
  openNote: (note: NoteInfo) => void;
  onBrowse: (vaultId?: string) => void;
  close: () => void;
  run: <T>(task: () => Promise<T>) => Promise<T>;
  withSavedDrafts: <T>(task: () => Promise<T>) => Promise<T>;
}

export interface ShellTools {
  import?: ComponentType<ToolProps>;
  cleanup?: ComponentType<ToolProps>;
  rename?: ComponentType<ToolProps & { note: NoteInfo }>;
}
