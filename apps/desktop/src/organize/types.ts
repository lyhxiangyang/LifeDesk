import type { Catalog, DesktopApi, NoteInfo, NoteSnapshot, VaultInfo } from '../bridge';
import type { AssistantApi, HistoryMessage, MemoryRef, Scope, ServiceIdentity } from '../assistant';
import type { ModelOverride } from '../assistant/choice';

export type SelectedMemory = MemoryRef & { text: string };
export type OrganizeAction = {
  id: string;
  mode: 'library' | 'organize' | 'record';
  input?: string;
  receiver?: ServiceIdentity;
  modelOverride?: ModelOverride;
  confirmService?: boolean;
};
export type OrganizeNotice = {
  conversationId: string;
  message: string;
  updated?: NoteInfo[];
  recordedInput?: string;
};
export interface OrganizePanelProps {
  api: DesktopApi;
  assistant: AssistantApi;
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  action: OrganizeAction;
  scope: Scope;
  title: string;
  history: HistoryMessage[];
  references: SelectedMemory[];
  note?: NoteSnapshot;
  onClose: () => void;
  onReference: (memory: SelectedMemory) => void;
  onNotice: (notice: OrganizeNotice) => void;
  openSettings: (section?: string) => void;
  openNote: (note: NoteInfo) => void;
  refresh: (vaultId?: string) => Promise<void>;
  updated: (note: NoteInfo) => void;
}
export interface MemoryReferencesProps {
  api: DesktopApi;
  assistant?: AssistantApi;
  recipientId?: string | null;
  vaultIds?: string[];
  references: SelectedMemory[];
  onChange: (next: SelectedMemory[]) => void;
}

export interface Target {
  vaultId: string;
  noteId: string | null;
  path: string;
  section?: string;
  revision?: string;
  // A block offset is valid for this exact revision only. Null requires a choice.
  anchor?: number | null;
}

export interface Conclusion {
  id: string;
  version: string;
  text: string;
  kind: 'fact' | 'opinion' | 'suggestion' | 'adopted';
  quote: string;
  requestId: string;
  recipientId: string;
  sourceVaults: string[];
  enabled: boolean;
  targets: Target[];
  candidates?: Target[];
  manualTargets?: boolean;
  previous?: { version: string; text: string };
}

export interface Attempt {
  operationId: string;
  previewId: string;
  version: string;
  entries: {
    id: string;
    vaultId: string;
    noteId: string | null;
    path: string;
    baseVersion: string | null;
    sourceVersion: string;
    owners: { itemId: string; version: string }[];
  }[];
}
export interface Memory {
  schema: 1;
  direct?: boolean;
  revision: string;
  conversationId: string;
  title: string;
  vaultId: string | null;
  docId: string | null;
  vaultIds: string[];
  enabled: boolean;
  updatedAt: number;
  items: Conclusion[];
  attempts: Attempt[];
}
