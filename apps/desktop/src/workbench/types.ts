import type { ReactNode } from 'react';
import type {
  BatchResult,
  Catalog,
  DesktopApi,
  NoteInfo,
  NoteSnapshot,
  VaultInfo,
} from '../bridge';

export interface WorkbenchProps {
  api: DesktopApi;
  active: boolean;
  visible?: boolean;
  exiting?: boolean;
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  request: { nonce: string; note: NoteInfo } | null;
  browseRequest?: { nonce: string; vaultId?: string; created?: boolean } | null;
  refresh(vaultId?: string): Promise<void>;
  updated(note: NoteInfo): void;
  onViewed(note: NoteInfo): void;
  onDirtyChange?(hasUnsaved: boolean): void;
  renderNoteChat?(note: NoteSnapshot, close: () => void): ReactNode;
  onRename?(note: NoteInfo): void;
  onImport?(): void;
  openVault(mode: 'new' | 'open'): Promise<void>;
  openSettings(section?: string): void;
  globalSearch(): void;
  goHome(vaultId?: string): void;
  goSchedule(): void;
  newChat(): void;
}

export interface WorkbenchHandle {
  syncRename?(batch: BatchResult): Promise<void>;
  hasUnsaved(vaultId?: string, noteId?: string): boolean;
  prepareToClose(): Promise<boolean>;
  cancelClose(): void;
}

export type Location = { vaultId: string; path: string };
