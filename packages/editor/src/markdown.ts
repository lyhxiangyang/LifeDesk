import type { Nodes, RootContent } from 'mdast';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import { unified } from 'unified';

const markdown = unified().use(remarkParse).use(remarkGfm);
export const unsupported = '文档含正文模式无法可靠保留的语法，已切换到源码。原文已保留。';

function canEdit(node: Nodes): boolean {
  switch (node.type) {
    case 'root':
    case 'heading':
    case 'paragraph':
    case 'emphasis':
    case 'strong':
    case 'delete':
    case 'link':
    case 'blockquote':
    case 'list':
    case 'listItem':
    case 'tableCell':
    case 'tableRow':
      return node.children.every(canEdit);
    case 'table':
      return (
        node.children.length > 1 &&
        node.children.every((row) => row.children.length === node.align?.length && canEdit(row))
      );
    case 'html':
      return /^<!--(?:(?!-->)[\s\S])*-->$/.test(node.value);
    case 'text':
      // Several extensions look like ordinary text to a CommonMark parser.
      return !/(?:^|\n)\s*(?::{3,}|@@@|\+\+\+|\$\$|>\s*\[!)|\[\[|\{\{|\{%|\{[#.][^}\n]+\}|%%|\$\S[^$\n]*\$|==.+?==|\[![A-Za-z]+\]|\[\^/.test(
        node.value,
      );
    case 'code':
    case 'inlineCode':
    case 'thematicBreak':
    case 'image':
    case 'break':
      return true;
    default:
      return false;
  }
}

export interface SourceBlock {
  text: string;
  gap: string;
  ast?: RootContent;
  offset: number;
}

// mdast positions exclude the BOM and leading indentation. Keep indentation
// with its block so that a moved block travels with its original spelling.
export function inspectMarkdown(value: string) {
  const bom = value.startsWith('\uFEFF') ? 1 : 0;
  const body = value.slice(bom);
  const ast = markdown.parse(body);
  const needsSource =
    /^(?:---|\+\+\+)[ \t]*\r?\n[\s\S]*\n(?:---|\+\+\+)[ \t]*(?:\r?\n|$)/.test(body) ||
    body.includes('\u0000') ||
    !canEdit(ast);
  let end = 0;
  const blocks = ast.children.map((node) => {
    const start = node.position!.start.offset! + bom;
    const indent = value.slice(end, start).match(/[ \t]*$/)![0].length;
    const offset = start - indent;
    const gap = value.slice(end, offset);
    end = node.position!.end.offset! + bom;
    return { text: value.slice(offset, end), gap, ast: node, offset: offset - bom };
  });
  return { blocks, needsSource };
}

export function splitMarkdown(value: string): SourceBlock[] {
  const { blocks, needsSource } = inspectMarkdown(value);
  if (needsSource) throw new Error(unsupported);
  return blocks;
}

export interface Unit {
  from: number;
  to: number;
}

// Each visible UTF-16 unit has a pair of source boundaries. A single caret
// between two marked runs can be either before or after the Markdown markers.
export function sourceUnits(block: SourceBlock) {
  const { text, ast, offset } = block;
  const units: Unit[] = [];
  function visit(node: Nodes) {
    if (node.type === 'tableCell' && !node.children.length) {
      const start = node.position!.start.offset! - offset;
      const at = start + (text[start] === '|' ? 1 : 0);
      units.push({ from: at, to: at });
      return;
    }
    if ('children' in node) {
      node.children.forEach(visit);
      return;
    }
    let from = node.position!.start.offset! - offset;
    const end = node.position!.end.offset! - offset;
    if (
      node.type === 'image' ||
      node.type === 'break' ||
      node.type === 'html' ||
      node.type === 'thematicBreak'
    ) {
      units.push({ from, to: end });
      return;
    }
    if (node.type !== 'text' && node.type !== 'inlineCode' && node.type !== 'code') return;
    if (node.type === 'code')
      from += text.slice(from, end).match(/^(?:`{3,}|~{3,})[^\r\n]*(?:\r\n?|\n)/)?.[0].length ?? 0;
    if (node.type === 'inlineCode') from += text.slice(from, end).match(/^`+/)?.[0].length ?? 0;
    const visible = node.value.replace(/\r\n?/g, '\n');
    for (let i = 0; i < visible.length; i++) {
      const char = visible.charAt(i);
      if (node.type === 'text' && text[from] === '\\' && text[from + 1] === char) {
        units.push({ from, to: from + 2 });
        from += 2;
        continue;
      }
      const entity =
        node.type === 'text' && text[from] === '&' && text[from] !== char
          ? text.slice(from, end).match(/^&(?:#\d+|#x[\da-f]+|\w+);/i)
          : null;
      if (entity) {
        units.push({ from, to: from + entity[0].length });
        from += entity[0].length;
        continue;
      }
      const at = text.indexOf(char, from);
      if (at >= 0 && at < end) from = at;
      const to = Math.min(end, from + 1);
      units.push({ from, to });
      from = to;
    }
  }
  if (ast) visit(ast);
  return units;
}
