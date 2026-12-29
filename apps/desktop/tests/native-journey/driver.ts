// Injected only by the debug example. Use the rendered controls, never React internals or IPC.
function journey(
  phase: 'write' | 'restart' | 'chat' | 'review' | 'commit' | 'resume',
  frames: boolean,
  sample: typeof import('./fixture.json'),
) {
  const times: number[] = [];
  let searchMs: number | undefined;
  const passed: string[] = [];
  const morning = sample.morning + sample.rich + sample.source;
  const evening = sample.evening + sample.draft;
  const mac = /Mac/.test(navigator.platform);
  const exit = '[role=dialog][aria-label="退出知行空间"]';
  const chat = 'textarea[aria-label="对话输入"]';
  let stage = 'start';

  function check(value: unknown, message: string): asserts value {
    if (!value) throw new Error(message);
  }
  function fail(error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    document.title = 'journey:error:' + stage + ' / ' + message;
  }
  function pass(step: string) {
    passed.push(step);
    document.title = 'journey:step:' + step;
  }
  function visible(element: HTMLElement) {
    const modal = document.querySelector('dialog[open]');
    return (
      (!modal || modal.contains(element)) &&
      !element.closest('[inert],[hidden]') &&
      element.getClientRects().length > 0
    );
  }
  function find<T extends HTMLElement = HTMLElement>(
    selector: string,
    root: ParentNode = document,
  ) {
    return Array.from(root.querySelectorAll<T>(selector)).find(visible);
  }
  function button(label: string, root: ParentNode = document) {
    return Array.from(root.querySelectorAll('button')).find(
      (el) => el.textContent?.trim() === label && visible(el) && !el.matches(':disabled'),
    );
  }

  // Hidden engines can suspend rAF. Observe the real DOM commits for functional checks.
  function until<T>(name: string, read: () => T | undefined | null | false): Promise<T> {
    stage = name;
    return new Promise((resolve, reject) => {
      const observer = new MutationObserver(probe);
      const timer = setTimeout(() => {
        observer.disconnect();
        const alert = find('[role=alert]')?.textContent;
        reject(new Error('Timed out ' + (alert?.slice(0, 120) ?? '')));
      }, 12000);
      function probe() {
        try {
          const result = read();
          if (!result) return;
          observer.disconnect();
          clearTimeout(timer);
          resolve(result);
        } catch (error) {
          observer.disconnect();
          clearTimeout(timer);
          reject(error);
        }
      }
      observer.observe(document, {
        attributes: true,
        characterData: true,
        childList: true,
        subtree: true,
      });
      probe();
    });
  }
  async function click(label: string, root: ParentNode = document) {
    (await until(label, () => button(label, root))).click();
  }
  function key(target: HTMLElement, value: string, modified = false) {
    const event = new KeyboardEvent('keydown', {
      key: value,
      ctrlKey: modified && !mac,
      metaKey: modified && mac,
      bubbles: true,
      cancelable: true,
    });
    check(!target.dispatchEvent(event), 'Unhandled shortcut ' + value);
  }
  function input(field: HTMLInputElement | HTMLTextAreaElement, text: string) {
    field.focus();
    field.select();
    check(
      document.execCommand('insertText', false, text) && field.value === text,
      'Input rejected',
    );
  }

  function tab(file: string) {
    return find<HTMLButtonElement>(
      '.wb-tabs [role=tab][title="' + sample.vault + ' / ' + file + '"]',
    );
  }
  function active(file: string, text: string) {
    const selected = tab(file);
    const pane = find('.wb-pane[data-focused=true]');
    return (
      selected?.getAttribute('aria-selected') === 'true' &&
      pane &&
      selected.getAttribute('aria-controls') === pane.id &&
      find('.ProseMirror p', pane)?.textContent === text &&
      pane.getBoundingClientRect().width > 0 &&
      pane
    );
  }
  async function open(file: string, term: string, expected: string, confirmedAt?: number) {
    key(
      document.activeElement instanceof HTMLElement ? document.activeElement : document.body,
      'k',
      true,
    );
    const field = await until('search dialog', () =>
      find<HTMLInputElement>('input[aria-label="全文搜索"]'),
    );
    input(field, term);
    // Before any arrow key, Enter opens the first hit even though none is highlighted.
    const result = await until('search ' + file, () => find('button[data-current]'));
    check(
      find('small', result)?.textContent?.includes(file) && result.textContent?.includes(term),
      'Wrong search hit',
    );
    if (confirmedAt !== undefined) {
      check(result.textContent.includes(sample.turns[0].input), 'Missing new text in snippet');
      searchMs = performance.now() - confirmedAt;
    }
    key(field, 'Enter');
    const pane = await until('open ' + file, () => active(file, expected));
    await until('editor ready', () => button('源码', pane));
    if (expected === morning)
      check(
        find('.ProseMirror strong', pane)?.textContent === sample.source,
        'Missing Markdown formatting after restart',
      );
    return pane;
  }

  async function append(pane: HTMLElement, text: string, source = false) {
    const editor = await until('editable surface', () =>
      find(source ? '.cm-content' : '.ProseMirror', pane),
    );
    const line = find(source ? '.cm-line' : 'p', editor);
    check(line && editor.isContentEditable, 'Missing editable line');
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(line);
    range.collapse(false);
    const selection = getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    document.dispatchEvent(new Event('selectionchange'));
    check(document.execCommand('insertText', false, text), 'Editor rejected insertion');
    await until(
      'dirty editor',
      () => editor.textContent?.includes(text) && find('.wb-state', pane)?.textContent === '未保存',
    );
  }
  async function save(pane: HTMLElement) {
    await click('保存', pane);
    await until('save', () => find('.wb-state', pane)?.textContent === '已保存');
  }

  async function edit(pane: HTMLElement) {
    await append(pane, sample.rich);
    await save(pane);
    await click('源码', pane);
    await until(
      'rich to source',
      () => find('.cm-line', pane)?.textContent === sample.morning + sample.rich,
    );
    pass('rich');
    await append(pane, '**' + sample.source + '**', true);
    await save(pane);
    await click('所见即所得', pane);
    await until('source to rich', () => active(sample.first, morning));
    check(
      find('.ProseMirror strong', pane)?.textContent === sample.source,
      'Source did not render bold text',
    );
    pass('source');
  }

  async function compare() {
    await click('多篇对照');
    const left = await until('left pane', () => find('.wb-pane[data-side=left]'));
    const right = await until('right pane', () => find('.wb-pane[data-side=right]'));
    check(
      find('.ProseMirror p', left)?.textContent === sample.evening &&
        find('.ProseMirror p', right)?.textContent === morning &&
        left.getBoundingClientRect().right <= right.getBoundingClientRect().left,
      'Expected two distinct panes',
    );
    key(tab(sample.second)!, 'F6');
    await until('right focus', () => active(sample.first, morning));
    await click('退出对照');
    await until(
      'single pane',
      () => find('.wb-grid[data-split=false]') && active(sample.first, morning),
    );
    pass('split');
  }

  async function switches() {
    if (frames) check(!document.hidden, 'Frame mode requires a visible window');
    for (let i = 0; i < 100; i++) {
      const [file, text] = i % 2 ? [sample.first, morning] : [sample.second, sample.evening];
      const target = tab(file);
      check(target?.getAttribute('aria-selected') === 'false', 'Expected inactive tab');
      const start = performance.now();
      target.click();
      await until(
        'tab ' + i,
        () =>
          active(file, text) && document.querySelectorAll('.wb-pane:not([hidden])').length === 1,
      );
      if (frames) {
        await new Promise((resolve) => requestAnimationFrame(resolve));
        check(!document.hidden && active(file, text), 'Selected note changed before frame');
      }
      times.push(performance.now() - start);
    }
    pass('tabs');
  }

  async function agenda(create: boolean) {
    await click('日程');
    const form = async (kind: string, value: string) => {
      await click('新建' + kind);
      const field = await until('title', () =>
        find<HTMLInputElement>('dialog[open] input[placeholder="' + kind + '标题"]'),
      );
      input(field, value);
      return field;
    };
    if (create) {
      await form('项目', sample.project);
      await click('创建', find('dialog[open]')!);
      await until('project committed', () => !document.querySelector('dialog[open]'));
    }
    await until('project', () => find('[data-schedule-scroll] h2')?.textContent === sample.project);
    if (create) {
      pass('project');
      const field = await form('计划', sample.plan);
      document.title = 'journey:close';
      const dialog = await until('plan close guard', () => find(exit));
      await until('unsaved schedule', () => dialog.textContent?.includes('未能保存'));
      await click('继续使用', dialog);
      await until('resume plan', () => visible(field) && field.value === sample.plan);
      pass('guard');
      await click('创建', find('dialog[open]')!);
      await until('plan committed', () => !document.querySelector('dialog[open]'));
    }
    const checkbox = await until('plan', () =>
      find<HTMLButtonElement>('[data-schedule-scroll] [data-row] [role=checkbox]'),
    );
    check(checkbox.getAttribute('aria-label')?.includes(sample.plan), 'Wrong plan');
    if (create) checkbox.click();
    await until('plan progress', () =>
      find('[data-schedule-scroll] [data-row] [aria-checked=true]')
        ?.getAttribute('aria-label')
        ?.includes(sample.plan),
    );
    pass(create ? 'plan' : 'schedule');
  }
  async function recover(pane: HTMLElement) {
    check(pane.textContent?.includes('已恢复本机草稿'), 'Missing recovered draft warning');
    await click('核对与另存', pane);
    const dialog = await until('review draft', () => find('dialog[open]'));
    await until('compare original', () => button('保留草稿，继续编辑', dialog));
    const [draft, disk] = dialog.querySelectorAll('pre');
    check(
      draft.textContent === evening + '\n' && disk.textContent === sample.evening + '\n',
      'Incorrect draft comparison',
    );
    await click('保留草稿，继续编辑', dialog);
    await until('resume edit', () => !dialog.isConnected && visible(pane));
    await save(pane);
    pass('recover');
  }

  async function chatJourney() {
    const [first, second] = sample.turns;
    const resumed = phase === 'resume';
    const transcript = '[aria-label="会话内容"]';
    await until('local catalog', () =>
      find('[aria-label="知识库导航"]')?.textContent?.includes('2 篇'),
    );
    if (phase === 'chat') {
      for (const [index, turn] of sample.turns.entries()) {
        const field = await until(
          'composer',
          () =>
            find('button[aria-label="发送"][title*="观察记录"]') &&
            find<HTMLTextAreaElement>(index ? 'textarea[aria-label="继续追问"]' : chat),
        );
        input(field, turn.input);
        (
          await until('send', () => find<HTMLButtonElement>('button[aria-label="发送"]:enabled'))
        ).click();
        await until('answer', () => {
          const log = find(transcript);
          return (
            log?.textContent?.includes(turn.answer) &&
            log.querySelectorAll('[aria-label="复制回答"]').length === index + 1
          );
        });
        pass('answer' + (index + 1));
      }
      return;
    }
    if (phase === 'review') {
      await click(first.input);
      await until('conversation history', () =>
        sample.turns.every(({ answer }) => find(transcript)?.textContent?.includes(answer)),
      );
      pass('history');
      await click('整理');
    } else {
      await click('本机记忆');
      await click('未写入');
      const pending = await until('pending conclusions', () => {
        const cards = find('[aria-label="本机记忆内容"]')?.querySelectorAll('article');
        return cards?.length === (resumed ? 1 : 2) && cards;
      });
      for (const turn of resumed ? [second] : sample.turns) {
        check(
          [...pending].some((row) => row.querySelector('h3')?.textContent === turn.input),
          'Missing pending conclusion',
        );
      }
      await click('继续整理', pending[0]);
      pass('pending');
    }
    const files = resumed
      ? [[sample.second, sample.evening, second.input]]
      : [
          [sample.first, sample.morning, first.input],
          [sample.second, sample.evening, second.input],
        ];
    const panel = await until('review panel', () => find('[aria-label="整理核对内容"]'));
    const boxes = await until('review files', () => {
      const list = panel.querySelectorAll<HTMLInputElement>('input[type=checkbox]');
      return list.length === files.length && list;
    });
    const boxFor = (name: string) =>
      [...boxes].find(
        (el) => el.getAttribute('aria-label') === '选择写入，' + name + '，' + sample.vault,
      );
    for (const [name, original, addition] of files) {
      const box = boxFor(name);
      const card = box?.closest('article');
      check(
        box && !box.checked && !box.disabled && card && card.textContent?.includes(addition),
        'Wrong proposal for ' + name,
      );
      await click('查看原文', card);
      await until('original ' + name, () => card.textContent?.includes(original));
    }
    const confirm = find<HTMLButtonElement>('footer button:last-child', panel.parentElement!);
    check(
      confirm?.disabled && confirm.textContent === '确认写入 0 篇',
      'Expected explicit selection',
    );
    pass('inspect');
    if (phase === 'review') {
      await click('暂不写入');
      await until('defer', () => !panel.isConnected);
      pass('defer');
    } else if (phase === 'commit') {
      const selected = boxFor(sample.first);
      check(selected, 'Missing selected file');
      selected.click();
      const write = await until('single selection', () => button('确认写入 1 篇'));
      const confirmedAt = performance.now();
      write.click();
      await until('write receipt', () => !panel.isConnected);
      pass('selected');
      await open(sample.first, '挂满水珠', sample.morning, confirmedAt);
      pass('indexed');
    } else {
      const close = find<HTMLButtonElement>('button[aria-label="关闭"]', panel.parentElement!);
      check(close, 'Missing close button');
      close.click();
      await until('leave review', () => !panel.isConnected);
      const saved = await open(sample.first, '水珠', sample.morning);
      check(
        find('.ProseMirror', saved)?.textContent === sample.morning + first.input,
        'Expected exactly one addition',
      );
      const untouched = await open(sample.second, '晚风', sample.evening);
      check(
        find('.ProseMirror', untouched)?.textContent === sample.evening,
        'Unselected note changed',
      );
      pass('readback');
    }
  }
  async function offlineJourney() {
    await until('offline settings', () => {
      const home = find('[aria-label="知识库对话"]');
      if (!home) return false;
      const reason = find(chat, home)?.getAttribute('aria-describedby');
      const message = reason && document.getElementById(reason);
      const send = find<HTMLButtonElement>('button[aria-label="发送"]', home);
      return (
        !!message &&
        visible(message) &&
        home.contains(message) &&
        message.closest('[role="status"]') &&
        message.textContent?.includes('尚未配置模型') &&
        message.textContent.includes('暂不能发送或整理') &&
        send?.disabled &&
        send.getAttribute('aria-describedby') === reason
      );
    });
    const field = await until('first screen', () => find<HTMLTextAreaElement>(chat));
    if (phase === 'write') {
      input(field, sample.thought);
      await until('catalog', () =>
        find('[aria-label="知识库导航"]')?.textContent?.includes('2 篇'),
      );
      check(
        find<HTMLButtonElement>('button[aria-label="发送"]')?.disabled,
        'Sending should be disabled',
      );
      await click('存为笔记');
      const preview = await until('local note preview', () =>
        find('[role="dialog"][aria-label="存为本地笔记"]'),
      );
      check(preview.textContent?.includes(sample.thought), 'Missing local draft preview');
      check(button('确认新建', preview), 'Local creation should be available');
      await click('取消', preview);
      await until('cancel local note', () => visible(field) && field.value === sample.thought);
      pass('home');
      const pane = await open(sample.first, '松针', sample.morning);
      pass('search');
      await edit(pane);
      await open(sample.second, '晚风', sample.evening);
      await compare();
      await switches();
      await agenda(true);
      const other = await open(sample.second, '晚风', sample.evening);
      await append(other, sample.draft);
      document.title = 'journey:close';
      const dialog = await until('draft close guard', () => find(exit));
      const keep = await until('keep draft', () => button('保留草稿并退出', dialog));
      pass('retain');
      window.addEventListener('journey:recorded', () => keep.click(), { once: true });
    } else {
      await click(sample.thought + '草稿');
      await until(
        'conversation reloaded',
        () => find<HTMLTextAreaElement>(chat)?.value === sample.thought,
      );
      pass('conversation');
      await open(sample.first, '杜鹃', morning);
      pass('markdown');
      await agenda(false);
      await recover(await open(sample.second, '晚风', evening));
    }
  }
  async function run() {
    check(
      (location.protocol === 'tauri:' && location.host === 'localhost') ||
        (location.protocol === 'http:' && location.host === 'tauri.localhost'),
      'Unexpected app origin',
    );
    if (phase === 'write' || phase === 'restart') await offlineJourney();
    else await chatJourney();
    document.documentElement.dataset.journey = JSON.stringify({
      phase,
      passed,
      times,
      searchMs,
      timing: frames ? 'frame' : 'layout',
      visibility: document.visibilityState,
    });
    document.title = 'journey:report';
  }

  window.addEventListener('error', (event) => fail(event.message));
  window.addEventListener('unhandledrejection', (event) => fail(event.reason));
  window.addEventListener('DOMContentLoaded', () => void run().catch(fail), { once: true });
}
