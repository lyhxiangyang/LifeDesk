import { vi } from 'vitest';
import type { DesktopApi, Draft, NoteSnapshot } from '../../bridge';
import { NoteSession } from '../document';

export function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
export function snapshot(
  content = '原文',
  version = 'v1',
  vaultId = 'a',
  id = 'note',
): NoteSnapshot {
  return { info: { vaultId, id, version, readOnly: false, path: '想法/记录.md' }, content };
}
export const draft: Draft = {
  vaultId: 'a',
  noteId: 'note',
  content: '草稿',
  baseVersion: 'v1',
  tabId: 'previous',
  paused: false,
};

export function setup() {
  const updated = vi.fn();
  const api = {
    saveNote: vi.fn<DesktopApi['saveNote']>(async (r) =>
      snapshot(r.content, r.baseVersion + '+', r.vaultId, r.noteId),
    ),
    putDraft: vi.fn<DesktopApi['putDraft']>().mockResolvedValue(undefined),
    listDrafts: vi.fn<DesktopApi['listDrafts']>().mockResolvedValue([]),
    discardDraft: vi.fn<DesktopApi['discardDraft']>().mockResolvedValue(undefined),
    resumeDraft: vi.fn<DesktopApi['resumeDraft']>().mockResolvedValue(undefined),
    readNote: vi.fn<DesktopApi['readNote']>(async (v, n) => snapshot('原文', 'v1', v, n)),
    pasteImage: vi.fn<DesktopApi['pasteImage']>().mockResolvedValue('../attachments/pic.png'),
  };
  return {
    api,
    updated,
    doc: new NoteSession(api, snapshot().info, snapshot(), undefined, vi.fn(), updated),
  };
}
