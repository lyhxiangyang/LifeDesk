export type Mode = 'rich' | 'source';
export type Range = { anchor: number; head: number };
export type Snapshot = { value: string; selection: Range };

export function caret(at: number): Range {
  return { anchor: at, head: at };
}

export function lineEnding(text: string) {
  return text.match(/\r\n?|\n/)?.[0] ?? '\n';
}

// A completed write may arrive after the caret moved or more text was typed.
// Rebase only when the unchanged prefix or suffix contains the entire range.
// Never replace new text with a stale selection.
export function pasteRange(start: Snapshot, current: string): Range | null {
  const { value, selection } = start;
  if (value === current) return selection;
  const { anchor, head } = selection;
  const from = Math.min(anchor, head);
  const to = Math.max(anchor, head);
  const samePrefix = current.startsWith(value.slice(0, to));
  const sameSuffix = current.endsWith(value.slice(from));
  const delta = current.length - value.length;
  if (samePrefix && sameSuffix && delta !== 0 && from !== to) return null;
  if (samePrefix) return selection;
  if (sameSuffix) return { anchor: anchor + delta, head: head + delta };
  return null;
}

// CodeMirror counts one position per line break. History and the public value
// always use UTF-16 offsets in the original string, including both halves of CRLF.
export class Lines {
  private breaks: number[] = [];

  constructor(readonly value: string) {
    for (const match of value.matchAll(/\r\n/g)) this.breaks.push(match.index!);
  }

  private countBefore(at: number, normalized: boolean) {
    let lo = 0;
    let hi = this.breaks.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.breaks[mid]! - (normalized ? mid : 0) < at) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  raw(at: number) {
    return at + this.countBefore(at, true);
  }

  normalized(at: number) {
    return at - this.countBefore(at, false);
  }

  apply(changes: { from: number; to: number; insert: string }[]) {
    const eol = lineEnding(this.value);
    let cursor = 0;
    let result = '';
    for (const { from, to, insert } of changes) {
      result += this.value.slice(cursor, this.raw(from)) + insert.replace(/\r\n?|\n/g, eol);
      cursor = this.raw(to);
    }
    return new Lines(result + this.value.slice(cursor));
  }
}

// One history for both views. Selection changes and view switches do not
// create entries. Keep the pre-composition snapshot until the final input.
export class Session {
  current: Snapshot;
  private beforeIME: Snapshot | undefined;
  private past: Snapshot[] = [];
  private future: Snapshot[] = [];

  constructor(value: string) {
    this.current = { value, selection: caret(0) };
  }

  get composing() {
    return !!this.beforeIME;
  }
  get canUndo() {
    return this.past.length > 0;
  }
  get canRedo() {
    return this.future.length > 0;
  }

  beginComposition() {
    this.beforeIME ??= this.current;
  }

  endComposition() {
    const start = this.beforeIME;
    this.beforeIME = undefined;
    return start ? this.record(start) : false;
  }

  update(next: Snapshot) {
    const previous = this.current;
    this.current = next;
    return !this.composing && this.record(previous);
  }

  private record(previous: Snapshot) {
    if (previous.value === this.current.value) return false;
    this.past.push(previous);
    if (this.past.length > 100) this.past.shift();
    this.future = [];
    return true;
  }

  travel(redo: boolean) {
    if (this.composing) return false;
    const next = (redo ? this.future : this.past).pop();
    if (!next) return false;
    const destination = redo ? this.past : this.future;
    destination.push(this.current);
    this.current = next;
    return true;
  }
}
