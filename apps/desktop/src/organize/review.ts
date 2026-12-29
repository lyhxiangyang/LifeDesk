import type { DesktopApi, NoteSnapshot, PreviewItem } from '../bridge';
import { check, codeOf, Problem, uid } from './common';
import {
  type Decision,
  type Edit,
  type Section,
  describe,
  patch,
  ready,
  regroup,
  scanSections,
} from './markdown';
import { isAccepted, ledger, outcome, sameTarget, type Receipt } from './memory';
import type { Conclusion, Memory, Target } from './types';

export interface Member {
  item: Conclusion;
  index: number;
}
export interface FileReview {
  id: string;
  target: Target;
  members: Member[];
  note?: NoteSnapshot;
  sections: Section[];
  issue?: string;
  recovery?: PreviewItem;
  recoveryCopy?: string;
  detail?: string;
}
export interface Review {
  memory: Memory;
  rows: Receipt[];
  files: FileReview[];
}

export function authorizeTarget(memory: Memory, target: Target, note?: NoteSnapshot) {
  if (memory.docId !== null || note) {
    check(
      note &&
        memory.docId === note.info.id &&
        memory.vaultId === note.info.vaultId &&
        target.noteId === note.info.id &&
        target.vaultId === note.info.vaultId &&
        target.path === note.info.path,
      'permissionDenied',
    );
  }
}

export async function loadReview(
  api: DesktopApi,
  memory: Memory,
  note?: NoteSnapshot,
  rechecked = false,
): Promise<Review> {
  check(memory.enabled, 'permissionDenied');
  const rows = await ledger(api, memory);
  const files: FileReview[] = [];
  for (const item of memory.items) {
    if (!isAccepted(item)) continue;
    for (const [index, target] of item.targets.entries()) {
      authorizeTarget(memory, target, note);
      if (outcome(rows, item, target)?.status === 'completed') continue;
      let file = files.find((f) => sameTarget(f.target, target));
      if (!file) {
        file = { id: uid(), target, members: [], sections: [] };
        files.push(file);
      }
      check(file.target.noteId === target.noteId && file.target.path === target.path, 'conflict');
      file.members.push({ item, index });
    }
  }
  const recovery = new Map<string, Promise<PreviewItem[]>>();
  for (const file of files) {
    const { vaultId, noteId, path } = file.target;
    try {
      if (noteId !== null) {
        const disk = await api.readNote(vaultId, noteId);
        check(disk.info.vaultId === vaultId && disk.info.id === noteId, 'notFound');
        file.note = disk;
        check(disk.info.path === path, 'notFound');
        if (note)
          check(
            note.info.version === disk.info.version && note.content === disk.content,
            'staleNote',
          );
      }
      file.sections = scanSections(file.note?.content ?? '');
      for (const { item } of file.members) {
        const row = outcome(rows, item, file.target);
        if (!row || row.status === 'completed') continue;
        if (row.batchId && row.result) {
          const batchId = row.batchId;
          if (!recovery.has(batchId)) recovery.set(batchId, api.recoveryItems(batchId));
          file.recovery = (await recovery.get(batchId))?.find(
            (r) =>
              r.change.id === row.entry.id &&
              r.change.sourceVersion === row.entry.sourceVersion &&
              r.change.vaultId === vaultId &&
              r.change.path === path &&
              r.change.noteId === noteId,
          );
        }
        if (!rechecked) {
          file.detail = row.result?.error?.code;
          file.issue = row.status === 'review' ? 'review' : (file.detail ?? 'pending');
        }
        if (row.status === 'review' && row.batchId && file.recovery) {
          file.recoveryCopy = (await api.recoveryCopy(row.batchId, row.entry.id)) ?? undefined;
        }
      }
      if (rechecked && noteId !== null) await preflight(api, file);
    } catch (error) {
      file.issue = codeOf(error);
    }
  }
  return { memory, rows, files };
}

export interface Plan extends FileReview {
  edits: Edit[];
  content?: string;
  structure?: ReturnType<typeof regroup>;
}
export function plan(
  file: FileReview,
  choices: Record<string, Decision>,
  full = false,
  order?: number[],
): Plan {
  const before = file.note?.content ?? null;
  const edits = file.members.map(({ item, index }) =>
    describe(
      item,
      item.targets[index],
      before,
      file.note?.info.version ?? '',
      file.sections,
      choices[item.id],
    ),
  );
  const base = { ...file, edits };
  if (file.issue || !edits.every(ready) || edits.every((e) => e.decision.mode === 'keep'))
    return base;
  try {
    const content = patch(before, edits);
    const structure = full ? regroup(content, order) : undefined;
    return { ...base, structure, content: structure?.content ?? content };
  } catch (error) {
    return { ...base, issue: codeOf(error) };
  }
}

export class FileProblem extends Problem {
  constructor(
    code: string,
    readonly fileId: string,
  ) {
    super(code);
  }
}
export async function preflight(api: DesktopApi, file: FileReview) {
  try {
    await checkFile(api, file);
  } catch (error) {
    throw new FileProblem(codeOf(error), file.id);
  }
}
async function checkFile(api: DesktopApi, file: FileReview) {
  const { vaultId, noteId } = file.target;
  if (noteId === null) return;
  const disk = await api.readNote(vaultId, noteId);
  check(
    file.note &&
      disk.info.path === file.target.path &&
      disk.info.id === noteId &&
      disk.info.vaultId === vaultId &&
      disk.info.version === file.note.info.version &&
      disk.content === file.note.content,
    'conflict',
  );
  check(!disk.info.readOnly, 'readOnly');
  check(!(await api.listDrafts(vaultId)).some((d) => d.noteId === noteId), 'draftConflict');
}
