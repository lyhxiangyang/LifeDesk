import { CrepeBuilder } from '@milkdown/crepe/builder';
import { listItem } from '@milkdown/crepe/feature/list-item';
import {
  commandsCtx,
  editorStateOptionsCtx,
  editorViewCtx,
  parserCtx,
  serializerCtx,
} from '@milkdown/kit/core';
import { history } from '@milkdown/kit/plugin/history';
import { trailing } from '@milkdown/kit/plugin/trailing';
import { imageSchema, linkSchema, syncHeadingIdPlugin } from '@milkdown/kit/preset/commonmark';
import { addRowAfterCommand, insertTableCommand } from '@milkdown/kit/preset/gfm';
import { setBlockType, toggleMark } from '@milkdown/kit/prose/commands';
import { Slice } from '@milkdown/kit/prose/model';
import {
  addColumnAfter,
  deleteColumn,
  deleteRow,
  isInTable,
  selectedRect,
} from '@milkdown/kit/prose/tables';
import type { EditorView } from '@milkdown/kit/prose/view';
import { $view } from '@milkdown/kit/utils';
import { blockHandle, moveBlock } from './drag';
import { splitMarkdown, unsupported } from './markdown';
import { Projection } from './projection';
import { imageView, localTarget } from './resources';
import type { Action, EditorHost, Surface } from './types';

function tableAction(view: EditorView, action: Action, host: EditorHost) {
  const { state, dispatch } = view;
  if (!isInTable(state)) return;
  const { top, left, map, tableStart, table } = selectedRect(state);
  switch (action) {
    case 'addColumn':
      return addColumnAfter(state, dispatch);
    case 'deleteColumn':
      if (map.width <= 1) return host.warn('表格至少保留一列。');
      return deleteColumn(state, dispatch);
    case 'deleteRow':
      if (top === 0 || map.height <= 2) return host.warn('需保留表头和至少一行内容。');
      return deleteRow(state, dispatch);
    case 'left':
    case 'center':
    case 'right': {
      const { tr } = state;
      for (let row = 0; row < map.height; row++) {
        const offset = map.map[row * map.width + left]!;
        const cell = table.nodeAt(offset)!;
        tr.setNodeMarkup(tableStart + offset, undefined, { ...cell.attrs, alignment: action });
      }
      dispatch(tr);
    }
  }
}

function richAction(crepe: CrepeBuilder, host: EditorHost, action: Action, href?: string) {
  const ctx = crepe.editor.ctx;
  const view = ctx.get(editorViewCtx);
  if (!view.editable || host.composing()) return;
  const { state, dispatch } = view;
  const { schema, selection } = state;
  switch (action) {
    case 'table':
      ctx.get(commandsCtx).call(insertTableCommand.key, { row: 3, col: 3 });
      break;
    case 'addRow':
      ctx.get(commandsCtx).call(addRowAfterCommand.key);
      break;
    case 'heading':
      setBlockType(schema.nodes.heading!, { level: 2 })(state, dispatch);
      break;
    case 'paragraph':
      setBlockType(schema.nodes.paragraph!)(state, dispatch);
      break;
    case 'code':
      setBlockType(schema.nodes.code_block!)(state, dispatch);
      break;
    case 'strong':
      toggleMark(schema.marks.strong!)(state, dispatch);
      break;
    case 'link': {
      if (!href) break;
      const mark = schema.marks.link!.create({ href });
      if (selection.empty)
        dispatch(state.tr.replaceSelectionWith(schema.text(href, [mark]), false));
      else dispatch(state.tr.addMark(selection.from, selection.to, mark));
      break;
    }
    case 'up':
    case 'down': {
      const index = selection.$from.index(0);
      moveBlock(view, index, index + (action === 'up' ? -1 : 1));
      break;
    }
    default:
      tableAction(view, action, host);
  }
  view.focus();
}

export async function createRich(host: EditorHost): Promise<Surface> {
  const { root, start } = host;
  const blocks = splitMarkdown(start.value);
  let projection: Projection;
  const crepe = new CrepeBuilder({
    root,
    defaultValue: start.value,
    ariaLabel: '所见即所得正文',
  }).addFeature(listItem);

  // Configure both the live node view and the schema used by clipboard
  // serialization. Neither creates a URL-bearing element from untrusted text.
  crepe.editor
    .config((ctx) => {
      // Crepe's list views restore the selection captured when they mount.
      // Install the mapped range in the initial state, before any node views.
      ctx.update(editorStateOptionsCtx, (previous) => (options) => {
        const config = previous(options);
        const doc = config.doc!;
        projection = new Projection(
          start.value,
          blocks,
          doc,
          ctx.get(parserCtx),
          ctx.get(serializerCtx),
        );
        return { ...config, selection: projection.selection(doc, start.selection) };
      });
      ctx.update(imageSchema.key, (previous) => (context) => ({
        ...previous(context),
        draggable: false,
        toDOM: (node) => ['span', { 'data-image': node.attrs.src }, node.attrs.alt || '图片'],
      }));
      ctx.update(linkSchema.key, (previous) => (context) => ({
        ...previous(context),
        toDOM: (mark) => [
          'span',
          {
            'data-ld-link': mark.attrs.href,
            role: 'link',
            tabindex: '0',
            title: mark.attrs.title || mark.attrs.href,
          },
          0,
        ],
      }));
    })
    .use(
      $view(
        imageSchema.node,
        () => (node) => imageView(node.attrs.src, node.attrs.alt, host.props()),
      ),
    );

  // A synthetic trailing paragraph or heading id update must never dirty
  // the controlled draft. Undo is owned by the shared document session.
  await crepe.editor.remove([...history, ...trailing, syncHeadingIdPlugin]);
  crepe.setReadonly(host.readOnly);
  try {
    await crepe.create();
    const ctx = crepe.editor.ctx;
    const view = ctx.get(editorViewCtx);
    const parse = ctx.get(parserCtx);
    view.dom.setAttribute('aria-readonly', String(host.readOnly));
    if (host.readOnly) view.dom.tabIndex = 0;
    host.table(isInTable(view.state));
    let failed = false;
    let pending = false;
    const publish = (changed: boolean) => {
      const { state } = view;
      let needsSource = false;
      if (changed) {
        try {
          needsSource = projection.update(state.doc);
        } catch {
          failed = true;
          host.fallback('这次编辑无法安全写回 Markdown，已保留上一次草稿。请在源码中重试。');
          return;
        }
      }
      host.update({ value: projection.value, selection: projection.range(state.selection) });
      host.table(isInTable(state));
      if (needsSource) host.fallback(unsupported);
    };
    view.setProps({
      dispatchTransaction(tr) {
        if (failed || (host.readOnly && tr.docChanged)) return;
        const previous = view.state;
        const state = previous.apply(tr);
        const changed = !previous.doc.eq(state.doc);
        view.updateState(state);
        if (host.composing()) pending ||= changed;
        else if (changed || !previous.selection.eq(state.selection)) publish(changed);
      },
    });
    const open = (event: Event) => {
      if (event instanceof KeyboardEvent && event.key !== 'Enter') return;
      const link =
        event.target instanceof Element && event.target.closest<HTMLElement>('[data-ld-link]');
      if (!link || host.composing()) return;
      event.preventDefault();
      event.stopPropagation();
      const href = link.dataset.ldLink!;
      const { documentId, onOpenLink } = host.props();
      if (onOpenLink && localTarget(href)) onOpenLink(href, documentId);
      else host.warn('只支持打开本库中的链接。');
    };
    root.addEventListener('click', open, true);
    root.addEventListener('keydown', open, true);
    const removeHandle = host.readOnly ? undefined : blockHandle(view, host);
    return {
      scroll: root,
      focus: () => view.focus(),
      flushComposition() {
        publish(pending);
        pending = false;
      },
      destroy() {
        removeHandle?.();
        root.removeEventListener('click', open, true);
        root.removeEventListener('keydown', open, true);
        void crepe.destroy();
      },
      action: (command, arg) => richAction(crepe, host, command, arg),
      image(src, range) {
        const { state } = view;
        const selection = projection.selection(state.doc, range);
        if (selection.$from.parent.type.spec.code) return host.warn('请将图片粘贴到代码块外。');
        const image = state.schema.nodes.image!.create({ src });
        view.dispatch(
          state.tr.setSelection(selection).replaceSelectionWith(image, false).scrollIntoView(),
        );
      },
      pasteText(text) {
        const { state } = view;
        if (state.selection.$from.parent.type.spec.code) {
          view.dispatch(state.tr.insertText(text.replace(/\r\n?/g, '\n')).scrollIntoView());
          return;
        }
        try {
          splitMarkdown(text);
          const content = parse(text).content;
          view.dispatch(state.tr.replaceSelection(Slice.maxOpen(content)).scrollIntoView());
        } catch {
          host.warn('粘贴内容包含无法安全显示的语法，请切换到源码粘贴。');
        }
      },
    };
  } catch (error) {
    await crepe.destroy();
    throw error;
  }
}
