import type { Node } from '@milkdown/kit/prose/model';
import { TextSelection } from '@milkdown/kit/prose/state';
import { sourceUnits, inspectMarkdown, unsupported, type SourceBlock } from './markdown';
import { lineEnding, type Range } from './session';

interface Point {
  rich: number;
  raw: number;
}

class Block {
  private boundaries?: Point[];
  constructor(
    readonly node: Node,
    readonly source: SourceBlock,
  ) {}

  get points() {
    if (this.boundaries) return this.boundaries;
    const units = sourceUnits(this.source);
    const points: Point[] = [];
    let index = 0;
    const add = (pos: number) => {
      const unit = units[index++];
      if (!unit) return;
      points.push({ rich: pos, raw: unit.from }, { rich: pos + 1, raw: unit.to });
    };
    if (this.node.isLeaf) add(0);
    this.node.descendants((child, pos) => {
      if (child.isText) {
        for (let i = 0; i < child.nodeSize; i++) add(pos + 1 + i);
      } else if (child.isLeaf) add(pos + 1);
      else if (empty(child) && this.node.type.name === 'table') {
        const unit = units[index++];
        if (unit) points.push({ rich: pos + 2, raw: unit.from });
      }
    });
    if (!points.length) points.push({ rich: 1, raw: this.source.text.length });
    this.boundaries = points;
    return points;
  }

  map(at: number, key: keyof Point, right: boolean) {
    const points = this.points;
    let lo = 0;
    let hi = points.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const position = points[mid]![key];
      if (position < at || (right && position === at)) lo = mid + 1;
      else hi = mid;
    }
    const before = points[lo - 1];
    const after = points[lo];
    const closest = !before || (after && after[key] - at < at - before[key]) ? after : before;
    return closest![key === 'rich' ? 'raw' : 'rich'];
  }
}

function empty(node: Node) {
  return node.type.name === 'paragraph' && !node.content.size;
}

function blank(gap = ''): SourceBlock {
  return { text: '', gap, offset: 0 };
}

// A text-only edit may be expressible as a splice in the original source.
// Accept it only if the parser confirms the exact requested structure.
function spliceText(old: Block, node: Node, parse: (text: string) => Node, eol: string) {
  if (!old.node.sameMarkup(node)) return;
  const start = old.node.content.findDiffStart(node.content);
  const end = old.node.content.findDiffEnd(node.content);
  if (start == null || !end) return;
  const overlap = start - Math.min(end.a, end.b);
  const a = end.a + Math.max(0, overlap);
  const b = end.b + Math.max(0, overlap);
  const inserted = node.textBetween(start, b, '\n');
  if (inserted.length !== b - start) return;
  const original = old.source.text;
  for (const side of [false, true]) {
    const from = old.map(start + 1, 'rich', side);
    const to = old.map(a + 1, 'rich', side);
    const text = original.slice(0, from) + inserted.replace(/\n/g, eol) + original.slice(to);
    const parsed = parse(text);
    if (parsed.childCount === 1 && parsed.firstChild?.eq(node)) return text;
  }
}

// Pieces retain the exact source spelling of each untouched top-level node.
// ProseMirror shares nodes between immutable documents, including on a move.
// Keep separators between neighbors that move together. Reserve a new
// blank line for a changed boundary when two blocks might otherwise merge.
export class Projection {
  private blocks: Block[];
  private readonly tail: string;
  private readonly eol: string;

  constructor(
    public value: string,
    blocks: SourceBlock[],
    doc: Node,
    private parse: (text: string) => Node,
    private serialize: (doc: Node) => string,
  ) {
    this.eol = lineEnding(value);
    if (!blocks.length && doc.childCount === 1 && empty(doc.child(0))) blocks = [blank(value)];
    if (blocks.length !== doc.childCount) throw new Error(unsupported);
    this.blocks = blocks.map((source, index) => new Block(doc.child(index), source));
    this.tail = value.slice(
      blocks.reduce((n, block) => n + block.gap.length + block.text.length, 0),
    );
  }

  private map(at: number, key: keyof Point, right: boolean) {
    let rich = 0;
    let raw = 0;
    for (const block of this.blocks) {
      raw += block.source.gap.length;
      const end = key === 'rich' ? rich + block.node.nodeSize : raw + block.source.text.length;
      if (at <= end) {
        return key === 'rich'
          ? raw + block.map(at - rich, key, right)
          : rich + block.map(at - raw, key, right);
      }
      raw += block.source.text.length;
      rich += block.node.nodeSize;
    }
    return key === 'rich' ? this.value.length : rich;
  }

  selection(doc: Node, { anchor, head }: Range) {
    const a = doc.resolve(this.map(anchor, 'raw', anchor < head));
    const b = doc.resolve(this.map(head, 'raw', head < anchor));
    return TextSelection.between(a, b);
  }

  range({ anchor, head }: Range): Range {
    return {
      anchor: this.map(anchor, 'rich', anchor < head),
      head: this.map(head, 'rich', head < anchor),
    };
  }

  update(doc: Node) {
    const byNode = new Map(this.blocks.map((block, i) => [block.node, i]));
    const retained = new Set<Node>();
    doc.forEach((node) => retained.add(node));
    const next: Block[] = [];
    const resized = this.blocks.length !== doc.childCount;
    let structural = resized;
    let needsSource = false;
    doc.forEach((node, _pos, i) => {
      const old = this.blocks[i];
      const original = byNode.get(node);
      const kept = original == null ? undefined : this.blocks[original];
      const previous = i > 0 ? doc.child(i - 1) : null;
      const boundaryChanged =
        previous &&
        (kept && original !== i
          ? this.blocks[original! - 1]?.node !== previous
          : this.blocks[i - 1]?.node.type !== previous.type ||
            (byNode.get(previous) ?? i - 1) !== i - 1);
      let gap = old?.source.gap ?? this.eol.repeat(2);
      if (resized && i > 0) {
        if (kept && original !== 0) gap = kept.source.gap;
        else if (!old || retained.has(old.node)) gap = this.eol.repeat(2);
      }
      if (
        boundaryChanged &&
        gap.replace(/\r\n?/g, '\n').split('\n').length < 3 &&
        doc.child(i - 1).type.name !== 'heading'
      ) {
        gap = this.eol.repeat(2);
      }
      if (kept) {
        if (kept !== old) structural = true;
        next.push(gap === kept.source.gap ? kept : new Block(node, { ...kept.source, gap }));
        return;
      }
      if (empty(node)) {
        structural = true;
        next.push(new Block(node, blank(gap)));
        return;
      }
      let text = old && spliceText(old, node, this.parse, this.eol);
      if (text === undefined) {
        structural = true;
        const single = doc.type.create(null, node);
        const written = this.serialize(single).replace(/\r?\n$/, '');
        text = written.replace(/\r\n?|\n/g, this.eol);
        const parsed = this.parse(text);
        if (
          parsed.childCount !== 1 ||
          parsed.firstChild?.type !== node.type ||
          this.serialize(parsed) !== this.serialize(single)
        )
          throw new Error(unsupported);
      }
      const { blocks: spans, needsSource: unsafe } = inspectMarkdown(text);
      needsSource ||= unsafe;
      const [source] = spans;
      if (!source || spans.length !== 1) throw new Error(unsupported);
      next.push(new Block(node, { ...source, text, gap }));
    });
    const value = next.map((block) => block.source.gap + block.source.text).join('') + this.tail;
    // Moving blocks can turn two neighboring lists into one or a paragraph
    // into a heading. Never silently accept a structural reinterpretation.
    if (structural) {
      const written = next.filter((block) => !empty(block.node));
      const parsed = this.parse(value);
      if (
        written.length &&
        (parsed.childCount !== written.length ||
          written.some((block, i) => block.node.type !== parsed.child(i).type))
      )
        throw new Error(unsupported);
    }
    this.value = value;
    this.blocks = next;
    return needsSource;
  }
}
