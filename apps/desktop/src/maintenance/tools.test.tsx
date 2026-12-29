import { act, StrictMode, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import type { DesktopApi, NoteInfo } from '../bridge';
import {
  operations,
  type CleanupPreview,
  type ImportPreview,
  type ImportResult,
} from '../operations';
import type { ToolProps } from '../shell/extensions';
import { maintenanceTools, ImportTool, CleanupTool, RenameTool } from './index';

vi.mock('../operations', () => ({
  operations: {
    planImport: vi.fn(),
    executeImport: vi.fn(),
    discardImport: vi.fn(),
    importReports: vi.fn(),
    previewImageCleanup: vi.fn(),
    confirmImageCleanup: vi.fn(),
    cleanupHistory: vi.fn(),
    restoreInterruptedImage: vi.fn(),
    previewRename: vi.fn(),
    previewRenameRecovery: vi.fn(),
    confirmRename: vi.fn(),
  },
}));

test('the shell receives all three independent tool slots', () => {
  expect(maintenanceTools).toEqual({
    import: ImportTool,
    cleanup: CleanupTool,
    rename: RenameTool,
  });
});

// Run these mount and keyboard cases with Vitest's optional --environment jsdom.
if (typeof document !== 'undefined') {
  const actions = vi.mocked(operations);
  const vault = { id: 'v', name: '种植', root: '春/种植' };
  const note: NoteInfo = {
    id: 'a',
    path: '芽.md',
    vaultId: vault.id,
    version: '1',
    readOnly: false,
  };
  const plan: ImportPreview = {
    id: 'native',
    sourceName: '春',
    folderName: '副本',
    destination: '目录/副本',
    report: {
      summary: {
        notes: 1,
        skipped: 1,
        sourceFiles: 1,
        copiedFiles: 0,
        convertedLinks: 0,
        sourceBytes: 120,
        requiredBytes: 2048,
        availableBytes: 4096,
      },
      diagnostics: [
        { reason: 'private', path: '.trash', range: null },
        { reason: 'encoding', path: '芽.md', range: null },
      ],
    },
  };
  const files: CleanupPreview = {
    id: 'scan',
    version: 'seen',
    vaultId: vault.id,
    blockers: [],
    retained: [],
    candidates: [{ origin: 'paste', path: 'attachments/种子.png', bytes: 1024 }],
  };
  let root: Root;
  let node: HTMLDivElement;
  let props: ToolProps;
  const calls: string[] = [];
  beforeEach(() => {
    vi.resetAllMocks();
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    node = document.createElement('div');
    document.body.append(node);
    root = createRoot(node);
    calls.length = 0;
    props = {
      api: {
        discardPreview: vi.fn(async () => {}),
        batches: vi.fn(async () => []),
        pickVault: vi.fn(async () => null),
      } as Partial<DesktopApi> as DesktopApi,
      vaults: [vault],
      catalogs: {},
      hasUnsaved: () => false,
      close: vi.fn(),
      updated: vi.fn(),
      onBrowse: vi.fn(),
      openNote: vi.fn(),
      refresh: vi.fn(async () => {}),
      run: async (task) => {
        calls.push('run');
        return task();
      },
      withSavedDrafts: async (task) => {
        calls.push('drafts');
        return task();
      },
    };
    actions.importReports.mockResolvedValue([]);
    actions.planImport.mockResolvedValue(plan);
    actions.discardImport.mockResolvedValue();
    actions.cleanupHistory.mockResolvedValue([]);
    actions.previewImageCleanup.mockResolvedValue(files);
  });
  afterEach(async () => {
    await act(async () => root.unmount());
    node.remove();
    vi.unstubAllGlobals();
  });

  const mount = async (content: ReactNode) =>
    act(async () => root.render(<StrictMode>{content}</StrictMode>));
  function button(label: string) {
    const item = Array.from(node.querySelectorAll('button')).find((b) =>
      b.textContent?.includes(label),
    );
    if (!item) throw new Error('Missing button ' + label);
    return item;
  }
  const click = async (label: string) => act(async () => button(label).click());
  const input = () => node.querySelector('input')!;
  async function enter(value: string) {
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        input(),
        value,
      );
      input().dispatchEvent(new Event('input', { bubbles: true }));
    });
  }
  const escape = async () =>
    act(async () => {
      document.activeElement?.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }),
      );
    });

  test('preview filters, Escape, and focus restoration preserve the proposed name', async () => {
    await mount(<ImportTool {...props} />);
    await enter('副本');
    await click('选择目录并预检');
    expect(node.querySelector('table')?.textContent).toContain('芽.md');
    await click('跳过的项目');
    expect(node.querySelector('table')?.textContent).toContain('.trash');
    await escape();
    expect(actions.discardImport).toHaveBeenCalledExactlyOnceWith(plan.id);
    expect(document.activeElement).toBe(input());
    expect(input().value).toBe('副本');
    expect(actions.executeImport).not.toHaveBeenCalled();
  });

  test('rapid submit and late cancellation produce one saved report, including after reopening', async () => {
    const saved: ImportResult = {
      vault: null,
      report: plan.report,
      destination: plan.destination,
      warnings: ['未能注册'],
    };
    actions.executeImport.mockImplementation(
      (_id, options) =>
        new Promise((resolve) => {
          options?.signal?.addEventListener('abort', () => resolve(saved));
        }),
    );
    await mount(<ImportTool {...props} />);
    await enter('副本');
    await click('选择目录并预检');
    await act(async () => {
      const submit = button('确认导入副本');
      submit.click();
      submit.click();
    });
    await escape();
    expect(actions.executeImport.mock.calls[0][1]?.signal?.aborted).toBe(false);
    await click('取消');
    expect(actions.executeImport).toHaveBeenCalledTimes(1);
    expect(calls).toEqual(['run', 'run']);
    expect(node.textContent).toContain('无需重复导入');
    expect(props.refresh).not.toHaveBeenCalled();
    actions.importReports.mockResolvedValue([saved]);
    await mount(null);
    await mount(<ImportTool {...props} />);
    await click(plan.destination);
    await click('打开已有副本');
    expect(props.api.pickVault).toHaveBeenCalledOnce();
    expect(props.onBrowse).not.toHaveBeenCalled();
    vi.mocked(props.api.pickVault).mockResolvedValueOnce(vault);
    await click('打开已有副本');
    expect(node.textContent).toContain('副本位置不一致');
    expect(props.onBrowse).not.toHaveBeenCalled();
    vi.mocked(props.api.pickVault).mockResolvedValueOnce({
      ...vault,
      id: 'copy',
      root: plan.destination,
    });
    await click('打开已有副本');
    expect(props.onBrowse).toHaveBeenCalledExactlyOnceWith('copy');
    expect(actions.executeImport).toHaveBeenCalledTimes(1);
  });

  test('leaving settings while planning aborts the picker and releases a late token', async () => {
    let finish!: (preview: ImportPreview) => void;
    actions.planImport.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await mount(<ImportTool {...props} />);
    await enter('副本');
    await click('选择目录并预检');
    await mount(null);
    expect(actions.planImport.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => finish(plan));
    expect(actions.discardImport).toHaveBeenCalledExactlyOnceWith(plan.id);
    expect(actions.executeImport).not.toHaveBeenCalled();
  });

  test('new references clear selection and require an explicit new review', async () => {
    await mount(<CleanupTool {...props} />);
    expect(button('移入回收站').disabled).toBe(true);
    await act(async () => input().click());
    actions.previewImageCleanup.mockResolvedValueOnce({ ...files, id: 'new', candidates: [] });
    await click('移入回收站');
    expect(node.textContent).toContain('本次未移入回收站');
    expect(actions.confirmImageCleanup).not.toHaveBeenCalled();
    await click('重新检查');
    expect(input().checked).toBe(false);
    expect(calls).toEqual(['drafts', 'drafts', 'drafts']);
  });

  test('a library switch or cancellation cannot reuse even identical candidate paths', async () => {
    const vaults = [vault, { ...vault, id: 'other', root: '秋/种植' }];
    actions.previewImageCleanup.mockImplementation(async (vaultId) => ({
      ...files,
      id: vaultId,
      vaultId,
    }));
    await mount(<CleanupTool {...props} vaults={vaults} />);
    const select = node.querySelector('select')!;
    const choose = async (id: string) =>
      act(async () => {
        const current = node.querySelector('select')!;
        current.value = id;
        current.dispatchEvent(new Event('change', { bubbles: true }));
      });
    expect(select.value).toBe('');
    await choose('v');
    await act(async () => input().click());
    await choose('other');
    expect(props.api.discardPreview).toHaveBeenCalledWith('v');
    expect(input().checked).toBe(false);
    await escape();
    expect(props.close).toHaveBeenCalled();
    expect(props.api.discardPreview).toHaveBeenCalledWith('other');
    expect(actions.confirmImageCleanup).not.toHaveBeenCalled();
  });

  test('reopening a cleanup only restores after reviewing an interrupted path', async () => {
    actions.cleanupHistory.mockResolvedValue([
      {
        id: 'pending',
        vaultId: 'v',
        operationId: 'op',
        items: [{ path: '图.png', status: 'review', error: null, recycleName: 'held.png' }],
      },
    ]);
    await mount(<CleanupTool {...props} />);
    await click('核对中断项');
    await escape();
    expect(actions.restoreInterruptedImage).not.toHaveBeenCalled();
    await click('核对中断项');
    await click('确认恢复原位');
    expect(actions.restoreInterruptedImage).toHaveBeenCalledExactlyOnceWith('pending', '图.png');
    expect(node.textContent).toContain('图片已恢复原位');
  });

  test('refreshing a stale file obtains a new impact list without applying it', async () => {
    const fresh = {
      vaultId: 'v',
      noteId: note.id,
      id: 'rename-next',
      version: 'p2',
      oldPath: note.path,
      newPath: '苗.md',
      blockers: [],
      items: [
        { path: note.path, noteId: note.id, draft: false, changes: 0, before: '', after: '' },
      ],
    };
    actions.previewRename
      .mockResolvedValueOnce({
        ...fresh,
        id: 'rename-old',
        version: 'p1',
        blockers: [{ path: note.path, error: { code: 'conflict', message: '文件有变化' } }],
      })
      .mockResolvedValueOnce(fresh);
    await mount(<RenameTool {...props} note={note} />);
    await enter('苗');
    await click('查看影响');
    expect(node.textContent).not.toContain('确认改名');
    await click('刷新并核对');
    expect(props.refresh).toHaveBeenCalledExactlyOnceWith(vault.id);
    expect(props.api.discardPreview).toHaveBeenCalledExactlyOnceWith('rename-old');
    expect(node.textContent).toContain('确认改名');
    expect(actions.confirmRename).not.toHaveBeenCalled();
    await escape();
    expect(props.api.discardPreview).toHaveBeenLastCalledWith(fresh.id);
  });

  test('a new draft preserves the entered name, and retrying a failed refresh only refreshes', async () => {
    let dirty = false;
    props.hasUnsaved = () => dirty;
    actions.previewRename.mockResolvedValue({
      vaultId: 'v',
      noteId: note.id,
      id: 'rename-p',
      version: 'p1',
      oldPath: note.path,
      newPath: '苗.md',
      blockers: [],
      items: [
        { path: note.path, noteId: note.id, draft: false, changes: 0, before: '', after: '' },
      ],
    });
    actions.confirmRename.mockResolvedValue({
      id: 'batch',
      status: 'completed',
      previewId: 'rename-p',
      version: 'p1',
      operationId: 'op',
      items: [],
    });
    vi.mocked(props.refresh).mockRejectedValueOnce(new Error());
    await mount(<RenameTool {...props} note={note} />);
    expect(input().selectionEnd).toBe(1);
    await enter('苗');
    await click('查看影响');
    dirty = true;
    await click('确认改名');
    expect(actions.confirmRename).not.toHaveBeenCalled();
    expect(input().value).toBe('苗');
    dirty = false;
    await click('查看影响');
    await click('确认改名');
    expect(node.textContent).toContain('目录刷新失败');
    await click('刷新目录');
    expect(actions.confirmRename).toHaveBeenCalledOnce();
    expect(props.close).toHaveBeenCalledOnce();
    expect(props.refresh).toHaveBeenCalledTimes(2);
  });
}
