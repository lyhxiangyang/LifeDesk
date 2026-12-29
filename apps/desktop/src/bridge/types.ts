export type Area = 'workspace' | 'conversations' | 'memories' | 'schedule' | 'projects';
export interface StateEntry<T> {
  key: string;
  value: T;
}
export interface DesktopError {
  code: string;
  message: string;
  batchId?: string | null;
}
export type VaultError = DesktopError;
export interface VaultInfo {
  id: string;
  name: string;
  root: string;
}
export interface Catalog {
  directories: string[];
  notes: NoteInfo[];
  skipped: string[];
}
export interface NoteInfo {
  vaultId: string;
  id: string;
  path: string;
  version: string;
  readOnly: boolean;
}
export interface NoteSnapshot {
  info: NoteInfo;
  content: string;
}
export interface Draft {
  vaultId: string;
  noteId: string;
  tabId: string;
  baseVersion: string;
  content: string;
  paused: boolean;
}
export interface SaveRequest {
  vaultId: string;
  noteId: string;
  tabId: string;
  baseVersion: string;
  content: string;
  operationId: string;
}
export interface Change {
  id: string;
  vaultId: string;
  noteId: string | null;
  path: string;
  baseVersion: string | null;
  content: string;
  dependsOn: string[];
  sourceVersion: string | null;
}
export interface PreviewItem {
  change: Change;
  before: string | null;
}
export interface Preview {
  id: string;
  version: string;
  items: PreviewItem[];
}
export interface ConfirmRequest {
  previewId: string;
  version: string;
  selected: string[];
  operationId: string;
}
export interface BatchResult {
  id: string;
  previewId: string;
  version: string;
  operationId: string;
  status: 'completed' | 'blocked' | 'partial' | 'review' | 'running';
  items: ItemResult[];
}
export interface ItemResult {
  id: string;
  vaultId: string;
  noteId: string;
  path: string;
  beforeVersion: string | null;
  targetVersion: string;
  status: 'completed' | 'pending' | 'review';
  error: DesktopError | null;
  sourceVersion: string | null;
}
export interface SearchOptions {
  preferredVaultId?: string;
  docId?: string;
  limit?: number;
  perDocument?: number;
  charBudget?: number;
  signal?: AbortSignal;
}
export interface IndexStatus {
  pending: boolean;
  error: string | null;
  count: number;
}
export interface TextRange {
  start: number;
  end: number;
  startUtf16: number;
  endUtf16: number;
}
export type MatchField = 'title' | 'path' | 'body';
export interface SearchHit {
  vaultId: string;
  docId: string;
  path: string;
  revision: string;
  title: string;
  section: string | null;
  blockId: string | null;
  field: MatchField;
  range: TextRange;
  snippet: string;
  snippetRange: TextRange;
}
export interface DesktopApi {
  listVaults(): Promise<VaultInfo[]>;
  pickVault(): Promise<VaultInfo | null>;
  createVault(name: string): Promise<VaultInfo | null>;
  scan(vaultId: string): Promise<Catalog>;
  createDirectory(vaultId: string, path: string): Promise<void>;
  createNote(vaultId: string, path: string, content: string): Promise<NoteSnapshot>;
  readNote(vaultId: string, noteId: string): Promise<NoteSnapshot>;
  saveNote(request: SaveRequest): Promise<NoteSnapshot>;
  listDrafts(vaultId: string): Promise<Draft[]>;
  putDraft(draft: Draft): Promise<void>;
  discardDraft(vaultId: string, noteId: string, tabId: string): Promise<void>;
  resumeDraft(vaultId: string, noteId: string, tabId: string, diskVersion: string): Promise<void>;
  pasteImage(vaultId: string, noteId: string, file: File): Promise<string>;
  resolveImage(vaultId: string, noteId: string, relativePath: string): Promise<Blob | null>;
  search(query: string, vaultIds: string[], options?: SearchOptions): Promise<SearchHit[]>;
  backlinks(vaultId: string, noteId: string): Promise<NoteInfo[]>;
  resolveLink(vaultId: string, noteId: string, href: string): Promise<NoteInfo | null>;
  indexStatus(): Promise<IndexStatus>;
  rebuildIndex(): Promise<void>;
  backupState(): Promise<boolean>;
  preview(changes: Change[]): Promise<Preview>;
  confirm(request: ConfirmRequest): Promise<BatchResult>;
  discardPreview(previewId: string): Promise<void>;
  batches(): Promise<BatchResult[]>;
  recoveryItems(batchId: string): Promise<PreviewItem[]>;
  recoveryCopy(batchId: string, itemId: string): Promise<string | null>;
  get<T>(area: Area, key: string): Promise<T | null>;
  put<T>(area: Area, key: string, value: T): Promise<void>;
  remove(area: Area, key: string): Promise<void>;
  list<T>(area: Area): Promise<StateEntry<T>[]>;
}
