import type { NoteSnapshot } from '../bridge';
import { fileName, type Source, type Turn } from './types';

export interface Fragment {
  source: Source;
  number: number | null;
}
export interface SourceGroup {
  key: string;
  fragments: Fragment[];
}

export function sourceGroups(turn: Pick<Turn, 'used' | 'local'>) {
  const groups = new Map<string, SourceGroup>();
  function add(source: Source, number: number | null) {
    const key = JSON.stringify([source.vaultId, source.docId]);
    const group = groups.get(key) ?? { key, fragments: [] };
    group.fragments.push({ source, number });
    groups.set(key, group);
  }
  turn.used.forEach((source, i) => add(source, i + 1));
  turn.local.forEach((source) => add(source, null));
  return [...groups.values()];
}

export function sectionOf(source: Source) {
  const section = source.section?.trim();
  const title = fileName(source.path).trim();
  return section && section.normalize('NFKC') !== title.normalize('NFKC') ? section : '';
}

// The model can only point into this turn's native receipt, never into local
// matches or other turns. Keep the original text intact for history checks.
export function answerParts(text: string, used: Source[]) {
  const parts: (string | Fragment)[] = [];
  let offset = 0;
  for (const match of text.matchAll(/[\[【]\s*(\d+(?:\s*[,，、-]\s*\d+)*)\s*[\]】]/g)) {
    parts.push(text.slice(offset, match.index));
    for (const value of match[1].split(/[,，、]/)) {
      const [start, end = start, extra] = value.split('-').map(Number);
      if (extra !== undefined || start < 1 || end > used.length || end - start >= 6) continue;
      for (let number = start; number <= end; number++) {
        parts.push({ source: used[number - 1], number });
      }
    }
    offset = match.index + match[0].length;
  }
  parts.push(text.slice(offset));
  return parts;
}

// Offsets are byte positions in the saved UTF-8 revision, not JS string indices.
export function excerpt(snapshot: NoteSnapshot, source: Source) {
  const { info, content } = snapshot;
  const { vaultId, docId, revision, start, end } = source;
  if (
    info.vaultId !== vaultId ||
    info.id !== docId ||
    info.version !== revision ||
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(end) ||
    start < 0 ||
    end <= start
  )
    return null;
  const bytes = new TextEncoder().encode(content);
  if (end > bytes.length) return null;
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  try {
    const text = decoder.decode(bytes.subarray(start, end));
    let line = 1;
    for (let i = 0; i < start; i++) if (bytes[i] === 10) line++;
    return { line, text };
  } catch {
    return null;
  }
}
