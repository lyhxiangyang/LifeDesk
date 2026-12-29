import { StrictMode, useLayoutEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { MarkdownEditor, type MarkdownEditorProps } from '../src';
import { EditorView } from '@codemirror/view';
import { longSample, sample } from './fixture';

const root = createRoot(document.querySelector('#editor')!);
const output = document.querySelector('output')!;
const query = new URLSearchParams(location.search);
const frames = query.has('frames');
const log: {
  changes: string[];
  saved: string[];
  links: string[];
  images: string[];
  composing: boolean[];
} = {
  changes: [],
  saved: [],
  links: [],
  images: [],
  composing: [],
};
let value = '';
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
// Hidden WebViews can coalesce even 0 ms timers to one per second. Yield to
// mutation observers and React without pretending that a task is a frame.
function nextTask() {
  return new Promise<void>((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      port2.close();
      resolve();
    };
    port2.postMessage(null);
  });
}
async function wait(ms = 30) {
  if (document.hidden) await nextTask();
  else await delay(ms);
  await until(() => !log.changes.length || value === log.changes.at(-1), 'controlled host render');
}
function App(props: Partial<MarkdownEditorProps>) {
  const [text, setText] = useState(props.value ?? sample);
  useLayoutEffect(() => {
    value = text;
  }, [text]);
  return (
    <MarkdownEditor
      documentId="fog"
      onChange={(next) => {
        setText(next);
        log.changes.push(next);
      }}
      onSave={(next) => {
        log.saved.push(next);
      }}
      onCompositionChange={(next) => {
        log.composing.push(next);
      }}
      onOpenLink={(href) => {
        log.links.push(href);
      }}
      onResolveImage={async (path) => {
        log.images.push(path);
        return null;
      }}
      onPasteImage={async () => '../attachments/fog 1.png'}
      {...props}
      value={text}
    />
  );
}
function resetLog() {
  for (const entries of Object.values(log)) entries.length = 0;
}
let serial = 0;
function show(props: Partial<MarkdownEditorProps> = {}) {
  resetLog();
  // Only mount the fixture synchronously. Otherwise ready() can see the
  // previous document's enabled toolbar while React is scheduling the new one.
  flushSync(() =>
    root.render(
      <StrictMode>
        <App key={++serial} {...props} />
      </StrictMode>,
    ),
  );
}
Object.assign(window, { fixture: { show, log, value: () => value } });

const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const button = (label: string) =>
  [...document.querySelectorAll('button')].find((b) => b.textContent === label);
const source = () => EditorView.findFromDOM(find('.cm-content')!)!;
const rich = () => find('.ProseMirror')!;
const notice = () => find('.ld-notice')?.textContent;
const results: string[] = [];
function check(condition: unknown, message: string) {
  if (!condition) throw new Error(message + (notice() ? ' — ' + notice() : ''));
}
async function until(test: () => unknown, name: string) {
  const deadline = performance.now() + 5000;
  for (let attempt = 0; !test(); attempt++) {
    if (performance.now() > deadline)
      throw new Error('Timed out: ' + name + ' ' + (notice() || ''));
    if (attempt < 3) await nextTask();
    else await delay(12);
  }
}
async function ready() {
  await until(() => button('源码')?.disabled === false, 'editor init');
  await wait(15);
}
async function open(props: Partial<MarkdownEditorProps> = {}) {
  show(props);
  await ready();
}
async function click(label: string) {
  await until(() => button(label)?.disabled === false, label + ' unavailable');
  button(label)!.click();
  await wait(15);
  await ready();
}
async function select(selector: string, anchor: number, head = anchor) {
  const target = find(selector)!.firstChild!;
  rich().focus();
  getSelection()!.setBaseAndExtent(target, anchor, target, head);
  document.dispatchEvent(new Event('selectionchange'));
  await wait();
}
function insert(text: string) {
  check(document.execCommand('insertText', false, text), 'DOM input');
}
function key(target: HTMLElement, key: string, options: KeyboardEventInit = {}) {
  target.dispatchEvent(
    new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }),
  );
}
function paste(target: HTMLElement, clipboardData: DataTransfer) {
  const event = new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData });
  // A synthetic paste with an empty payload could make the rejection tests pass by accident.
  check(
    event.clipboardData?.files.item(0)?.type === 'image/png' ||
      event.clipboardData?.getData('text/html').includes('pasted.png'),
    'WebView dropped the synthetic clipboard payload',
  );
  check(!target.dispatchEvent(event), 'paste was not intercepted');
}
function imagePaste(target: HTMLElement) {
  const clipboardData = new DataTransfer();
  clipboardData.items.add(new File(['sample'], 'fog.png', { type: 'image/png' }));
  paste(target, clipboardData);
}
async function scenario(name: string, run: () => Promise<void>) {
  output.textContent = name;
  document.title = 'editor-test:running ' + name;
  try {
    await run();
    results.push('PASS ' + name);
  } catch (error) {
    results.push('FAIL ' + name + ' ' + String(error));
  }
}

async function run() {
  await scenario('three lossless long-document round trips, mapped reverse selection', async () => {
    await open({ value: longSample });
    await select('.ProseMirror strong', 2, 0);
    for (let pass = 0; pass < 3; pass++) {
      await click('源码');
      const { state } = source();
      const { anchor, head } = state.selection.main;
      check(state.doc.toString() === longSample.replaceAll('\r\n', '\n'), 'full source');
      check(
        anchor > head && state.sliceDoc(head, anchor) === '东方',
        'reverse selection in Markdown',
      );
      await click('所见即所得');
      if (frames && !document.hidden) await nextFrame();
      await until(() => getSelection()!.toString() === '东方', 'reverse selection in rich text');
      const selection = getSelection()!;
      const end = selection.getRangeAt(0);
      check(
        selection.anchorNode === end.endContainer && selection.anchorOffset === end.endOffset,
        'rich selection direction changed',
      );
    }
    check(!log.changes.length && !log.saved.length, 'mode switch emitted changes');
    await click('保存');
    check(log.saved[0] === longSample, 'saved bytes changed');
  });

  await scenario('three edits and undos across modes on a 10k+ Chinese note', async () => {
    await open({ value: longSample });
    for (let pass = 0; pass < 3; pass++) {
      await select('h1', 3);
      insert('雾');
      await wait();
      check(value === longSample.replace('观测', '观雾测'), 'heading edit touched other bytes');
      await click('源码');
      check(source().state.selection.main.head === 6, 'rich caret to source');
      await click('撤销');
      check(value === longSample, 'undo rich edit');
      const editor = source();
      const at = editor.state.doc.toString().indexOf('五尺');
      editor.dispatch({
        changes: { from: at, to: at + 2, insert: '八尺' },
        selection: { anchor: at + 1 },
      });
      await wait();
      check(value === longSample.replace('五尺', '八尺'), 'source edit touched other bytes');
      await click('所见即所得');
      check(
        getSelection()!.anchorNode?.textContent === '八尺' && getSelection()!.anchorOffset === 1,
        'source caret inside a table',
      );
      await click('撤销');
      check(value === longSample, 'undo source edit');
    }
    await click('重做');
    check(value === longSample.replace('五尺', '八尺'), 'redo');
  });

  for (const mode of ['rich', 'source']) {
    await scenario('simulated composition and deferred save in ' + mode, async () => {
      await open({ value: '薄雾' });
      if (mode === 'source') {
        await click('源码');
        source().dispatch({ selection: { anchor: 2 } });
      } else await select('.ProseMirror p', 2);
      const target = mode === 'source' ? source().contentDOM : rich();
      target.focus();
      const draft = () =>
        mode === 'source' ? source().state.doc.toString() : target.querySelector('p')!.textContent;
      const update = (text: string) => {
        if (mode === 'source') {
          source().dispatch({ changes: { from: 2, to: source().state.doc.length, insert: text } });
        } else {
          const node = target.querySelector('p')!.firstChild!;
          getSelection()!.setBaseAndExtent(node, 2, node, node.textContent!.length);
          if (text) insert(text);
          else check(document.execCommand('delete'), 'cancel preedit');
        }
      };
      const start = async () => {
        target.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
        update('san');
        await until(() => button('源码')?.disabled, 'composition lock');
        check(draft() === '薄雾san', 'missing preedit');
      };
      const end = (data: string) =>
        target.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data }));

      await start();
      // Exercise a final input delivered after compositionend, including cancellation.
      end('');
      update('');
      await until(() => button('源码')?.disabled === false, 'composition cancel');
      check(
        log.composing.join() === 'true,false' &&
          !log.saved.length &&
          !log.changes.length &&
          value === '薄雾' &&
          draft() === value &&
          button('撤销')?.disabled,
        'cancelled preedit changed draft or history',
      );
      log.composing.length = 0;

      await start();
      key(target, 's', { ctrlKey: true, isComposing: true });
      key(target, 'z', { metaKey: true, isComposing: true });
      key(target, 'Enter', { isComposing: true });
      check(button('源码')?.disabled && button('所见即所得')?.disabled, 'commands not locked');
      check(!log.saved.length && !log.changes.length, 'preedit leaked');
      update('散');
      end('散');
      await until(
        () =>
          log.composing.at(-1) === false &&
          button('保存')?.disabled === false &&
          button('撤销')?.disabled === false &&
          log.saved.length &&
          value === log.changes[0],
        'composition commit, deferred save and host render',
      );
      check(
        log.changes.length === 1 &&
          log.saved.length === 1 &&
          value === '薄雾散' &&
          draft() === value &&
          log.changes[0] === value &&
          log.saved[0] === value,
        'commit/save mismatch',
      );
      check(log.composing.join() === 'true,false', 'composition signal');
      await click('撤销');
      check(
        value === '薄雾' && button('撤销')?.disabled && log.saved.length === 1,
        'composition undo',
      );
    });
  }

  await scenario('GFM cells, add/delete rows and columns, column alignment', async () => {
    await open();
    await select('td p', 1);
    insert('明');
    await wait();
    check(value === sample.replace('黎明', '黎明明'), 'isolated cell edit');
    await click('加行');
    await click('加列');
    check(
      document.querySelectorAll('tr').length === 4 && document.querySelectorAll('th').length === 3,
      'table size',
    );
    await click('居中');
    check(
      [...document.querySelectorAll<HTMLElement>('tr > :first-child')].every(
        (el) => el.style.textAlign === 'center',
      ),
      'column alignment',
    );
    await click('删列');
    await click('删行');
    check(
      document.querySelectorAll('tr').length === 3 && document.querySelectorAll('th').length === 2,
      'table size after delete',
    );
    await click('源码');
    await click('所见即所得');
    check(find('table') && value.includes('<!-- 留在原位，保留  空格 -->\r\n'), 'table reparse');
  });

  await scenario('insert a table, code block, link and toggle a task', async () => {
    await open({ value: '' });
    await click('表格');
    check(find('table') && value.includes('|'), 'insert table');
    await open({ value: '海风' });
    await select('p', 2);
    await click('代码块');
    check(find('pre') && value.includes('```'), 'insert code');
    await select('pre code', 2);
    insert('七级');
    await wait();
    check(value.includes('海风七级'), 'edit code');
    await open({ value: '海风' });
    await select('p', 0, 2);
    await click('链接');
    const input = document.querySelector('input')!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
      input,
      '潮汐.md',
    );
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await wait();
    await click('插入链接');
    check(value === '[海风](潮汐.md)', 'insert link');
    await open();
    find('.unchecked')!.dispatchEvent(
      new PointerEvent('pointerdown', { bubbles: true, cancelable: true }),
    );
    await wait();
    check(value.toLowerCase().includes('[x] 校正时钟'), 'toggle task');
  });

  await scenario('move a block with keyboard, undo from source', async () => {
    await open({ value: '# 标题\r\n\r\n乙\r\n\r\n丙' });
    await select('h1', 1);
    key(rich(), 'ArrowDown', { altKey: true });
    await wait();
    check(value === '乙\r\n\r\n# 标题\r\n\r\n丙', 'move');
    await click('源码');
    key(source().contentDOM, 'z', { ctrlKey: true });
    await wait();
    check(value === '# 标题\r\n\r\n乙\r\n\r\n丙', 'undo move');
  });

  await scenario('new paragraph preserves all later blocks, gaps, BOM and CRLF', async () => {
    const original = '\uFEFF' + sample + '\r\n\r\n';
    await open({ value: original });
    await select('h1', 5);
    key(rich(), 'Enter');
    await wait();
    insert('新行');
    await wait();
    check(
      value === original.replace('观测簿\r\n', '观测簿\r\n\r\n新行\r\n\r\n'),
      'unrelated gaps shifted',
    );
    await click('源码');
    await click('所见即所得');
    check(find('.ProseMirror > p')?.textContent === '新行', 'new paragraph');
  });

  await scenario('selection in an empty table cell and edited code with CRLF', async () => {
    await open({ value: '| 甲 | 乙 |\r\n|---|---|\r\n|   |   |\r\n\r\n```ts\r\n海风\r\n```' });
    const cell = find('td:nth-child(2) p')!;
    rich().focus();
    getSelection()!.collapse(cell, 0);
    document.dispatchEvent(new Event('selectionchange'));
    await wait();
    await click('源码');
    await click('所见即所得');
    check(find('td:nth-child(2)')?.contains(getSelection()!.anchorNode), 'empty cell focus');
    await select('pre code', 2);
    key(rich(), 'Enter');
    await wait();
    insert('晴');
    await wait();
    check(value.endsWith('```ts\r\n海风\r\n晴\r\n```'), 'code newline');
  });

  await scenario('typing private syntax transfers the entire edit to source', async () => {
    await open({ value: '云' });
    await select('p', 1);
    insert('[[雾]]');
    await wait();
    check(notice() && find('.cm-content') && value === '云[[雾]]', 'new extension was dropped');
    await click('撤销');
    check(value === '云', 'extension undo');
  });

  await scenario(
    'image completion follows a moved caret without replacing newer text',
    async () => {
      let finish!: (path: string) => void;
      await open({
        value: '甲乙',
        onPasteImage: () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      });
      await select('p', 1);
      imagePaste(rich());
      await select('p', 2);
      insert('丙');
      await wait();
      finish('assets/fog.png');
      await wait();
      check(value === '甲![](assets/fog.png)乙丙', 'async paste landed at the wrong position');
    },
  );

  await scenario(
    'host replacement, read-only update and document switch clear stale history',
    async () => {
      resetLog();
      let savedId = '';
      const controlled = async (id: string, text: string, readOnly = false) => {
        flushSync(() =>
          root.render(
            <MarkdownEditor
              documentId={id}
              value={text}
              readOnly={readOnly}
              onChange={(next) => {
                value = next;
              }}
              onSave={(_text, id) => {
                savedId = id;
              }}
            />,
          ),
        );
        await ready();
      };
      await controlled('one', '甲');
      await select('p', 1);
      insert('乙');
      await wait();
      await controlled('one', value);
      check(!button('撤销')!.disabled && value === '甲乙', 'controlled change lost history');
      await controlled('one', '外部草稿');
      check(
        button('撤销')!.disabled && rich().innerText.trim() === '外部草稿',
        'external revision',
      );
      await controlled('one', '外部草稿', true);
      check(!rich().isContentEditable, 'read-only toggle');
      await controlled('two', '新文档');
      check(rich().isContentEditable && rich().innerText.trim() === '新文档', 'document switch');
      key(rich(), 's', { metaKey: true });
      check(savedId === 'two', 'save routed to old ID');
    },
  );

  await scenario('unknown syntax and HTML open in full source without callbacks', async () => {
    const text = longSample + '\r\n:::widget\r\n[[新语法]]\r\n:::\r\n<script>throw 0</script>\r\n';
    await open({ value: text });
    check(notice() && find('.cm-content') && !log.changes.length, 'fallback');
    await click('所见即所得');
    check(notice() && find('.cm-content') && value === text, 'fallback after retry');
    const at = source().state.doc.toString().indexOf('东方');
    source().dispatch({ changes: { from: at, to: at + 2, insert: '西边' } });
    await wait();
    check(value === text.replace('东方', '西边'), 'unknown syntax rewritten');
    await click('撤销');
    check(value === text, 'unknown undo');
  });

  await scenario('only controlled blobs and vault links, inert HTML paste', async () => {
    const violations: string[] = [];
    const onViolation = (event: SecurityPolicyViolationEvent) => {
      violations.push(event.blockedURI);
    };
    document.addEventListener('securitypolicyviolation', onViolation);
    try {
      await open({
        value: [
          '![](https://example.invalid/img.png)',
          '![](/outside.png)',
          '![](file:///outside.png)',
          '![](assets/abc%20def.png)',
          '[库内](../fog.md#sea)',
          '[库外](https://example.invalid)',
        ].join('\n\n'),
        onResolveImage: async (path) => {
          log.images.push(path);
          const canvas = document.createElement('canvas');
          return new Promise((resolve) => canvas.toBlob(resolve));
        },
      });
      await until(
        () => document.querySelector<HTMLImageElement>('.ld-image img')?.naturalWidth,
        'local image decoded',
      );
      check(log.images.join() === 'assets/abc def.png', 'invalid resource resolved');
      check(
        !find('a[href]') &&
          document.querySelectorAll('img[src]').length === 1 &&
          find('img[src]')!.getAttribute('src')?.startsWith('blob:'),
        'URL-bearing markup',
      );
      document.querySelectorAll<HTMLElement>('[data-ld-link]').forEach((node) => node.click());
      check(log.links.join() === '../fog.md#sea', 'link dispatch');
      const data = new DataTransfer();
      data.setData(
        'text/html',
        '<img src="https://example.invalid/pasted.png"><script>throw 0</script>',
      );
      paste(rich(), data);
      await wait();
      check(!log.changes.length && !violations.length, 'unsafe DOM or network activity');
    } finally {
      document.removeEventListener('securitypolicyviolation', onViolation);
    }
  });

  await scenario('image write success, failure, late completion and read-only', async () => {
    await open({ value: '甲乙' });
    await select('p', 1);
    imagePaste(rich());
    await wait();
    check(value === '甲![](../attachments/fog%201.png)乙', 'insert pasted image in paragraph');
    await click('源码');
    await click('撤销');
    imagePaste(source().contentDOM);
    await wait();
    check(value === '甲![](../attachments/fog%201.png)乙', 'insert pasted image in source');
    await open({
      onPasteImage: async () => {
        throw new Error('write failed');
      },
    });
    imagePaste(rich());
    await until(notice, 'image failure notice');
    check(value === sample && notice() && !log.changes.length, 'failed paste changed document');
    let resolve!: (path: string) => void;
    await open({
      onPasteImage: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    imagePaste(rich());
    await open({ documentId: 'new', value: '次日', readOnly: true });
    resolve('assets/late.png');
    await wait();
    check(
      value === '次日' && !rich().isContentEditable && !button('保存'),
      'stale callback or read-only',
    );
    imagePaste(rich());
    await click('源码');
    check(!source().contentDOM.isContentEditable && !log.changes.length, 'read-only source');
  });

  await scenario('100 committed edits on the long note', async () => {
    await open({ value: longSample });
    const paragraphs = [...document.querySelectorAll('.ProseMirror > p')];
    const at = paragraphs.findIndex((el) => el.textContent?.startsWith('第62站'));
    check(at >= 0, 'benchmark paragraph missing');
    const selector = '.ProseMirror > p:nth-of-type(' + (at + 1) + ')';
    await select(selector, 5);
    const paragraph = find(selector)!;
    const length = paragraph.textContent!.length;
    const scroller = find('.ld-rich')!;
    const times: number[] = [];
    Object.assign(window, { editTimes: times, editTiming: frames ? 'frame' : 'layout' });
    if (frames) {
      paragraph.scrollIntoView({ block: 'center' });
      await nextFrame();
    }
    for (let i = 0; i < 100; i++) {
      // Leave the previous frame callback before starting the next edit.
      if (frames) await nextTask();
      const start = performance.now();
      insert('云');
      if (frames) await nextFrame();
      else await nextTask();
      const rect = paragraph.getBoundingClientRect();
      check(
        rect.height > 0 &&
          paragraph.textContent!.length === length + i + 1 &&
          log.changes.length === i + 1,
        'committed edit and layout',
      );
      if (frames) {
        const viewport = scroller.getBoundingClientRect();
        check(rect.top >= viewport.top && rect.bottom <= viewport.bottom, 'edit outside viewport');
      }
      times.push(performance.now() - start);
    }
    await until(() => value === log.changes.at(-1), 'last edit rendered');
    check(
      log.changes.length === 100 &&
        value === longSample.replace('第62站，', '第62站，' + '云'.repeat(100)),
      '100 changes',
    );
    results.push(
      (frames ? 'Input to next frame' : 'Input to DOM + layout') +
        ' p95 (ms) ' +
        [...times].sort((a, b) => a - b)[94]!.toFixed(1),
    );
  });
}

function nextFrame() {
  check(document.visibilityState === 'visible', 'no visible frame in a hidden WebView');
  return new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      cancelAnimationFrame(id);
      reject(new Error('no animation frame within 2s'));
    }, 2000);
    const id = requestAnimationFrame(() => {
      clearTimeout(timeout);
      if (document.hidden) reject(new Error('WebView hidden during measurement'));
      else resolve();
    });
  });
}

if (query.has('run')) {
  window.addEventListener('error', (event) => results.push('FAIL page error ' + event.message));
  window.addEventListener('unhandledrejection', (event) =>
    results.push('FAIL unhandled rejection ' + String(event.reason)),
  );
  try {
    await run();
    await open();
  } catch (error) {
    results.push('FAIL test page ' + String(error));
  }
  output.textContent = results.join('\n');
  output.dataset.complete = String(results.every((result) => !result.startsWith('FAIL')));
  document.title = 'editor-test:complete';
} else {
  await open();
  output.textContent = 'Ready';
}
