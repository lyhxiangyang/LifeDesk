import type { ReactNode } from 'react';
import type {
  AssistantApi,
  HistoryMessage,
  ModelChoice,
  MemoryRef,
  NoteRef,
  Scope,
  ServiceIdentity,
} from '../assistant';
import type { ModelOverride } from '../assistant/choice';
import type { Catalog, DesktopApi, NoteInfo, NoteSnapshot, VaultInfo } from '../bridge';
import type { SelectedMemory } from '../organize';

export interface SharedProps {
  api: DesktopApi;
  assistant: AssistantApi;
  active: boolean;
  vaults: VaultInfo[];
  catalogs: Record<string, Catalog>;
  refresh(vaultId?: string): Promise<void>;
  updated(note: NoteInfo): void;
  openNote(note: NoteInfo): void;
  openSettings(section?: string): void;
}

export interface ConversationProps extends SharedProps {
  recentNotes: NoteInfo[];
  scheduleSummary?: ReactNode;
  compactScheduleSummary?: ReactNode;
  chatRequest: { nonce: string; vaultId?: string } | null;
  onBrowse(vaultId?: string): void;
  globalSearch(): void;
  openVault(mode: 'new' | 'open'): Promise<void>;
  goSchedule(): void;
}

export interface NoteConversationProps extends SharedProps {
  note: NoteSnapshot;
  close(): void;
}

export type Host = ConversationProps | NoteConversationProps;
export type Source = NoteRef & { path: string; section: string | null };
export type Cursor = { start: number; end: number; direction: 'backward' | 'forward' | 'none' };
export interface Turn {
  question: HistoryMessage;
  answer: HistoryMessage;
  appendTo?: string;
  serviceId: string;
  recipientId: string;
  serviceName: string;
  state: 'running' | 'complete' | 'interrupted';
  error?: string;
  rejectedModel?: ModelChoice;
  used: Source[];
  local: Source[];
  memories: MemoryRef[];
  parents: string[];
  partial: boolean;
  omitted: boolean;
}
export interface Thread {
  schema: 1;
  scope: Omit<Scope, 'selectedServiceId'>;
  selection?: ServiceIdentity;
  modelOverride?: ModelOverride;
  noteVersion: string | null;
  draft: string;
  cursor: Cursor;
  scroll: number | null;
  turns: Turn[];
  references: SelectedMemory[];
  updatedAt: number;
}

export function titleOf(thread: Thread) {
  return (
    Array.from((thread.turns[0]?.question.text ?? thread.draft).trim().replace(/\s+/g, ' '))
      .slice(0, 36)
      .join('') || '新对话'
  );
}
export function fileName(path: string) {
  return (
    path
      .split('/')
      .at(-1)
      ?.replace(/\.(?:md|markdown)$/i, '') ?? path
  );
}
export function cursorAt(start: number): Cursor {
  return { start, end: start, direction: 'none' };
}
export function newId() {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}
export function createThread(host: Host, vaultId?: string): Thread {
  const note = 'note' in host ? host.note.info : null;
  const origin = note?.vaultId ?? vaultId ?? null;
  return {
    schema: 1,
    scope: {
      conversationId: newId(),
      vaultId: origin,
      docId: note?.id ?? null,
      vaultIds: origin ? [origin] : host.vaults.map((vault) => vault.id),
    },
    noteVersion: note?.version ?? null,
    draft: '',
    cursor: cursorAt(0),
    scroll: null,
    turns: [],
    references: [],
    updatedAt: Date.now(),
  };
}

export function inScope(thread: Thread, host: Host) {
  const scope = thread.scope;
  if ('note' in host) {
    const { id, vaultId } = host.note.info;
    return (
      scope.vaultId === vaultId &&
      scope.docId === id &&
      scope.vaultIds.length === 1 &&
      scope.vaultIds[0] === vaultId &&
      thread.references.length === 0 &&
      thread.noteVersion !== null
    );
  }
  return scope.docId === null && thread.noteVersion === null;
}

export function hasContent(t: Thread) {
  return !!(t.turns.length || t.draft || t.references.length);
}
