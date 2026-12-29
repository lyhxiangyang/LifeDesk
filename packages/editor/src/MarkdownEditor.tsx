import { useLayoutEffect, useRef, useState } from 'react';
import { Controller, initialControls } from './controller';
import type { Action, MarkdownEditorProps } from './types';
import '@milkdown/kit/prose/view/style/prosemirror.css';
import '@milkdown/crepe/theme/common/list-item.css';
import './editor.css';

const formats: [Action, string][] = [
  ['heading', '小标题'],
  ['paragraph', '段落'],
  ['strong', '加粗'],
  ['code', '代码块'],
  ['table', '表格'],
  ['link', '链接'],
];
const tableActions: [Action, string][] = [
  ['addRow', '加行'],
  ['deleteRow', '删行'],
  ['addColumn', '加列'],
  ['deleteColumn', '删列'],
  ['left', '左对齐'],
  ['center', '居中'],
  ['right', '右对齐'],
];

export function MarkdownEditor(props: MarkdownEditorProps) {
  return <DocumentEditor key={props.documentId} {...props} />;
}

function DocumentEditor(props: MarkdownEditorProps) {
  const root = useRef<HTMLDivElement>(null);
  const [ui, setUI] = useState(initialControls);
  const [controller] = useState(() => new Controller(props, setUI));
  const [link, setLink] = useState<string | null>(null);
  useLayoutEffect(() => controller.mount(root.current!), [controller]);
  useLayoutEffect(() => controller.sync(props), [controller, props]);

  return (
    <section
      className={['ld-editor', props.className].filter(Boolean).join(' ')}
      aria-label="Markdown 编辑器"
    >
      <div
        className="ld-tools"
        role="group"
        aria-label="编辑操作"
        onMouseDown={(event) => {
          if (event.target instanceof HTMLButtonElement) event.preventDefault();
        }}
      >
        {props.readOnly ? (
          <span className="ld-readonly">只读</span>
        ) : (
          <>
            <button
              type="button"
              disabled={ui.busy || !ui.undo}
              onClick={() => controller.travel(false)}
            >
              撤销
            </button>
            <button
              type="button"
              disabled={ui.busy || !ui.redo}
              onClick={() => controller.travel(true)}
            >
              重做
            </button>
            {ui.mode === 'rich' &&
              (ui.table ? tableActions : formats).map(([action, label]) => (
                <button
                  type="button"
                  key={action}
                  disabled={ui.busy}
                  onClick={() => (action === 'link' ? setLink('') : controller.action(action))}
                >
                  {label}
                </button>
              ))}
            {props.onSave && (
              <button type="button" disabled={ui.busy} onClick={() => void controller.save()}>
                保存
              </button>
            )}
          </>
        )}
        <div className="ld-modes" role="group" aria-label="编辑模式">
          {(['rich', 'source'] as const).map((mode) => (
            <button
              type="button"
              key={mode}
              disabled={ui.busy}
              aria-pressed={ui.mode === mode}
              onClick={() => {
                setLink(null);
                controller.switch(mode);
              }}
            >
              {mode === 'rich' ? '所见即所得' : '源码'}
            </button>
          ))}
        </div>
      </div>
      {link !== null && !props.readOnly && ui.mode === 'rich' && (
        <form
          className="ld-tools"
          onSubmit={(event) => {
            event.preventDefault();
            controller.action('link', link.trim());
            setLink(null);
          }}
        >
          <input
            aria-label="链接地址"
            placeholder="笔记相对路径或网址"
            value={link}
            autoFocus
            onChange={(event) => setLink(event.target.value)}
            onKeyDown={(event) => {
              if (!event.nativeEvent.isComposing && event.key === 'Escape') setLink(null);
            }}
          />
          <button disabled={!link.trim() || ui.busy}>插入链接</button>
          <button type="button" onClick={() => setLink(null)}>
            取消
          </button>
        </form>
      )}
      {ui.notice && (
        <div className="ld-notice" role="status">
          {ui.notice}
        </div>
      )}
      <div className="ld-viewport" ref={root} />
    </section>
  );
}
