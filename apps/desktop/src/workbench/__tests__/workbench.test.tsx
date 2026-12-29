import { renderToReadableStream, renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test, vi } from 'vitest';
import type { DesktopApi } from '../../bridge';
import { Workbench, type WorkbenchProps } from '..';
import { NotePane, Tabs } from '../Notes';
import { Notebook } from '../notebook';
import { setup, snapshot } from './fixtures';

const vaults = [
  { id: 'a', name: '阅读', root: '' },
  { id: 'b', name: '课堂', root: '' },
];

function shell(): WorkbenchProps {
  return {
    api: new Proxy({} as DesktopApi, {
      get() {
        throw new Error('render must not start native operations');
      },
    }),
    vaults: [],
    catalogs: {},
    request: null,
    active: true,
    goHome: vi.fn(),
    goSchedule: vi.fn(),
    newChat: vi.fn(),
    openVault: vi.fn(),
    openSettings: vi.fn(),
    globalSearch: vi.fn(),
    updated: vi.fn(),
    refresh: vi.fn(),
    onViewed: vi.fn(),
  };
}

describe('workbench controls', () => {
  test('provides both native vault actions without a model or sample notes', () => {
    const html = renderToStaticMarkup(<Workbench {...shell()} />);
    expect(html).toContain('新建知识库');
    expect(html).toContain('打开知识库');
    expect(html).not.toContain('role="tab"');
    expect(html).not.toContain('Markdown 编辑器');
  });

  test('a hidden workspace keeps its tree inert and exposes no chat or rename placeholders', () => {
    const info = snapshot().info;
    const html = renderToStaticMarkup(
      <Workbench
        {...shell()}
        active={false}
        vaults={vaults}
        catalogs={{ a: { directories: ['想法'], notes: [info], skipped: [] } }}
      />,
    );
    expect(html).toContain('inert=""');
    expect(html).toContain('hidden=""');
    expect(html).toContain('筛选目录');
    expect(html).toContain('想法');
    expect(html).not.toContain('与本篇对话');
    expect(html).not.toContain('改名');
  });

  test('tab labels disambiguate equal filenames and only flag the edited vault', async () => {
    const { api, updated } = setup();
    const book = new Notebook(api, updated);
    const a = (await book.open(snapshot().info))!;
    await book.open(snapshot('原文', 'v1', 'b').info);
    a.hold(true);
    a.edit('未存');
    const html = renderToStaticMarkup(
      <Tabs
        book={book}
        vaults={vaults}
        home={vi.fn()}
        open={vi.fn()}
        close={vi.fn()}
        compare={vi.fn()}
        narrow={false}
        switchSide={vi.fn()}
      />,
    );
    expect(html).toContain('阅读 / 想法/记录.md，未保存');
    expect(html).toContain('课堂 / 想法/记录.md');
    expect(html).not.toContain('课堂 / 想法/记录.md，未保存');
    expect(html.match(/aria-selected="true"/g)).toHaveLength(1);
  });

  test('a hidden tab still loads the real Markdown editor, without optional controls', async () => {
    const { doc } = setup();
    const stream = await renderToReadableStream(
      <NotePane
        tab={doc}
        api={shell().api}
        vaults={vaults}
        side={null}
        focused={false}
        split={false}
        focus={vi.fn()}
        link={vi.fn()}
        reveal={vi.fn()}
        review={vi.fn()}
        backlinks={vi.fn()}
      />,
    );
    await stream.allReady;
    const html = await new Response(stream).text();
    expect(html).toContain('hidden=""');
    expect(html).toContain('inert=""');
    expect(html).toContain('Markdown 编辑器');
    expect(html).toContain('源码');
    expect(html).not.toContain('与本篇对话');
    expect(html).not.toContain('改名');
  });
});
