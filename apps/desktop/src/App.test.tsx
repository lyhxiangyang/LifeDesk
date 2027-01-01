// @vitest-environment jsdom
import { act, StrictMode, useImperativeHandle, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AssistantApi, LocalAgent, Service, Settings, Usage } from './assistant';
import type { DesktopApi, NoteInfo, SearchHit } from './bridge';
import type { ConversationProps } from './conversation';
import type { WorkbenchHandle, WorkbenchProps } from './workbench';
import { Search } from './shell/Search';
import App from './App';

const mocks = vi.hoisted(() => ({
  maintenance: {
    importReports: vi.fn(),
    planImport: vi.fn(),
    executeImport: vi.fn(),
    cleanupHistory: vi.fn(),
    previewImageCleanup: vi.fn(),
    confirmImageCleanup: vi.fn(),
    previewRename: vi.fn(),
    previewRenameRecovery: vi.fn(),
    confirmRename: vi.fn(),
  },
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
vi.mock('./operations', () => ({ operations: mocks.maintenance }));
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
const codex: LocalAgent = {
  id: 'codex',
  name: 'Codex',
  status: 'ready',
  account: '测试账号',
  models: ['m1', 'm2'],
  defaultModel: 'm1',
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

describe('desktop window interactions', () => {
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
  async function choose(label: string, value: string) {
    const field = [...element.querySelectorAll('label')]
      .find((el) => el.textContent?.startsWith(label))!
      .querySelector('select')!;
    await act(async () => {
      field.value = value;
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
  }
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
    mocks.maintenance.importReports.mockResolvedValue([]);
    mocks.maintenance.cleanupHistory.mockResolvedValue([]);
    Object.assign(mocks.api, {
      listVaults: vi.fn().mockResolvedValue([a, b]),
      scan: vi.fn().mockResolvedValue({ directories: [], notes: [note], skipped: [] }),
      get: vi.fn().mockResolvedValue(null),
      batches: vi.fn().mockResolvedValue([]),
      discardPreview: vi.fn().mockResolvedValue(undefined),
      confirm: vi.fn(),
      saveNote: vi.fn(),
      pickVault: vi.fn().mockResolvedValue(null),
      createVault: vi.fn().mockResolvedValue(b),
      search: vi.fn().mockResolvedValue([hit]),
      readNote: vi.fn().mockResolvedValue({ info: note, content: '' }),
      indexStatus: vi.fn().mockResolvedValue({ count: 1, error: null, pending: false }),
      backupState: vi.fn().mockResolvedValue(false),
    });
    Object.assign(mocks.assistant, {
      discover: vi.fn().mockResolvedValue([]),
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
    expect(get<HTMLInputElement>('[name=name]').placeholder).toContain('个人笔记');
    const submit = button('选择存放位置') as HTMLButtonElement;
    expect(submit.disabled).toBe(true);
    await input('[name=name]', '  　');
    expect(submit.disabled).toBe(true);
    await click(submit);
    expect(mocks.api.createVault).not.toHaveBeenCalled();
    await input('[name=name]', ' 乙库 ');
    expect(submit.disabled).toBe(false);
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
    await click('本地知识库');
    const trigger = button('新建知识库');
    trigger.focus();
    await click(trigger);
    const name = get('input[name=name]');
    expect(document.activeElement).toBe(name);
    expect(trigger.closest('[inert]')).not.toBeNull();
    await key('k', { ctrlKey: true });
    await key('n', { metaKey: true });
    await key('Escape', { isComposing: true });
    expect(document.activeElement).toBe(name);
    await key('Escape');
    await advance();
    expect(document.activeElement).toBe(trigger);
    expect(get('[aria-label=设置]')).not.toBeNull();
    await key('Escape');
    expect(get('[role=dialog]')).toBeNull();
  });
  test('settings owns its shortcuts and returns to the unchanged schedule and chat', async () => {
    await mount();
    const draft = get<HTMLTextAreaElement>('[aria-label=草稿]');
    draft.value = '保留草稿';
    const nonce = get('[data-chat]').dataset.nonce;
    await click('日程摘要');
    const trigger = button('日程返回');
    trigger.focus();
    await key(',', { metaKey: true });
    await loaded();
    const panel = get('[role=dialog][aria-label=设置]');
    expect(panel.querySelectorAll('input[type=search]')).toHaveLength(1);
    expect(panel.querySelector('header nav')).toBeNull();
    expect(
      Array.from(panel.querySelectorAll('header button'), (b) => b.getAttribute('aria-label')),
    ).toEqual(['关闭设置']);
    await click('快捷键');
    await key(',', { ctrlKey: true });
    await key('n', { metaKey: true });
    expect(panel.querySelector('h1')?.textContent).toBe('快捷键');
    await key('k', { ctrlKey: true, repeat: true });
    expect(document.activeElement).not.toBe(get('[aria-label=搜索设置]'));
    await key('k', { metaKey: true });
    expect(document.activeElement).toBe(get('[aria-label=搜索设置]'));
    expect(get('[aria-label=全文搜索]')).toBeNull();
    await click(get('[aria-label=关闭设置]'));
    await advance();
    expect(document.activeElement).toBe(trigger);
    expect(trigger.closest('[inert],[hidden]')).toBeNull();
    await click(trigger);
    expect(get('[data-chat]').dataset.nonce).toBe(nonce);
    expect(draft.value).toBe('保留草稿');
    await key('k', { ctrlKey: true });
    expect(document.activeElement).toBe(get('[aria-label=全文搜索]'));
    await key('Escape');
    expect(get('[role=dialog]')).toBeNull();
  });
  test('filters only static settings, honors IME and jumps on explicit keyboard or pointer selection', async () => {
    await mount();
    await click('偏好');
    await loaded();
    const selector = '[aria-label=搜索设置]';
    const search = get<HTMLInputElement>(selector);
    const current = () => get('[data-settings] h1').textContent;
    const result = () =>
      document.getElementById(search.getAttribute('aria-activedescendant')!)?.textContent;
    await key('k', { ctrlKey: true });
    expect(document.activeElement).toBe(search);
    for (const text of [note.path, a.name, service.name, service.account, service.endpoint]) {
      await input(selector, text);
      expect(get('[data-settings] header [role=status]').textContent).toBe('未找到相关设置');
      await key('Enter');
      expect(current()).toBe('通用');
    }
    await click(get('[aria-label=清除搜索]'));
    expect(search.value).toBe('');
    expect(document.activeElement).toBe(search);
    await act(async () => {
      search.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    await input(selector, '推强');
    await key('ArrowDown');
    await key('Enter');
    await key('Escape');
    expect(search.value).toBe('推强');
    expect(current()).toBe('通用');
    await act(async () => {
      search.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
    });
    expect(result()).toBe('模型服务 › 推理强度');
    await key('Enter', { isComposing: true });
    await key('Escape', { keyCode: 229 });
    expect(search.value).toBe('推强');
    await key('Escape');
    expect(search.value).toBe('');
    await input(selector, 'AI');
    expect(result()).toBe('AI 读取范围');
    await key('ArrowDown');
    expect(result()).toBe('模型服务');
    await key('ArrowUp');
    expect(result()).toBe('AI 读取范围');
    await key('Enter');
    expect(current()).toBe('AI 读取范围');
    expect(document.activeElement).toBe(get('[data-settings] h1'));
    await key('k', { ctrlKey: true });
    await input(selector, 'ＣＤＸ');
    expect(result()).toBe('模型服务 › Codex');
    await click(get('[role=listbox] [role=option]'));
    expect(document.activeElement).toBe(get('[data-provider=codex]'));
    await key('k', { metaKey: true });
    await input(selector, '自定义 api');
    expect(result()).toBe('模型服务 › 自定义 API');
    await key('Enter');
    expect(document.activeElement).toBe(get('[data-provider=api]'));
    expect(mocks.api.search).not.toHaveBeenCalled();
    expect(mocks.assistant.discover).toHaveBeenCalledOnce();
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('keeps the directory filter local, reveals search targets and protects a filtered draft', async () => {
    await mount();
    await click('偏好');
    await loaded();
    await click('模型服务');
    const search = '[aria-label=搜索所有提供商和账户]';
    const global = '[aria-label=搜索设置]';
    const refresh = '[aria-label=刷新提供商状态]';
    const field = get<HTMLInputElement>(search);
    field.focus();
    await input(search, service.name);
    expect(get<HTMLInputElement>(global).value).toBe('');
    expect(get('[data-provider=codex]')).toBeNull();
    expect(get('form[data-settings-draft]')).toBeNull();
    await key('Escape', { isComposing: true });
    await key('Enter', { keyCode: 229 });
    expect(field.value).toBe(service.name);
    expect(get('[data-provider=api]').getAttribute('aria-expanded')).toBe('false');
    await key('Escape');
    expect(field.value).toBe('');
    expect(document.activeElement).toBe(field);
    await input(search, service.account);
    for (const [label, id] of [
      ['GitHub Copilot', 'copilot'],
      ['OpenCode Go', 'go'],
      ['OpenCode', 'api'],
      ['Ｃｌａｕｄｅ', 'claude'],
      ['DeepSeek API', 'deepseek'],
      ['GLM Coding Plan', 'glm'],
    ]) {
      await key('k', { metaKey: true });
      await input(global, label);
      await key('Enter');
      expect(document.activeElement).toBe(get('[data-provider=' + id + ']'));
      expect(document.activeElement?.getAttribute('aria-expanded')).toBe('true');
      expect(field.value).toBe('');
    }
    field.focus();
    await input(search, service.account);
    await key('Enter');
    expect(document.activeElement).toBe(get('section[aria-label="虚构服务"]'));
    await click('编辑');
    await input('input[name=model]', '未保存模型');
    const form = get('form[data-settings-draft]');
    for (const selector of [
      search,
      refresh,
      '[data-provider=api]',
      '[aria-label="添加自定义 API"]',
    ]) {
      expect(get<HTMLButtonElement>(selector).disabled).toBe(true);
      await click(get(selector));
    }
    await key('k', { metaKey: true });
    await input(global, 'Codex');
    await key('Enter');
    expect(get('form[data-settings-draft]')).toBe(form);
    expect(form.contains(document.activeElement)).toBe(true);
    expect(get<HTMLInputElement>('input[name=model]').value).toBe('未保存模型');
    expect(mocks.assistant.discover).toHaveBeenCalledOnce();
    expect(mocks.assistant.saveService).not.toHaveBeenCalled();
    expect(mocks.api.search).not.toHaveBeenCalled();
    await click('取消');
    await click('快捷键');
    expect(get('[data-settings]').dataset.settings).toBe('shortcuts');
  });
  test('unavailable maintenance sections never appear in settings navigation or search', async () => {
    await act(async () => root.render(<App tools={{}} />));
    await click('偏好');
    await loaded();
    const categories = get<HTMLSelectElement>('[aria-label=设置分类]');
    expect(categories.options).toHaveLength(7);
    expect(get('[aria-label=设置导航]').textContent).not.toMatch(/导入|清理/);
    await key('k', { ctrlKey: true });
    for (const term of ['Obsidian', '清理', '回收站']) {
      await input('[aria-label=搜索设置]', term);
      expect(get('[data-settings] header [role=status]').textContent).toBe('未找到相关设置');
    }
    await key('Escape');
    await key('Escape');
    expect(get('[role=dialog]')).toBeNull();
  });
  test('searching within an editor preserves the form, including an explicit jump to effort', async () => {
    vi.mocked(mocks.assistant.discover!).mockResolvedValue([
      { ...codex, reasoningEfforts: { m1: ['low', 'high'] } },
    ]);
    await mount();
    await click('偏好');
    await loaded();
    await click('模型服务');
    await click(get('button[aria-label="启用 Codex"]'));
    const name = get<HTMLInputElement>('form input[name=name]');
    name.focus();
    await input('form input[name=name]', '暂存名字');
    await key('k', { ctrlKey: true });
    await input('[aria-label=搜索设置]', '暂存名字');
    expect(get('[role=listbox]')).toBeNull();
    await key('Escape');
    await key('Escape');
    expect(document.activeElement).toBe(name);
    await key('k', { metaKey: true });
    await input('[aria-label=搜索设置]', '强度');
    await key('Enter');
    expect(document.activeElement).toBe(get('select[name=effort]'));
    await click('模型服务');
    expect(get('form input[name=name]')).toBe(name);
    expect(name.value).toBe('暂存名字');
    expect(get('[role=dialog][aria-label=放弃未保存的更改]')).toBeNull();
    await click('取消');
    await click('快捷键');
    expect(get('[data-settings]').dataset.settings).toBe('shortcuts');
    expect(mocks.assistant.saveService).not.toHaveBeenCalled();
  });
  test('a changed service requires an explicit discard to navigate or close, even from search', async () => {
    await mount();
    await click('偏好');
    await loaded();
    await click('模型服务');
    await click(get('[data-provider=api]'));
    await click('编辑');
    const field = get<HTMLInputElement>('input[name=model]');
    await input('input[name=model]', 'unfinished');
    await key('k', { ctrlKey: true });
    await input('[aria-label=搜索设置]', '备份');
    await key('Enter');
    expect(document.activeElement).toBe(button('继续编辑'));
    expect(field.closest('[inert]')).not.toBeNull();
    await key('k', { metaKey: true });
    expect(document.activeElement).toBe(button('继续编辑'));
    await key('Escape');
    await advance();
    expect(get('input[name=model]')).toBe(field);
    expect(field.value).toBe('unfinished');
    expect(field.form?.contains(document.activeElement)).toBe(true);
    await click(get('[aria-label=关闭设置]'));
    await click('继续编辑');
    expect(field.closest('[inert]')).toBeNull();
    const mobile = get<HTMLSelectElement>('[aria-label=设置分类]');
    await act(async () => {
      mobile.value = 'scope';
      mobile.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await click('放弃更改');
    expect(get('[data-settings]').dataset.settings).toBe('scope');
    expect(mocks.assistant.saveService).not.toHaveBeenCalled();
    await click('模型服务');
    await click(get('button[aria-label="添加自定义 API"]'));
    await click('备份与恢复');
    expect(get('[data-settings]').dataset.settings).toBe('backup');
  });
  test.each(['saveService', 'removeService', 'test', 'setRouting'] as const)(
    'keeps settings mounted through a pending %s and unlocks after failure',
    async (method) => {
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.mocked(mocks.assistant[method]).mockImplementationOnce(async () => {
        await pending;
        throw { code: 'offline' };
      });
      await mount();
      await click('偏好');
      await loaded();
      await click('模型服务');
      if (method !== 'setRouting') await click(get('[data-provider=api]'));
      if (method === 'saveService') {
        await click('编辑');
        await click('保存服务');
      } else if (method === 'removeService') {
        await click('删除');
        await key('Escape');
        expect(get('[data-settings]')).not.toBeNull();
        await click('删除');
        await click('确认删除');
      } else if (method === 'setRouting') {
        const select = get<HTMLSelectElement>('[aria-label=全局默认的模型服务]');
        await act(async () => {
          select.value = service.id;
          select.dispatchEvent(new Event('change', { bubbles: true }));
        });
        await click('保存选择');
      } else {
        await click('测试连接');
        expect(button('取消测试').disabled).toBe(false);
      }
      expect(mocks.assistant[method]).toHaveBeenCalledOnce();
      const close = get<HTMLButtonElement>('[aria-label=关闭设置]');
      const search = get<HTMLInputElement>('[aria-label=搜索设置]');
      const category = get<HTMLSelectElement>('[aria-label=设置分类]');
      expect([close.disabled, search.disabled, category.disabled]).toEqual([true, true, true]);
      expect(get<HTMLInputElement>('[aria-label=搜索所有提供商和账户]').disabled).toBe(true);
      expect(get<HTMLButtonElement>('[aria-label=刷新提供商状态]').disabled).toBe(true);
      expect(get<HTMLButtonElement>('[data-provider=api]').disabled).toBe(true);
      const heading = get('[data-settings] h1');
      heading.focus();
      await key('k', { metaKey: true });
      await key(',', { ctrlKey: true });
      await key('n', { metaKey: true });
      expect(document.activeElement).toBe(heading);
      await key('Escape');
      await click(get('[role=dialog][aria-label=设置]').parentElement!);
      await click(close);
      await click(get('[aria-label=快捷键]'));
      expect(get('[data-settings]').dataset.settings).toBe('services');
      await act(async () => finish());
      expect([close.disabled, search.disabled, category.disabled]).toEqual([false, false, false]);
      await key('k', { ctrlKey: true });
      expect(document.activeElement).toBe(search);
      await click('快捷键');
      expect(get('[data-settings]').dataset.settings).toBe('shortcuts');
    },
  );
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
  test('checks assistants only on demand, enables only a detected account and never tests on save', async () => {
    const discover = vi.mocked(mocks.assistant.discover!);
    discover
      .mockResolvedValueOnce([
        { ...codex, status: 'signedOut', account: '' },
        { ...codex, name: '其他助手', id: 'other', status: 'unsupported' },
      ])
      .mockResolvedValue([codex]);
    await mount();
    await click('偏好');
    await loaded();
    expect(discover).not.toHaveBeenCalled();
    await click('模型服务');
    expect(get('[data-provider=codex]').textContent).toContain('未登录');
    await click(get('[data-provider=codex]'));
    expect(element.textContent).toContain('并非本地离线推理');
    expect(element.textContent).toContain('尚未登录');
    expect(element.textContent).toContain('其他助手，当前版本暂不支持');
    expect(get<HTMLButtonElement>('button[aria-label="启用 Codex"]').disabled).toBe(true);
    await click(get('[aria-label=刷新提供商状态]'));
    await click(get('button[aria-label="启用 Codex"]'));
    expect(get('input[type=password]')).toBeNull();
    expect(element.textContent).toContain('助手默认');
    await choose('可用模型', '');
    await input('input[name=model]', '../other');
    await click('保存服务');
    expect(mocks.assistant.saveService).not.toHaveBeenCalled();
    await input('input[name=model]', 'm3');
    await click('保存服务');
    expect(mocks.assistant.saveService).toHaveBeenCalledExactlyOnceWith({
      name: 'Codex',
      account: codex.account,
      model: 'm3',
      endpoint: 'assistant://codex',
      stream: false,
      price: null,
      apiKey: null,
      id: null,
      recipientId: null,
    });
    expect(mocks.assistant.test).not.toHaveBeenCalled();
    expect(mocks.assistant.setRouting).not.toHaveBeenCalled();
  });
  test('checks Codex on every settings entry and manual refresh, describing the supported CLI on incompatibility', async () => {
    const discover = vi.mocked(mocks.assistant.discover!).mockResolvedValue([codex]);
    const local = {
      ...service,
      endpoint: 'assistant://codex',
      account: codex.account,
      stream: false,
    };
    vi.mocked(mocks.assistant.settings).mockResolvedValue({ ...settings, services: [local] });
    await mount();
    await click('偏好');
    await loaded();
    await click('模型服务');
    expect(discover).toHaveBeenCalledOnce();
    await click(get('[aria-label=刷新提供商状态]'));
    expect(discover).toHaveBeenCalledTimes(2);
    await click('AI 读取范围');
    discover.mockResolvedValueOnce([{ ...codex, status: 'unsupported', account: '' }]);
    await click('模型服务');
    expect(discover).toHaveBeenCalledTimes(3);
    await click(get('[data-provider=codex]'));
    expect(element.textContent).toContain('此 Mac 体验版支持 Codex CLI 0.179.0 的 ChatGPT 登录');
    expect(element.textContent).not.toMatch(/请更新|请升级|已登录/);
    expect(button('测试连接').disabled).toBe(true);
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('only manually tests a matching Codex account, requiring renewed confirmation after an account change', async () => {
    const discover = vi.mocked(mocks.assistant.discover!).mockResolvedValue([codex]);
    const local = {
      ...service,
      name: 'Codex',
      endpoint: 'assistant://codex',
      account: codex.account,
      model: 'default',
      stream: false,
    };
    vi.mocked(mocks.assistant.settings).mockResolvedValue({ ...settings, services: [local] });
    vi.mocked(mocks.assistant.test).mockRejectedValueOnce({
      code: 'assistantSignedOut',
      message: 'private',
    });
    await mount();
    await click('偏好');
    await click('模型服务');
    await click(get('[data-provider=codex]'));
    await click('测试连接');
    expect(mocks.assistant.test).toHaveBeenCalledWith(
      expect.any(String),
      local.id,
      local.recipientId,
    );
    expect(element.textContent).toContain('Codex 未登录');
    expect(element.textContent).not.toContain('private');
    discover.mockResolvedValue([{ ...codex, account: '另一账号' }]);
    await click(get('[aria-label=刷新提供商状态]'));
    expect(button('测试连接').disabled).toBe(true);
    await click('重新确认账号');
    expect(element.textContent).toContain('保存新账号后需要重新授权');
    await click('保存服务');
    expect(mocks.assistant.saveService).toHaveBeenCalledExactlyOnceWith({
      ...local,
      account: '另一账号',
      apiKey: null,
    });
    expect(mocks.assistant.setRouting).not.toHaveBeenCalled();
    expect(mocks.assistant.test).toHaveBeenCalledOnce();
  });
  test('expands an editable OpenCode preset before saving and drops a key whenever its destination changes', async () => {
    await mount();
    await click('偏好');
    await click('模型服务');
    await click(get('button[aria-label="添加自定义 API"]'));
    await choose('服务预设', 'OpenCode');
    const url = get<HTMLInputElement>('input[type=url]');
    const password = get<HTMLInputElement>('input[type=password]');
    const marker = crypto.randomUUID();
    expect(url.value).toBe('https://opencode.ai/inference/openai/v1');
    await input('input[name=model]', 'my-model');
    await input('input[type=password]', marker);
    await choose('地址类型', 'full');
    expect(password.value).toBe('');
    expect(url.value).toBe('https://opencode.ai/inference/openai/v1/chat/completions');
    await input('input[type=url]', 'assistant://codex');
    await input('input[name=account]', '我的组织');
    await input('input[type=password]', marker);
    await click('保存服务');
    expect(mocks.assistant.saveService).not.toHaveBeenCalled();
    await choose('地址类型', 'base');
    await input('input[type=url]', 'https://proxy.invalid/compat/v1/');
    expect(password.value).toBe('');
    expect(element.textContent).toContain('https://proxy.invalid/compat/v1/chat/completions');
    await input('input[type=password]', marker);
    await click('保存服务');
    expect(mocks.assistant.saveService).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'OpenCode',
        model: 'my-model',
        account: '我的组织',
        endpoint: 'https://proxy.invalid/compat/v1/chat/completions',
        apiKey: marker,
      }),
    );
    expect(element.innerHTML).not.toContain(marker);
    expect(mocks.assistant.test).not.toHaveBeenCalled();
  });
  test('retains a saved key when only the model changed', async () => {
    await mount();
    await click('偏好');
    await click('模型服务');
    await click(get('[data-provider=api]'));
    await click('编辑');
    await input('input[name=model]', 'new-model');
    await click('保存服务');
    expect(mocks.assistant.saveService).toHaveBeenCalledExactlyOnceWith({
      ...service,
      model: 'new-model',
      apiKey: null,
    });
  });
  test('requires a new key for a changed receiver, clears it on failure and never renders returned error text', async () => {
    await mount();
    await click('偏好');
    await click('模型服务');
    await click(get('[data-provider=api]'));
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
    await click(get('[data-provider=api]'));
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
    await click(get('[data-provider=api]'));
    await click('删除');
    vi.mocked(mocks.assistant.removeService).mockRejectedValueOnce({ code: 'credentialStore' });
    vi.mocked(mocks.assistant.settings).mockResolvedValue({
      ...settings,
      revision: 'removed',
      services: [],
    });
    await click('确认删除');
    expect(element.textContent).toContain('系统凭据库');
    expect(get('[data-provider=api]').textContent).not.toContain('已配置');
    expect(get('[aria-label="管理 更多提供商"]')).toBeNull();
    await click(get('[data-provider=api]'));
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
  test('first use offers a lazy copy flow that survives navigation, Escape, close and failed refresh', async () => {
    const ops = mocks.maintenance;
    const report = {
      summary: {
        notes: 1,
        skipped: 0,
        sourceFiles: 1,
        copiedFiles: 1,
        convertedLinks: 0,
        sourceBytes: 7,
        requiredBytes: 8,
        availableBytes: 80,
      },
      diagnostics: [],
    };
    vi.mocked(mocks.api.listVaults).mockResolvedValueOnce([]).mockResolvedValue([b]);
    ops.planImport.mockResolvedValue({
      id: 'plan',
      sourceName: '原库',
      folderName: b.name,
      destination: b.root,
      report,
    });
    let publish!: () => void;
    ops.executeImport.mockImplementation(
      () =>
        new Promise((resolve) => {
          publish = () =>
            resolve({
              vault: b,
              destination: b.root,
              report,
              warnings: ['未能完成图片登记，图片已保留在副本中。', 'internal warning'],
            });
        }),
    );
    await mount();
    expect(ops.importReports).not.toHaveBeenCalled();
    await click('导入 Obsidian 副本，保留原库不变');
    await loaded();
    await input('[data-focus]', b.name);
    await click('选择目录并预检');
    expect(ops.executeImport).not.toHaveBeenCalled();
    await click('确认导入副本');
    await key('Escape');
    await key('k', { ctrlKey: true });
    await key('n', { ctrlKey: true });
    await click(get('[aria-label=清理无引用附件]'));
    expect(get<HTMLButtonElement>('[aria-label=关闭设置]').disabled).toBe(true);
    expect(ops.cleanupHistory).not.toHaveBeenCalled();
    await close();
    expect(mocks.destroy).not.toHaveBeenCalled();
    await click('继续使用');
    expect(ops.executeImport.mock.calls[0][1].signal.aborted).toBe(false);
    vi.mocked(mocks.api.scan).mockRejectedValueOnce(new Error('internal'));
    await act(async () => publish());
    expect(element.textContent).toContain('图片已保留在副本中');
    expect(element.textContent).toContain('未登记的图片不会纳入清理');
    expect(element.textContent).toContain('列表尚未刷新');
    expect(element.textContent).not.toContain('internal');
    await click('打开知识库');
    await loaded();
    expect(get('[data-notes]').dataset.notes).toBe(b.id);
    expect(ops.executeImport).toHaveBeenCalledOnce();
  });

  test('an image cleanup keeps its review through a close request and only retries a failed refresh', async () => {
    const ops = mocks.maintenance;
    vi.mocked(mocks.api.listVaults).mockResolvedValue([a]);
    const image = { path: '图片/样本.png', bytes: 24, origin: 'paste' };
    const preview = {
      id: 'scan',
      version: 'one',
      vaultId: a.id,
      candidates: [image],
      retained: [],
      blockers: [],
    };
    ops.previewImageCleanup
      .mockResolvedValueOnce(preview)
      .mockResolvedValue({ ...preview, id: 'check' });
    let release!: () => void;
    ops.confirmImageCleanup.mockImplementation(
      () =>
        new Promise((resolve) => {
          release = () =>
            resolve({
              id: 'clean',
              vaultId: a.id,
              items: [
                {
                  path: image.path,
                  status: 'retained',
                  error: { code: 'new', message: 'internal issue' },
                },
              ],
            });
        }),
    );
    await mount();
    await click('偏好');
    await loaded();
    await click('清理无引用附件');
    await loaded();
    await advance();
    await click(get('input[type=checkbox]'));
    await click('移入回收站（1）');
    await key('Escape');
    await close();
    await click('继续使用');
    vi.mocked(mocks.api.scan).mockRejectedValueOnce(new Error('internal'));
    await act(async () => release());
    expect(element.textContent).toContain('已保留');
    expect(element.textContent).toContain('未能核实本次操作的结果');
    expect(element.textContent).not.toContain('internal');
    await click('刷新目录');
    expect(ops.confirmImageCleanup).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ previewId: 'scan', selected: [image.path] }),
    );
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  test('recovery uses only the original rename, keeps the window during refresh and returns to recovery', async () => {
    const ops = mocks.maintenance;
    const item = {
      id: 'one',
      vaultId: note.vaultId,
      noteId: note.id,
      path: '新名.md',
      beforeVersion: 'one',
      targetVersion: 'one',
      status: 'pending',
    };
    const previous = { id: 'before', status: 'partial', previewId: 'rename-before', items: [item] };
    mocks.api.batches = vi.fn().mockResolvedValue([previous]);
    mocks.api.recoveryItems = vi.fn().mockResolvedValue([{ change: item, before: '正文' }]);
    ops.previewRenameRecovery.mockResolvedValue({
      id: 'rename-review',
      version: 'fresh',
      vaultId: note.vaultId,
      noteId: note.id,
      oldPath: note.path,
      newPath: item.path,
      items: [{ ...item, path: note.path, changes: 0, draft: false, before: '', after: '' }],
      blockers: [],
    });
    ops.confirmRename.mockResolvedValue({
      ...previous,
      id: 'fixed',
      previewId: 'rename-review',
      status: 'completed',
      items: [{ ...item, status: 'completed' }],
    });
    await mount();
    await click('有未完成的写入，逐项核对');
    await loaded();
    await click('重新核对改名');
    await loaded();
    expect(ops.previewRenameRecovery).not.toHaveBeenCalled();
    await click('核对未完成项');
    expect(ops.previewRenameRecovery).toHaveBeenCalledExactlyOnceWith('before');
    expect(ops.confirmRename).not.toHaveBeenCalled();
    let rejectScan!: () => void;
    vi.mocked(mocks.api.scan).mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectScan = () => reject(new Error('internal'));
        }),
    );
    await click('确认改名');
    await key('Escape');
    await close();
    await click('继续使用');
    await act(async () => rejectScan());
    expect(element.textContent).toContain('目录刷新失败');
    expect(element.textContent).not.toContain('核对中断的改名');
    vi.mocked(mocks.api.recoveryItems).mockResolvedValue([]);
    await click('刷新目录');
    expect(element.textContent).toContain('没有待核对的批次');
    expect(ops.confirmRename).toHaveBeenCalledExactlyOnceWith(
      'rename-review',
      'fresh',
      expect.any(String),
    );
    expect(ops.previewRename).not.toHaveBeenCalled();
    expect(mocks.api.saveNote).not.toHaveBeenCalled();
    expect(mocks.api.confirm).not.toHaveBeenCalled();
    expect(mocks.destroy).not.toHaveBeenCalled();
  });

  test('recents reject a moved file even at the same version and require fresh catalog data', async () => {
    mocks.api.get = vi.fn().mockResolvedValue([{ vaultId: note.vaultId, id: note.id }]);
    const fresh = { ...note, path: '改名.md' };
    vi.mocked(mocks.api.readNote).mockResolvedValue({ info: fresh, content: '' });
    await mount();
    await click('查找');
    await click(get('[title="样本.md"]'));
    expect(element.textContent).toContain('旧结果已失效');
    expect(get('[data-notes]')).toBeNull();
    vi.mocked(mocks.api.scan).mockResolvedValue({ notes: [fresh], directories: [], skipped: [] });
    await click('刷新后重查');
    await click(get('[title="改名.md"]'));
    await loaded();
    expect(get('[data-notes]').dataset.notes).toBe(note.id);
    expect(mocks.api.search).not.toHaveBeenCalled();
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
});
