import { memo, useEffect, useRef } from 'react';
import { deferred } from '../deferred';
import type { DesktopApi, NoteInfo, VaultInfo } from '../bridge';
import { Icon, VaultMark } from './controls';
import type { NoteSession } from './document';
import type { Notebook, Side } from './notebook';
import { fileName, titleOf } from './paths';

const MarkdownEditor = deferred(
  '笔记编辑器',
  async () => (await import('@lifedesk/editor')).MarkdownEditor,
);

interface TabsProps {
  book: Notebook;
  vaults: VaultInfo[];
  home: () => void;
  open: (note: NoteInfo) => void;
  close: (tab: NoteSession) => void;
  compare: () => void;
  narrow: boolean;
  chatting?: boolean;
  switchSide: () => void;
}

export function Tabs({
  book,
  vaults,
  home,
  open,
  close,
  compare,
  narrow,
  chatting,
  switchSide,
}: TabsProps) {
  const strip = useRef<HTMLDivElement>(null);
  const current = book.current;
  const tabs = Array.from(book.tabs.values());
  useEffect(() => {
    strip.current
      ?.querySelector('[aria-selected="true"]')
      ?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [current]);

  return (
    <>
      <div className="wb-tabs">
        <button className="wb-home-tab" onClick={home} title="知识库首页" aria-label="知识库首页">
          <Icon name="home" />
          <span>知识库首页</span>
        </button>
        <div className="wb-tab-scroll" role="tablist" aria-label="已打开的笔记" ref={strip}>
          {tabs.map((tab, i) => {
            const { vaultId, path } = tab.info;
            const label = (vaults.find((v) => v.id === vaultId)?.name ?? '') + ' / ' + path;
            const selected = tab === current;
            return (
              <div key={tab.key} className="wb-tab" data-selected={selected}>
                <button
                  className="wb-tab-name"
                  role="tab"
                  title={label}
                  aria-selected={selected}
                  tabIndex={selected ? 0 : -1}
                  aria-label={label + (tab.unsaved ? '，未保存' : '')}
                  aria-controls={'wb-doc-' + encodeURIComponent(tab.key)}
                  onClick={() => open(tab.info)}
                  onKeyDown={(event) => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Delete') {
                      event.preventDefault();
                      close(tab);
                      return;
                    }
                    const positions: Record<string, number> = {
                      ArrowLeft: (i + tabs.length - 1) % tabs.length,
                      ArrowRight: (i + 1) % tabs.length,
                      Home: 0,
                      End: tabs.length - 1,
                    };
                    const index = positions[event.key];
                    if (typeof index !== 'number') return;
                    event.preventDefault();
                    open(tabs[index].info);
                    strip.current
                      ?.querySelectorAll<HTMLButtonElement>('[role=tab]')
                      [index]?.focus();
                  }}
                >
                  <VaultMark vaults={vaults} id={vaultId} />
                  <span className="wb-truncate">{fileName(path)}</span>
                  {(tab.unsaved || tab.problem) && (
                    <span className="wb-dirty" aria-hidden="true">
                      {tab.problem ? '!' : '●'}
                    </span>
                  )}
                </button>
                <button className="wb-icon" aria-label={'关闭 ' + label} onClick={() => close(tab)}>
                  <Icon name="close" size={11} />
                </button>
              </div>
            );
          })}
        </div>
        {current && !book.split && !narrow && (
          <button className="wb-compare" onClick={compare}>
            <Icon name="compare" />
            多篇对照
          </button>
        )}
      </div>
      {current && book.split && !chatting && (
        <div className="wb-split-title">
          <Icon name="columns" size={15} />
          <strong>两篇对照</strong>
          {narrow ? (
            <button className="wb-text" onClick={switchSide}>
              {book.focus === 'left' ? '查看右栏' : '查看左栏'}
            </button>
          ) : (
            <span className="wb-muted">各自保留所属知识库</span>
          )}
          <button className="wb-text" onClick={compare}>
            <Icon name="close" size={12} />
            退出对照
          </button>
        </div>
      )}
    </>
  );
}

interface SurfaceProps {
  tab: NoteSession;
  api: DesktopApi;
  value: string;
  readOnly: boolean;
  mirror: boolean;
  link: (tab: NoteSession, href: string) => void;
  review: (tab: NoteSession) => void;
}

const EditorSurface = memo(function EditorSurface({
  tab,
  api,
  value,
  readOnly,
  mirror,
  link,
  review,
}: SurfaceProps) {
  const { vaultId, id } = tab.info;
  return (
    <MarkdownEditor
      documentId={tab.key}
      value={value}
      readOnly={readOnly || mirror}
      onChange={(text, key) => {
        if (key === tab.key && !mirror) tab.edit(text);
      }}
      onSave={async (_text, key) => {
        if (key !== tab.key || mirror) return;
        if (tab.problem) review(tab);
        else await tab.save();
      }}
      onCompositionChange={(active, key) => {
        if (key === tab.key && !mirror) tab.composition(active);
      }}
      onPasteImage={async (file, key) => {
        if (key !== tab.key || mirror) throw new Error('文档已切换');
        return tab.paste(file);
      }}
      onResolveImage={async (path, key) =>
        key === tab.key ? api.resolveImage(vaultId, id, path) : null
      }
      onOpenLink={(href, key) => {
        if (key === tab.key && !mirror) link(tab, href);
      }}
    />
  );
});

interface NotePaneProps extends Pick<SurfaceProps, 'api' | 'tab' | 'link' | 'review'> {
  vaults: VaultInfo[];
  side: Side | null;
  focused: boolean;
  split: boolean;
  mirror?: boolean;
  focus: (side: Side) => void;
  reveal: () => void;
  backlinks: () => void;
  chat?: (tab: NoteSession) => void;
  rename?: (tab: NoteSession) => void;
}

export function NotePane({
  tab,
  api,
  side,
  focused,
  split,
  mirror = false,
  vaults,
  focus,
  link,
  reveal,
  review,
  backlinks,
  chat,
  rename,
}: NotePaneProps) {
  const { vaultId, path, readOnly } = tab.info;
  const vault = vaults.find((v) => v.id === vaultId);
  const label = (vault?.name ?? '未知知识库') + ' / ' + path;
  const warning = tab.problem || (readOnly ? '原文件只读，可另存为新笔记。' : '');
  const activate = () => {
    if (side && !focused) focus(side);
  };
  return (
    <section
      className="wb-pane"
      hidden={!side}
      inert={!side}
      data-side={side}
      data-focused={focused}
      id={mirror ? undefined : 'wb-doc-' + encodeURIComponent(tab.key)}
      role={mirror ? 'region' : 'tabpanel'}
      aria-label={(split ? (side === 'left' ? '左栏，' : '右栏，') : '') + label}
      onFocusCapture={() => {
        if (!mirror) activate();
      }}
      onPointerDownCapture={() => {
        if (!mirror) activate();
      }}
    >
      <header className="wb-path">
        <button className="wb-text wb-location" title={label} onClick={reveal}>
          <VaultMark vaults={vaults} id={vaultId} />
          <span className="wb-truncate">{label}</span>
        </button>
        <span className="wb-state" role="status">
          {tab.writing
            ? '正在保存…'
            : tab.problem
              ? '已暂停'
              : tab.unsaved
                ? '未保存'
                : readOnly
                  ? '只读'
                  : '已保存'}
        </span>
        {mirror ? (
          <button className="wb-text" onClick={activate}>
            在此编辑
          </button>
        ) : (
          <>
            {!tab.missing && (
              <button
                className="wb-text"
                title="反向链接"
                aria-label="反向链接"
                onClick={backlinks}
              >
                <Icon name="link" />
                <span>反链</span>
              </button>
            )}
            {rename && !readOnly && !tab.missing && (
              <button className="wb-text" onClick={() => rename(tab)}>
                改名
              </button>
            )}
            {chat && !tab.missing && !split && (
              <button className="wb-text" onClick={() => chat(tab)}>
                <Icon name="write" />
                与本篇对话
              </button>
            )}
          </>
        )}
      </header>
      {!mirror && (tab.draftError || warning) && (
        <div className="wb-alert" role="alert">
          <span>
            {tab.draftError} {warning}
          </span>
          {tab.draftError && (
            <button className="wb-text" onClick={() => void tab.flushDraft()}>
              重试草稿
            </button>
          )}
          {warning && (
            <button className="wb-text" onClick={() => review(tab)}>
              核对与另存
            </button>
          )}
        </div>
      )}
      <div className="wb-surface" onPointerDown={mirror ? activate : undefined}>
        <div className="wb-editor" inert={mirror}>
          <EditorSurface
            tab={tab}
            api={api}
            value={tab.value}
            readOnly={readOnly}
            mirror={mirror}
            link={link}
            review={review}
          />
        </div>
      </div>
      {chat && !tab.missing && split && !mirror && (
        <button className="wb-chat-call" onClick={() => chat(tab)}>
          <Icon name="write" />
          与本篇对话<span className="wb-muted wb-truncate">只针对《{titleOf(path)}》</span>
          <Icon name="arrow" size={16} />
        </button>
      )}
    </section>
  );
}
