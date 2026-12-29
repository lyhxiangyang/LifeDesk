import { check, normalized, shared, terms } from './common';
import type { Conclusion, Target } from './types';

interface Span {
  start: number;
  end: number;
  text: string;
  inTable?: boolean;
}
export interface Section {
  start: number;
  body: number;
  end: number;
  label: string;
  level: number;
  safe: boolean;
  table: boolean;
  blocks: Span[];
  paragraphs: Span[];
  rules: Span[];
}

function section(start: number, body: number, label: string, level: number): Section {
  return {
    start,
    body,
    end: body,
    label,
    level,
    safe: true,
    table: false,
    blocks: [],
    paragraphs: [],
    rules: [],
  };
}

// Work with original string offsets. No parse/serialize round trip, line
// ending normalization, or matching headings inside a fenced example.
export function scanSections(source: string) {
  const bom = source.startsWith('\ufeff') ? 1 : 0;
  let current = section(bom, bom, '正文', 0);
  const sections = [current];
  let fence: string | undefined;
  let group: 'table' | 'list' | undefined;
  let meta = false,
    plain = false;
  for (const m of source.slice(bom).matchAll(/[^\r\n]+(?:\r\n?|\n)?|\r\n?|\n/g)) {
    const start = m.index! + bom;
    const line = m[0].replace(/[\r\n]+$/, '');
    const end = start + m[0].length;
    const previous = group;
    group = undefined;
    if (start === bom && line === '---') {
      meta = true;
      continue;
    }
    if (meta) {
      if (/^(---|\.\.\.)\s*$/.test(line)) {
        meta = false;
        current.body = end;
      }
      continue;
    }
    if (fence) {
      if (
        line.trim().startsWith(fence) &&
        line
          .trim()
          .split('')
          .every((c) => c === fence![0])
      )
        fence = undefined;
      continue;
    }
    const code = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (code) {
      fence = code[1];
      plain = false;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)\s*$/.exec(line);
    if (heading) {
      current.end = start;
      current = section(start, end, heading[2].replace(/\s+#+\s*$/, ''), heading[1].length);
      sections.push(current);
      plain = false;
      continue;
    }
    if (!line.trim()) {
      plain = false;
      continue;
    }
    current.table = line.includes('|');
    const bullet = /^ {0,3}(?:[-+*]|\d+[.)])\s+/.exec(line);
    // Keep an insertion point after the entire table/list. Cell and item
    // offsets below are still needed for isolated, explicit corrections.
    group = bullet ? 'list' : current.table ? 'table' : undefined;
    if (group) {
      const block = current.blocks.at(-1);
      if (previous === group && block) {
        block.end = start + line.length;
        block.text = source.slice(block.start, block.end);
      } else
        current.blocks.push({
          start,
          end: start + line.length,
          text: line,
          inTable: group === 'table',
        });
    }
    if (bullet) {
      const prefix = bullet[0].length;
      current.rules.push({
        start: start + prefix,
        end: start + line.length,
        text: line.slice(prefix),
      });
    } else if (current.table && !line.includes('\\|')) {
      for (const cell of line.matchAll(/[^|]+/g)) {
        const text = cell[0].trim();
        if (!text) continue;
        const offset = start + cell.index! + cell[0].indexOf(text);
        current.rules.push({ start: offset, end: offset + text.length, text, inTable: true });
      }
    }
    if (current.table || /^(\s|>|[-+*#<\[\x60~]|\d+[.)]\s)/.test(line)) {
      plain = false;
      continue;
    }
    const last = current.paragraphs[current.paragraphs.length - 1];
    if (plain && last) {
      last.end = start + line.length;
      last.text = source.slice(last.start, last.end);
    } else {
      const block = { start, end: start + line.length, text: line };
      current.paragraphs.push(block);
      current.blocks.push(block);
    }
    plain = true;
  }
  current.end = source.length;
  current.safe = !meta && !fence;
  return sections.length > 1 && sections[0].body === sections[0].end ? sections.slice(1) : sections;
}

export function locate(text: string, target: Target, version: string, sections: Section[]) {
  if (target.revision !== undefined && target.revision !== version) return;
  if (target.anchor === null) return;
  if (target.anchor !== undefined)
    return sections.find(
      (s) =>
        s.safe &&
        s.label === target.section &&
        s.blocks.some((block) => block.start === target.anchor),
    );
  if (sections.length === 1) {
    const only = sections[0];
    if (!only.safe || (!target.section && only.blocks.length > 1)) return;
    return only;
  }
  if (target.section && target.revision === version) {
    const found = sections.filter((s) => normalized(s.label) === normalized(target.section!));
    if (found.length === 1 && found[0].safe) return found[0];
  }
  const words = terms(text);
  const ranks = sections
    .filter((s) => s.safe && s.level > 0)
    .map((s) => ({
      s,
      score:
        (s.level > 1 ? shared(words, terms(s.label)) * 2 : 0) +
        Math.min(5, shared(words, terms(s.blocks.map((p) => p.text).join(' ')))),
    }))
    .sort((a, b) => b.score - a.score);
  if (!ranks.length || ranks[0].score < 2 || ranks[1]?.score === ranks[0].score) return;
  return ranks[0].s;
}

// Compare like events or predicates within a clause. A shared noun and
// an unrelated "before", "after" or negation elsewhere are not a reversal.
function sameAction(a: string, b: string) {
  return a === b || (Math.min(a.length, b.length) >= 2 && (a.includes(b) || b.includes(a)));
}

function predicate(text: string) {
  const negative =
    /^(.*?)(?:不得|不可|不许|不再|无须|无需|禁止|不能|不必|不用|免于|免(?!费)|不)(.+)$/.exec(text);
  const match = negative ?? /^(.*?)(?:必须|应当|务必|需要|可以|允许|须|应|可)(.+)$/.exec(text);
  return {
    negative: !!negative,
    subject: match?.[1].replace(/(?:可以|允许|应当|必须|可|应)$/, '') ?? '',
    action: match?.[2] ?? text,
  };
}

function opposed(a: string, b: string) {
  const sequence = /先(.+?)[，,]?(?:再|然后)(.+)$/;
  const first = a.match(sequence),
    second = b.match(sequence);
  if (
    first &&
    second &&
    first[1] !== first[2] &&
    sameAction(first[1], second[2]) &&
    sameAction(second[1], first[2])
  )
    return true;
  const clauses = (text: string) =>
    normalized(text)
      .replace(/(?:之前|前|之后|后)[,，]/g, (v) => v.slice(0, -1))
      .split(/[。！？；,，\r\n]/)
      .map((v) => v.trim())
      .filter(Boolean);
  const quantity =
    /\d+(?:\.\d+)?|[零一二三四五六七八九十百千万两]+(?=天|日|周|月|年|小时|次|件|份|元|分钟|秒)/g;
  const event = /^(.+?)(?:之|以)?(前|后)(?:需|应|再|才|方可|必须|可以)*(.+)$/;
  for (const left of clauses(a))
    for (const right of clauses(b)) {
      if (left === right) continue;
      const l = predicate(left),
        r = predicate(right);
      if (
        l.negative !== r.negative &&
        sameAction(l.action, r.action) &&
        (!l.subject || right.includes(l.subject)) &&
        (!r.subject || left.includes(r.subject))
      )
        return true;
      const x = left.match(event),
        y = right.match(event);
      if (x && y && x[2] !== y[2] && sameAction(x[1], y[1]) && sameAction(x[3], y[3])) return true;
      if (left.replace(quantity, '#') === right.replace(quantity, '#')) return true;
    }
  return false;
}

function splitRules(paragraph: Span): Span[] {
  const parts: Span[] = [];
  for (const match of paragraph.text.matchAll(/[^。！？；\r\n]+[。！？；]?/g)) {
    const start = paragraph.start + match.index!;
    parts.push({ text: match[0], start, end: start + match[0].length, inTable: paragraph.inTable });
  }
  return parts;
}
export function conflictIn(item: Conclusion, sections: Section[], selected: Section) {
  const words = terms(item.text);
  let best: Span | undefined,
    score = 0;
  for (const s of sections) {
    for (const p of [...s.paragraphs, ...s.rules].flatMap(splitRules)) {
      if (item.previous && p.text === item.previous.text) return p;
      if (p.text === item.text) continue;
      const overlap = shared(words, terms(p.text));
      if (overlap > score && (overlap >= 2 || s === selected) && opposed(item.text, p.text)) {
        best = p;
        score = overlap;
      }
    }
  }
  return best;
}

export type Decision = {
  position?: number;
  paragraph?: number;
  manualConflict?: number;
  mode?: 'keep' | 'replace' | 'condition';
  condition?: string;
  supplement?: string;
};
export interface Edit {
  item: Conclusion;
  decision: Decision;
  section?: Section;
  conflict?: Span;
  addition: string;
  duplicate: boolean;
}

function newline(source: string) {
  return source.match(/\r\n|\n|\r/)?.[0] ?? '\n';
}
function literal(text: string) {
  // Model strings are plain paragraphs. In particular, they cannot create
  // active Markdown links, HTML, embedded images or structural directives.
  return text
    .trim()
    .replace(/([\\`*_[\]<>|~])/g, '\\$1')
    .replace(/^([ \t]*)(#{1,6}|---+|[+>-]|\d+[.)])(?=\s|$)/gm, '$1\\$2');
}

export function describe(
  item: Conclusion,
  target: Target,
  before: string | null,
  version: string,
  sections: Section[],
  decision: Decision = {},
): Edit {
  const section =
    decision.position === undefined
      ? locate(item.text, target, version, sections)
      : sections.find((s) => s.start === decision.position && s.safe);
  const anchor = decision.position === undefined ? target.anchor : decision.paragraph;
  const paragraph = section?.blocks.find((p) => p.start === anchor);
  const end = paragraph
    ? paragraph.end + ((before ?? '').slice(paragraph.end).match(/^[\r\n]*/)?.[0].length ?? 0)
    : section?.end;
  const eol = newline(before ?? '');
  const addition = [
    decision.mode === 'condition' ? decision.condition?.trim() : '',
    literal(item.text),
    decision.supplement?.trim(),
  ]
    .filter(Boolean)
    .join(eol)
    .replace(/\r\n?|\n/g, eol);
  const duplicate = !!before && (before.includes(addition) || before.includes(item.text.trim()));
  return {
    item,
    section: paragraph && section ? { ...section, end: end!, table: !!paragraph.inTable } : section,
    decision,
    addition,
    duplicate,
    conflict:
      before !== null && section && !duplicate
        ? (conflictIn(item, sections, section) ??
          section.paragraphs.find((p) => p.start === decision.manualConflict))
        : undefined,
  };
}

export function ready(edit: Edit) {
  const { decision, section, conflict, duplicate } = edit;
  if (decision.mode === 'keep') return true;
  if (!section?.safe || duplicate || !edit.addition.trim()) return false;
  if (conflict)
    return (
      (decision.mode === 'replace' && !(conflict.inTable && /[\r\n]/.test(edit.addition))) ||
      (decision.mode === 'condition' && !!decision.condition?.trim())
    );
  return !decision.mode;
}

function insert(source: string, pos: number, text: string) {
  const eol = newline(source);
  const before = source.slice(0, pos),
    after = source.slice(pos);
  const ending = before.match(/(?:\r\n|\r|\n)+$/)?.[0] ?? '';
  const sep = ending.split(/\r\n?|\n/).length - 1;
  const prefix = before && before !== '\ufeff' ? eol.repeat(Math.max(0, 2 - sep)) : '';
  const suffix = after ? eol.repeat(2) : ending ? eol : '';
  return before + prefix + text + suffix + after;
}

export function patch(before: string | null, edits: Edit[]) {
  const active = edits.filter((e) => e.decision.mode !== 'keep');
  check(active.length && active.every(ready));
  const changes = new Map<number, { end: number; text: string }>();
  const eol = newline(before ?? '');
  for (const edit of active) {
    if (edit.decision.mode === 'replace') {
      const old = edit.conflict;
      check(
        old && !changes.has(old.start) && before?.slice(old.start, old.end) === old.text,
        'conflict',
      );
      changes.set(old.start, { end: old.end, text: edit.addition });
    } else {
      const start = edit.section!.end;
      const prev = changes.get(start);
      check(!prev || prev.end === start, 'conflict');
      changes.set(start, {
        end: start,
        text: prev ? prev.text + eol + eol + edit.addition : edit.addition,
      });
    }
  }
  let output = before ?? '';
  for (const [start, { text, end }] of [...changes].sort(([a], [b]) => b - a)) {
    output =
      start === end
        ? insert(output, start, text)
        : output.slice(0, start) + text + output.slice(end);
  }
  check(output.trim() && output !== before);
  return output;
}

// Whole-document mode groups repeated headings at one depth. Keep each
// block's bytes, indentation and descendants together, including tables.
export function regroup(source: string, order?: number[]) {
  const sections = scanSections(source);
  if (sections.some((s) => !s.safe)) return { labels: [], order: [], content: source };
  const headings = sections.filter((s) => s.level);
  const depth =
    headings[0]?.level === 1 && headings.filter((s) => s.level === 1).length === 1
      ? 2
      : Math.min(...headings.map((s) => s.level));
  const roots = headings.filter((s) => s.level === depth);
  if (roots.length < 2) return { labels: [], order: [], content: source };
  const labels = roots.map((s) => s.label);
  const sequence =
    order ??
    roots.map((_, i) => i).sort((a, b) => labels.indexOf(labels[a]) - labels.indexOf(labels[b]));
  check(
    sequence.length === roots.length &&
      new Set(sequence).size === roots.length &&
      sequence.every((i) => roots[i]),
  );
  let content = source.slice(0, roots[0].start);
  const eol = newline(source);
  let last: string | undefined;
  for (const i of sequence) {
    const root = roots[i];
    let chunk = source.slice(last === root.label ? root.body : root.start, roots[i + 1]?.start);
    // Consume only the separator belonging to a removed heading.
    if (last === root.label && content.endsWith(eol + eol) && chunk.startsWith(eol))
      chunk = chunk.slice(eol.length);
    if (content && !/[\r\n]$/.test(content) && content !== '\ufeff') content += eol;
    if (last === root.label && !content.endsWith(eol + eol) && !chunk.startsWith(eol))
      content += eol;
    content += chunk;
    last = root.label;
  }
  return { labels, order: sequence, content };
}
