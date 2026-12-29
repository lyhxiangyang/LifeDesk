import { act, StrictMode, useImperativeHandle, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { AssistantApi, Service, Settings, Usage } from './assistant';
import type { DesktopApi, NoteInfo, SearchHit } from './bridge';
import type { ConversationProps } from './conversation';
import type { WorkbenchHandle, WorkbenchProps } from './workbench';
import { Search } from './shell/Search';
import App from './App';

const mocks = vi.hoisted(() => ({
  api: {} as DesktopApi,
  assistant: {} as AssistantApi,
  listen: vi.fn(),
  destroy: vi.fn(),
  flushChat: vi.fn(),
  flushSchedule: vi.fn(),
  hasUnsaved: vi.fn(),
  prepareToClose: vi.fn(),
  cancelClose: vi.fn(),
}));
vi.mock('./bridge', () => ({ desktop: mocks.api }));
vi.mock('./assistant', () => ({ assistant: mocks.assistant }));
vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => ({ onCloseRequested: mocks.listen, destroy: mocks.destroy }),
}));
vi.mock('./conversation', () => ({
  flushConversations: mocks.flushChat,
  Conversation: (p: ConversationProps) => (
    <div
      data-chat={p.chatRequest?.vaultId ?? 'all'}
      data-nonce={p.chatRequest?.nonce ?? ''}
      data-active={p.active}
    >
      <textarea aria-label="草稿" />
      <button onClick={() => p.openSettings()}>偏好</button>
      <button onClick={() => p.openVault('new')}>创建</button>
      <button onClick={() => p.openVault('open')}>选择</button>
      <button onClick={p.globalSearch}>查找</button>
      <button onClick={() => p.onBrowse('a')}>浏览</button>
      {p.scheduleSummary}
    </div>
  ),
  NoteConversation: () => null,
}));
vi.mock('./workbench', () => ({
  Workbench: (p: WorkbenchProps & { ref: Ref<WorkbenchHandle> }) => {
    useImperativeHandle(p.ref, () => ({
      hasUnsaved: mocks.hasUnsaved,
      prepareToClose: mocks.prepareToClose,
      cancelClose: mocks.cancelClose,
    }));
    return (
      <div
        data-notes={p.request?.note.id ?? p.browseRequest?.vaultId}
        data-created={p.browseRequest?.created}
        data-nonce={p.request?.nonce}
      >
        <button onClick={() => p.goHome()}>原会话</button>
        <button onClick={() => p.goHome('a')}>从甲发起</button>
        {p.onRename && <button onClick={() => p.onRename?.(note)}>改名</button>}
        <textarea aria-label="编辑中" />
      </div>
    );
  },
}));
vi.mock('./schedule/store', () => ({
  flushSchedule: mocks.flushSchedule,
}));
vi.mock('./schedule/HomeSchedule', () => ({
  HomeSchedule: ({ goSchedule }: { goSchedule: () => void }) => (
    <button onClick={goSchedule}>日程摘要</button>
  ),
}));
vi.mock('./schedule/Schedule', () => ({
  Schedule: ({ goHome }: { goHome: () => void }) => (
    <button onClick={() => goHome()}>日程返回</button>
  ),
}));

const a = { id: 'a', name: '甲库', root: 'alpha' };
const b = { id: 'b', name: '乙库', root: 'beta' };
const note: NoteInfo = { id: 'n', vaultId: 'a', path: '样本.md', version: 'one', readOnly: false };
const hit = {
  vaultId: 'a',
  docId: 'n',
  path: note.path,
  revision: 'one',
  title: '样本结果',
  snippet: '片段',
} as SearchHit;
const service: Service = {
  id: 'service',
  recipientId: 'recipient',
  endpoint: 'https://example.invalid/v1/chat/completions',
  name: '虚构服务',
  account: '甲组',
  stream: true,
  price: null,
  model: '模型',
};
const settings: Settings = {
  services: [service],
  revision: 'version',
  defaultServiceId: null,
  bindings: [],
};

test('the initial frame waits for native storage without showing sample documents', () => {
  const html = renderToStaticMarkup(<App />);
  expect(html).toContain('知行空间');
  expect(html).toContain('正在打开本机工作区');
  expect(html).not.toContain('textarea');
  expect(mocks.listen).not.toHaveBeenCalled();
});

test('search renders only the provided recent history, using text for untrusted titles', () => {
  const html = renderToStaticMarkup(
    <Search
      api={mocks.api}
      vaults={[a, b]}
      recent={[{ ...note, path: '<i>测试.md' }]}
      history={['本地检索']}
      remember={() => {}}
      dismiss={() => {}}
      refresh={async () => {}}
      openNote={() => {}}
      openSettings={() => {}}
    />,
  );
  expect(html).toContain('本地检索');
  expect(html).toContain('&lt;i&gt;测试');
  expect(html).toContain('2 个知识库');
  expect(html).not.toContain('<i>');
});

// These interaction cases also run with the optional Vitest DOM environment.
// The regular Node suite above requires no browser or optional dependencies.
if (typeof document !== 'undefined') {
  let root: Root;
  let element: HTMLDivElement;
  let requestClose: (event: { preventDefault: () => void }) => void;
  const mount = async () =>
    act(async () => {
      root.render(
        <StrictMode>
          <App />
        </StrictMode>,
      );
    });
  const get = <T extends HTMLElement = HTMLElement>(selector: string) =>
    element.querySelector<T>(selector)!;
  const button = (text: string) => {
    const target = Array.from(element.querySelectorAll('button')).find(
      (el) => el.textContent === text && !el.closest('[hidden],[inert]'),
    );
    if (!target) throw Error('Missing button ' + text);
    return target;
  };
  const click = async (target: string | HTMLElement) =>
    act(async () => {
      (typeof target === 'string' ? button(target) : target).click();
    });
  async function loaded() {
    await act(async () => {
      await vi.dynamicImportSettled();
    });
  }
  async function key(key: string, options: KeyboardEventInit = {}) {
    await act(async () => {
      (document.activeElement ?? window).dispatchEvent(
        new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...options }),
      );
    });
  }
  const input = async (selector: string, value: string) =>
    act(async () => {
      const field = get<HTMLInputElement>(selector);
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  const advance = async () =>
    act(async () => {
      await vi.advanceTimersByTimeAsync(250);
    });
  async function close() {
    const preventDefault = vi.fn();
    await act(async () => {
      requestClose({ preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledOnce();
  }
  beforeEach(() => {
    vi.useFakeTimers();
    vi.resetAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('matchMedia', () => ({
      matches: true,
      addListener: () => {},
      addEventListener: () => {},
    }));
    mocks.listen.mockImplementation(async (listener) => {
      requestClose = listener;
      return () => {};
    });
    mocks.flushChat.mockResolvedValue(true);
    mocks.flushSchedule.mockResolvedValue(true);
    mocks.prepareToClose.mockResolvedValue(true);
    Object.assign(mocks.api, {
      listVaults: vi.fn().mockResolvedValue([a, b]),
      scan: vi.fn().mockResolvedValue({ directories: [], notes: [note], skipped: [] }),
      get: vi.fn().mockResolvedValue(null),
      batches: vi.fn().mockResolvedValue([]),
      pickVault: vi.fn().mockResolvedValue(null),
      createVault: vi.fn().mockResolvedValue(b),
      search: vi.fn().mockResolvedValue([hit]),
      readNote: vi.fn().mockResolvedValue({ info: note, content: '' }),
      indexStatus: vi.fn().mockResolvedValue({ count: 1, error: null, pending: false }),
      backupState: vi.fn().mockResolvedValue(false),
    });
    Object.assign(mocks.assistant, {
      settings: vi.fn().mockResolvedValue(settings),
      saveService: vi.fn().mockResolvedValue(service),
      removeService: vi.fn().mockResolvedValue(undefined),
      cancel: vi.fn().mockResolvedValue(true),
      test: vi.fn(),
      setRouting: vi.fn().mockResolvedValue(settings),
    });
    element = document.createElement('div');
    document.body.append(element);
    root = createRoot(element);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    element.remove();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  test('native registration failure has a local retry, then renders once before indexing', async () => {
    mocks.listen.mockRejectedValueOnce(new Error('private'));
    vi.mocked(mocks.api.scan).mockReturnValue(new Promise(() => {}));
    await mount();
    expect(get('[role=alert]').textContent).not.toContain('private');
    expect(get('[data-chat]')).toBeNull();
    await click('重新连接');
    expect(get('[data-chat]').dataset.chat).toBe('all');
    expect(mocks.api.scan).toHaveBeenCalledTimes(2);
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('a timed-out startup can reconnect without a delayed list replacing it', async () => {
    let release!: (value: (typeof a)[]) => void;
    vi.mocked(mocks.api.listVaults).mockReturnValueOnce(
      new Promise((done) => {
        release = done;
      }),
    );
    await mount();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(12001);
    });
    await click('重新连接');
    await act(async () => release([]));
    await click('查找');
    expect(get<HTMLSelectElement>('select').options).toHaveLength(3);
  });
  test('retains the same workbench and conversation across schedule, scoped and new chat routes', async () => {
    await mount();
    const draft = get<HTMLTextAreaElement>('textarea');
    draft.value = '草稿';
    await click('浏览');
    const editor = get('[data-notes]');
    expect(draft.closest('[inert]')).not.toBeNull();
    await click('从甲发起');
    const chat = get('[data-chat]');
    expect(chat.dataset.chat).toBe('a');
    const nonce = chat.dataset.nonce;
    await click('日程摘要');
    await click('日程返回');
    expect(chat.dataset.nonce).toBe(nonce);
    await key('n', { ctrlKey: true });
    expect(chat.dataset.nonce).not.toBe(nonce);
    expect(chat.dataset.chat).toBe('all');
    expect(get('textarea')).toBe(draft);
    expect(draft.value).toBe('草稿');
    await click('浏览');
    expect(get('[data-notes]')).toBe(editor);
  });
  test('native cancellation keeps the current view, creation uses the chosen vault', async () => {
    await mount();
    await click('选择');
    expect(get('[data-notes]')).toBeNull();
    await click('创建');
    await input('[name=name]', '乙库');
    await click('选择存放位置');
    expect(mocks.api.createVault).toHaveBeenCalledWith('乙库');
    expect(get('[data-notes]').dataset.notes).toBe('b');
    expect(get('[data-notes]').dataset.created).toBe('true');
  });
  test('only a foreground conversation dialog owns the global shortcuts', async () => {
    await mount();
    const overlay = document.createElement('div');
    overlay.setAttribute('aria-modal', 'true');
    get('[data-chat]').append(overlay);
    await key('k', { ctrlKey: true });
    expect(get('[aria-label="全文搜索"]')).toBeNull();
    await click('浏览');
    await key('k', { ctrlKey: true });
    expect(get('[aria-label="全文搜索"]')).not.toBeNull();
  });
  test('a missing keydown composition flag and repeated shortcuts cannot reset the chat', async () => {
    await mount();
    const draft = get('textarea');
    const chat = get('[data-chat]');
    const nonce = chat.dataset.nonce;
    draft.focus();
    draft.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    await key('n', { ctrlKey: true });
    expect(chat.dataset.nonce).toBe(nonce);
    draft.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    await key('n', { ctrlKey: true, repeat: true });
    expect(chat.dataset.nonce).toBe(nonce);
    await key('n', { ctrlKey: true });
    expect(chat.dataset.nonce).not.toBe(nonce);
  });
  test('respects composition and closes just the top dialog with focus restored', async () => {
    await mount();
    await key('k', { metaKey: true, isComposing: true });
    expect(get('[role=dialog]')).toBeNull();
    await key(',', { ctrlKey: true });
    await loaded();
    const trigger = get('[aria-label="搜索所有知识库"]');
    trigger.focus();
    await click(trigger);
    expect(document.activeElement).toBe(get('[aria-label="全文搜索"]'));
    expect(trigger.closest('[inert]')).not.toBeNull();
    await key('Escape', { isComposing: true });
    expect(get('[aria-label="全文搜索"]')).not.toBeNull();
    await key('Escape');
    await advance();
    expect(document.activeElement).toBe(trigger);
    expect(get('[aria-label=设置]')).not.toBeNull();
    await key('Escape');
    expect(get('[role=dialog]')).toBeNull();
  });
  test('debounces queries, aborts stale requests and checks the version before opening', async () => {
    let late!: (value: SearchHit[]) => void;
    const search = vi.mocked(mocks.api.search);
    search.mockReturnValueOnce(
      new Promise((done) => {
        late = done;
      }),
    );
    await mount();
    await click('查找');
    const selector = '[aria-label=全文搜索]';
    await input(selector, '草');
    await input(selector, '草稿');
    expect(search).not.toHaveBeenCalled();
    await advance();
    expect(search).toHaveBeenCalledOnce();
    await input(selector, '样本');
    await advance();
    expect(search.mock.calls[0][2]?.signal?.aborted).toBe(true);
    await act(async () => late([{ ...hit, title: '旧结果' }]));
    expect(element.textContent).not.toContain('旧结果');
    vi.mocked(mocks.api.readNote).mockResolvedValueOnce({
      info: { ...note, version: 'changed' },
      content: '',
    });
    await key('Enter');
    expect(get('[role=alert]').textContent).toContain('失效');
    expect(get('[data-notes]')).toBeNull();
    await click('刷新后重查');
    await advance();
    await key('Enter');
    expect(get('[data-notes]').dataset.notes).toBe('n');
  });
  test('stops a scoped search and ignores its eventual response', async () => {
    let late!: (value: SearchHit[]) => void;
    const search = vi.mocked(mocks.api.search).mockReturnValueOnce(
      new Promise((done) => {
        late = done;
      }),
    );
    await mount();
    await key('k', { ctrlKey: true });
    const scope = get<HTMLSelectElement>('select');
    await act(async () => {
      scope.value = 'a';
      scope.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await input('[aria-label=全文搜索]', '档');
    await advance();
    expect(search.mock.calls[0][1]).toEqual(['a']);
    await click('停止');
    expect(search.mock.calls[0][2]?.signal?.aborted).toBe(true);
    await act(async () => late([hit]));
    expect(element.textContent).not.toContain(hit.title);
  });
  test('does not query a stale index before the refresh finishes', async () => {
    const search = vi.mocked(mocks.api.search).mockRejectedValueOnce({ code: 'staleNote' });
    await mount();
    await click('查找');
    await input('[aria-label=全文搜索]', '档');
    await advance();
    let complete!: () => void;
    const waiting = new Promise<void>((done) => {
      complete = done;
    });
    vi.mocked(mocks.api.listVaults).mockResolvedValueOnce([{ ...a }, { ...b }]);
    vi.mocked(mocks.api.scan).mockImplementation(async () => {
      await waiting;
      return { notes: [note], directories: [], skipped: [] };
    });
    await click('刷新后重查');
    await advance();
    expect(search).toHaveBeenCalledOnce();
    await act(async () => complete());
    await advance();
    expect(search).toHaveBeenCalledTimes(2);
  });
  test('a late version check cannot navigate away after dismissal', async () => {
    let complete!: () => void;
    const waiting = new Promise<void>((done) => {
      complete = done;
    });
    vi.mocked(mocks.api.readNote).mockImplementationOnce(async () => {
      await waiting;
      return { info: note, content: '' };
    });
    await mount();
    await click('查找');
    await input('[aria-label=全文搜索]', '档');
    await advance();
    await key('Enter');
    await key('Escape');
    await act(async () => complete());
    expect(get('[data-notes]')).toBeNull();
    expect(get('[data-chat]').dataset.active).toBe('true');
  });
  test('requires a new key for a changed receiver, clears it on failure and never renders returned error text', async () => {
    await mount();
    await click('偏好');
    await click('模型服务');
    await click('编辑');
    const password = get<HTMLInputElement>('input[type=password]');
    expect(password.value).toBe('');
    await input('input[type=password]', crypto.randomUUID());
    await input('input[type=url]', 'https://other.invalid/v1/chat/completions');
    expect(password.value).toBe('');
    expect(password.required).toBe(true);
    const marker = crypto.randomUUID();
    vi.mocked(mocks.assistant.saveService).mockRejectedValueOnce({
      code: 'credentialStore',
      message: marker,
    });
    await input('input[type=password]', marker);
    await click('保存服务');
    expect(mocks.assistant.saveService).toHaveBeenCalledWith(
      expect.objectContaining({ apiKey: marker, recipientId: 'recipient' }),
    );
    expect(password.value).toBe('');
    expect(element.innerHTML).not.toContain(marker);
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('only cancels the selected connection test and never resends automatically', async () => {
    let fail!: (reason: unknown) => void;
    const send = vi.mocked(mocks.assistant.test).mockReturnValueOnce(
      new Promise<Usage>((_, reject) => {
        fail = reject;
      }),
    );
    await mount();
    await click('偏好');
    await click('模型服务');
    await click('测试连接');
    expect(send).toHaveBeenCalledWith(expect.any(String), 'service', 'recipient');
    await click('取消测试');
    expect(mocks.assistant.cancel).toHaveBeenCalledWith(send.mock.calls[0][0]);
    await act(async () => fail({ code: 'cancelled' }));
    expect(element.textContent).toContain('已取消');
    expect(send).toHaveBeenCalledOnce();
  });
  test('removes obsolete service actions when credential cleanup fails after revocation', async () => {
    await mount();
    await click('偏好');
    await loaded();
    await click('模型服务');
    await click('删除');
    vi.mocked(mocks.assistant.removeService).mockRejectedValueOnce({ code: 'credentialStore' });
    vi.mocked(mocks.assistant.settings).mockResolvedValue({
      ...settings,
      revision: 'removed',
      services: [],
    });
    await click('确认删除');
    expect(element.textContent).toContain('系统凭据库');
    expect(element.textContent).toContain('尚未配置模型');
    expect(element.textContent).not.toContain(service.name);
    expect(
      Array.from(element.querySelectorAll('button'), (item) => item.textContent),
    ).not.toContain('测试连接');
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('saves an independent binding only on confirmation with the current revision', async () => {
    await mount();
    await click('偏好');
    await click('AI 读取范围');
    const control = get<HTMLSelectElement>('[aria-label="甲库的模型服务"]');
    await act(async () => {
      control.value = service.id;
      control.dispatchEvent(new Event('change', { bubbles: true }));
    });
    expect(mocks.assistant.setRouting).not.toHaveBeenCalled();
    await click('保存选择');
    expect(mocks.assistant.setRouting).toHaveBeenCalledWith(
      {
        defaultServiceId: null,
        bindings: [{ vaultId: a.id, mode: 'service', serviceId: service.id }],
      },
      settings.revision,
    );
  });
  test('keeps a rebuild failure visible even if the old index remains readable', async () => {
    mocks.api.rebuildIndex = vi.fn().mockRejectedValueOnce({ code: 'indexChanged' });
    mocks.assistant.usage = vi.fn().mockResolvedValue([]);
    await mount();
    await click('偏好');
    await click('AI 成本与索引');
    await click('重建索引');
    expect(get('[role=alert]').textContent).toContain('未能完成重建');
    expect(mocks.api.rebuildIndex).toHaveBeenCalledOnce();
  });
  test('backup prompts for private data and treats a native cancellation as cancellation', async () => {
    await mount();
    await click('偏好');
    await click('备份与恢复');
    expect(element.textContent).toContain('私密内容');
    await click('选择位置并备份');
    expect(element.textContent).toContain('已取消备份');
  });
  test('reviews an interrupted batch with its recovery copy and never repeats a write', async () => {
    const item = {
      id: 'item',
      vaultId: 'a',
      noteId: note.id,
      path: note.path,
      status: 'review',
      beforeVersion: 'old',
      targetVersion: 'new',
    };
    mocks.api.batches = vi.fn().mockResolvedValue([
      {
        id: 'batch',
        status: 'partial',
        items: [item, { ...item, id: 'other', status: 'completed' }],
      },
    ]);
    mocks.api.recoveryItems = vi
      .fn()
      .mockResolvedValue([{ change: { ...item, content: '计划内容' }, before: '先前内容' }]);
    mocks.api.recoveryCopy = vi.fn().mockResolvedValue('外部写入的副本');
    mocks.api.confirm = vi.fn();
    mocks.api.saveNote = vi.fn();
    await mount();
    await click('有未完成的写入，逐项核对');
    expect(element.textContent).toContain('已完成');
    await click('核对');
    expect(element.textContent).toContain('计划内容');
    expect(element.textContent).toContain('外部写入的副本');
    expect(element.textContent).toContain('磁盘内容已变化');
    await click('重新核对');
    expect(mocks.api.confirm).not.toHaveBeenCalled();
    expect(mocks.api.saveNote).not.toHaveBeenCalled();
  });
  test('optional tools use the chosen note and protect the workbench during maintenance', async () => {
    const changed = vi.fn().mockResolvedValue(null);
    await act(async () =>
      root.render(
        <App
          tools={{
            import: () => <p>导入工具</p>,
            cleanup: () => <p>清理工具</p>,
            rename: (p) => (
              <button onClick={() => void p.withSavedDrafts(() => changed(p.note))}>
                执行改名
              </button>
            ),
          }}
        />,
      ),
    );
    await click('偏好');
    await click('导入与副本');
    expect(element.textContent).toContain('导入工具');
    await click('清理无引用附件');
    expect(element.textContent).toContain('清理工具');
    await key('Escape');
    await click('浏览');
    await click('改名');
    await click('执行改名');
    expect(changed).toHaveBeenCalledWith(note);
    expect(mocks.prepareToClose).toHaveBeenCalledOnce();
    expect(mocks.cancelClose).toHaveBeenCalledOnce();
  });
  test('intercepts close synchronously, requires draft confirmation, then retains the editor on failed flush', async () => {
    await mount();
    await click('浏览');
    await click('原会话');
    mocks.hasUnsaved.mockReturnValue(true);
    mocks.prepareToClose.mockResolvedValueOnce(false);
    await close();
    await close();
    expect(mocks.prepareToClose).not.toHaveBeenCalled();
    await click('保留草稿并退出');
    expect(mocks.prepareToClose).toHaveBeenCalledOnce();
    expect(mocks.flushSchedule).toHaveBeenCalledOnce();
    expect(mocks.flushChat).toHaveBeenCalledOnce();
    expect(mocks.destroy).not.toHaveBeenCalled();
    await click('返回工作区');
    expect(get('[data-notes]').closest('[inert]')).toBeNull();
    await close();
    await click('保留草稿并退出');
    expect(mocks.destroy).toHaveBeenCalledOnce();
  });
}
