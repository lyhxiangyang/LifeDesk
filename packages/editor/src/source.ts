import { EditorState } from '@codemirror/state';
import { EditorView, keymap, lineNumbers } from '@codemirror/view';
import { defaultKeymap, indentWithTab } from '@codemirror/commands';
import { defaultHighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { markdown, markdownLanguage } from '@codemirror/lang-markdown';
import { Lines } from './session';
import type { EditorHost, Surface } from './types';

export function createSource(host: EditorHost): Surface {
  let lines = new Lines(host.start.value);
  const { anchor, head } = host.start.selection;
  const view = new EditorView({
    parent: host.root,
    doc: lines.value,
    selection: { anchor: lines.normalized(anchor), head: lines.normalized(head) },
    extensions: [
      lineNumbers(),
      markdown({ base: markdownLanguage }),
      syntaxHighlighting(defaultHighlightStyle),
      keymap.of([...defaultKeymap, indentWithTab]),
      EditorView.lineWrapping,
      EditorState.readOnly.of(host.readOnly),
      EditorView.editable.of(!host.readOnly),
      EditorView.contentAttributes.of({
        'aria-label': 'Markdown 源码',
        'aria-readonly': String(host.readOnly),
        tabindex: '0',
        spellcheck: 'false',
      }),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          const edits: { from: number; to: number; insert: string }[] = [];
          update.changes.iterChanges((from, to, _a, _b, text) => {
            edits.push({ from, to, insert: text.toString() });
          });
          lines = lines.apply(edits);
        }
        if (update.docChanged || update.selectionSet) {
          const { anchor, head } = update.state.selection.main;
          host.update({
            value: lines.value,
            selection: { anchor: lines.raw(anchor), head: lines.raw(head) },
          });
        }
      }),
    ],
  });
  return {
    scroll: view.scrollDOM,
    focus: () => view.focus(),
    destroy: () => view.destroy(),
    image(src, range) {
      const from = lines.normalized(Math.min(range.anchor, range.head));
      const to = lines.normalized(Math.max(range.anchor, range.head));
      const insert = '![](' + src + ')';
      view.dispatch({
        changes: { from, to, insert },
        selection: { anchor: from + insert.length },
        scrollIntoView: true,
      });
    },
  };
}
