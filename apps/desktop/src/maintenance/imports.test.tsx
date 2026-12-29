import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, test, vi } from 'vitest';
import { operations, type ImportPreview, type ImportResult } from '../operations';
import { planCopy, publishCopy } from './imports';
import { diagnosticReason, ImportDetails, isSkipped } from './ImportDetails';
import { ImportFailure } from './ImportTool';
import { failure } from './common';

vi.mock('../operations', () => ({
  operations: { planImport: vi.fn(), executeImport: vi.fn(), discardImport: vi.fn() },
}));

const preview: ImportPreview = {
  id: 'opaque-token',
  sourceName: '手册',
  folderName: '新手册',
  destination: '资料/新手册',
  report: {
    summary: {
      sourceFiles: 3,
      copiedFiles: 0,
      notes: 2,
      skipped: 1,
      convertedLinks: 1,
      sourceBytes: 2048,
      requiredBytes: 4096,
      availableBytes: 65536,
    },
    diagnostics: [
      { reason: 'private', path: '.cache', range: null },
      {
        reason: 'missing',
        path: '索引.md',
        range: { start: 12, end: 46, startUtf16: 4, endUtf16: 16 },
      },
    ],
  },
};
const imported: ImportResult = {
  destination: preview.destination,
  vault: { id: 'v2', name: preview.folderName, root: preview.destination },
  report: { ...preview.report, summary: { ...preview.report.summary, copiedFiles: 3 } },
  warnings: [],
};
const api = vi.mocked(operations);
const run = async <T,>(task: () => Promise<T>) => task();
const refresh = vi.fn(async () => {});

beforeEach(() => vi.resetAllMocks());

test.each(['', '..', '../目录', '目录/内层', '目录\\内层', ' 名称', '名称.'])(
  'invalid copy name %j never reaches a picker',
  async (name) => {
    await expect(planCopy(run, name, {})).rejects.toThrow();
    expect(api.planImport).not.toHaveBeenCalled();
  },
);

test('choosing both directories produces a read-only preview, not an import', async () => {
  api.planImport.mockResolvedValue(preview);
  const signal = new AbortController().signal;
  const result = await planCopy(run, '新手册', { signal });
  expect(result).toBe(preview);
  expect(api.planImport).toHaveBeenCalledWith('新手册', { signal });
  expect(api.executeImport).not.toHaveBeenCalled();
  const markup = renderToStaticMarkup(<ImportDetails result={preview} />);
  expect(markup).toContain('待核对 1');
  expect(markup).toContain('跳过的项目 1');
  expect(markup).toContain('第 5–16 位');
  expect(markup).not.toContain('.cache');
  expect(markup).not.toContain('已复制');
});

test('picker cancellation creates no plan, late scan completion releases its plan', async () => {
  api.planImport.mockResolvedValueOnce(null);
  await expect(planCopy(run, '副本', {})).resolves.toBeNull();
  expect(api.discardImport).not.toHaveBeenCalled();
  const controller = new AbortController();
  api.planImport.mockImplementationOnce(async () => {
    controller.abort();
    return preview;
  });
  await expect(planCopy(run, '副本', { signal: controller.signal })).resolves.toBeNull();
  expect(api.discardImport).toHaveBeenCalledWith(preview.id);
  expect(api.executeImport).not.toHaveBeenCalled();
});

test('commit sends the opaque token and cancellation cannot undo a successful publish', async () => {
  const controller = new AbortController();
  const options = { signal: controller.signal };
  api.executeImport.mockImplementation(async () => {
    controller.abort();
    return imported;
  });
  const result = await publishCopy({ run, refresh }, preview.id, options);
  expect(api.executeImport).toHaveBeenCalledWith(preview.id, options);
  expect(refresh).toHaveBeenCalledExactlyOnceWith(undefined, imported.vault);
  expect(result).toBe(imported);
  expect(renderToStaticMarkup(<ImportDetails result={result} />)).toContain('已复制 3 个文件');
});

test('an unregistered copy keeps its actual location and requires no second copy', async () => {
  const saved = { ...imported, vault: null, warnings: ['请手动打开完整副本'] };
  api.executeImport.mockResolvedValue(saved);
  await expect(publishCopy({ run, refresh }, preview.id, {})).resolves.toEqual(saved);
  expect(refresh).not.toHaveBeenCalled();
  expect(api.executeImport).toHaveBeenCalledTimes(1);
  expect(api.planImport).not.toHaveBeenCalled();
});

test('catalog failure after completion stays a report warning', async () => {
  api.executeImport.mockResolvedValue(imported);
  refresh.mockRejectedValueOnce(new Error());
  const result = await publishCopy({ run, refresh }, preview.id, {});
  expect(result.vault).toEqual(imported.vault);
  expect(result.warnings[0]).toContain('列表尚未刷新');
  expect(api.executeImport).toHaveBeenCalledTimes(1);
});

test.each(['cancelled', 'sourceChanged', 'verificationFailed'])(
  'interrupted %s copy is never registered or reused',
  async (code) => {
    const issue = { code, message: '未能完成导入', path: '图示.md', partialDir: '.held' };
    api.executeImport.mockRejectedValue(issue);
    await expect(publishCopy({ run, refresh }, preview.id, {})).rejects.toBe(issue);
    expect(api.executeImport).toHaveBeenCalledTimes(1);
    expect(refresh).not.toHaveBeenCalled();
    const markup = renderToStaticMarkup(<ImportFailure issue={failure(issue)} />);
    expect(markup).toContain('.held');
    expect(markup).toContain('图示.md');
    expect(markup).toContain(code === 'cancelled' ? '已取消导入' : '未能完成导入');
  },
);

test('the report separates skipped entries from copied files and link issues', () => {
  const skip = ['private', 'link', 'special', 'outsideRoot', 'invalidName'];
  for (const reason of [
    ...skip,
    'encoding',
    'tooLarge',
    'invalidImage',
    'ambiguous',
    'missing',
    'fragment',
    'embedded',
    'external',
    'unsafePath',
    'unsupported',
  ]) {
    expect(isSkipped({ path: '条目', reason, range: null })).toBe(skip.includes(reason));
    expect(diagnosticReason(reason)).not.toEqual(diagnosticReason('unknown'));
  }
  expect(diagnosticReason('constructor')).toContain('核对');
  expect(
    failure({ code: 'io', message: '连接失败 Authorization: Bearer sample' }).message,
  ).not.toContain('sample');
});
