import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import type { Draft, NoteInfo, NoteSnapshot } from '../bridge';
import { Dialog, Icon } from './controls';
import { Directory } from './Directory';
import { explain, keyOf, type NoteSession } from './document';
import { Notebook, type Side } from './notebook';
import { NotePane, Tabs } from './Notes';
import { Panels, type Panel } from './Panels';
import { parentOf } from './paths';
import { Header, StatusBar, useNarrow } from './Shell';
import type { Location, WorkbenchHandle, WorkbenchProps } from './types';
import './workbench.css';

const locationOf = (info: NoteInfo) => ({ vaultId: info.vaultId, path: parentOf(info.path) });

export const Workbench = forwardRef<WorkbenchHandle, WorkbenchProps>(
  function Workbench(props, ref) {
    const {
      api,
      active,
      vaults,
      catalogs,
      request,
      browseRequest,
      goHome,
      openSettings,
      renderNoteChat,
    } = props;
    const latest = useRef(props);
    useLayoutEffect(() => {
      latest.current = props;
    });
    const [book] = useState(() => new Notebook(api, (info) => latest.current.updated(info)));
    useSyncExternalStore(book.subscribe, book.snapshot, book.snapshot);
    const current = book.current;
    const dirty = book.hasUnsaved();
    const root = useRef<HTMLDivElement>(null);
    const [focusTarget, setFocusTarget] = useState<NoteSession | null>(null);
    const [location, setLocation] = useState<Location>({ vaultId: '', path: '' });
    const [reveal, setReveal] = useState<Location | null>(null);
    const [panel, setPanel] = useState<Panel | null>(null);
    const [chat, setChat] = useState<NoteSnapshot | null>(null);
    const [pinned, setPinned] = useState(true);
    const [drawer, setDrawer] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [notice, setNotice] = useState('');
    const busy = useRef(false);
    const narrow = useNarrow(839);
    const compact = useNarrow(1119);
    const directoryVisible = pinned && !compact;
    useEffect(() => {
      if (!compact) setDrawer(false);
    }, [compact]);
    const target = vaults.some((v) => v.id === location.vaultId)
      ? location
      : { vaultId: vaults[0]?.id ?? '', path: '' };
    const split = book.split && !narrow && !chat;
    const previousRequest = useRef<string | null>(null);

    const revealPath = useCallback((where: Location) => {
      setLocation(where);
      setReveal(where);
    }, []);

    useImperativeHandle(
      ref,
      () => ({
        syncRename: (batch) => book.syncRename(batch),
        hasUnsaved: (vaultId, noteId) => book.hasUnsaved(vaultId, noteId) || busy.current,
        async prepareToClose() {
          if (panel?.type === 'create' && panel.name) {
            setNotice('请先完成新建或取消操作，再退出。');
            return false;
          }
          if (!busy.current && (await book.prepareToClose())) {
            if (!busy.current) return true;
            book.cancelClose();
          }
          setNotice('尚有操作未完成或草稿未保存，请处理后再退出。');
          return false;
        },
        cancelClose: () => book.cancelClose(),
      }),
      [book, panel],
    );

    useEffect(() => {
      latest.current.onDirtyChange?.(dirty);
    }, [dirty]);
    useLayoutEffect(() => {
      if (!props.exiting) return;
      // Waiting at the exit confirmation must not turn a draft into a file write.
      const tabs = Array.from(book.tabs.values());
      tabs.forEach((tab) => tab.hold(true, 'exit'));
      return () => tabs.forEach((tab) => tab.hold(false, 'exit'));
    }, [book, props.exiting]);
    useEffect(() => {
      book.tabs.forEach((tab) => tab.hold(false));
      return () =>
        book.tabs.forEach((tab) => {
          tab.hold(true);
          void tab.flushDraft();
        });
    }, [book]);

    // The rich editor mounts asynchronously. Focus the newly created note only
    // after its editing surface is ready, without resetting another tab's caret.
    useEffect(() => {
      if (!focusTarget) return;
      if (!active || panel || focusTarget !== current) {
        setFocusTarget(null);
        return;
      }
      const pane = root.current?.querySelector<HTMLElement>('.wb-pane[data-focused=true]');
      if (!pane) return;
      const ready = () => {
        const editor = pane.querySelector<HTMLElement>('[contenteditable=true]');
        if (!editor) return false;
        editor.focus({ preventScroll: true });
        setFocusTarget(null);
        return true;
      };
      if (ready()) return;
      const cancel = () => setFocusTarget(null);
      const observer = new MutationObserver(ready);
      observer.observe(pane, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['contenteditable'],
      });
      window.addEventListener('pointerdown', cancel, { once: true });
      window.addEventListener('keydown', cancel, { once: true });
      return () => {
        observer.disconnect();
        window.removeEventListener('pointerdown', cancel);
        window.removeEventListener('keydown', cancel);
      };
    }, [active, panel, focusTarget, current]);

    const loadDrafts = useCallback(() => {
      for (const vault of latest.current.vaults)
        void book.loadDrafts(vault.id).catch(() => {
          /* shown with a retry below */
        });
    }, [book]);
    useEffect(loadDrafts, [loadDrafts, vaults]);

    const open = useCallback(
      async (info: NoteInfo, draft?: Draft) => {
        const alreadyOpen = book.tabs.has(keyOf(info));
        const tab = await book.open(info, draft);
        if (!tab) return;
        setDrawer(false);
        setNotice('');
        setChat(null);
        if (!tab.missing) {
          latest.current.onViewed(tab.info);
          if (
            !alreadyOpen &&
            !tab.unsaved &&
            !tab.problem &&
            (info.version !== tab.info.version || info.path !== tab.info.path)
          )
            latest.current.updated(tab.info);
        }
        revealPath(locationOf(tab.info));
        return tab;
      },
      [book, revealPath],
    );
    const navigate = useCallback(
      (info: NoteInfo) => {
        void open(info).catch((error) => setNotice(explain(error)));
      },
      [open],
    );

    const browse = useCallback(
      (where: Location) => {
        revealPath(where);
        if (compact) setDrawer(true);
        else setPinned(true);
      },
      [compact, revealPath],
    );

    useEffect(() => {
      if (!active || busy.current || panel) return;
      const token = request
        ? 'open:' + request.nonce
        : browseRequest
          ? 'browse:' + browseRequest.nonce
          : null;
      if (!token || previousRequest.current === token) return;
      previousRequest.current = token;
      if (request) navigate(request.note);
      else if (browseRequest) {
        setChat(null);
        const where = { vaultId: browseRequest.vaultId ?? vaults[0]?.id ?? '', path: '' };
        // A fresh vault has no files to pick. Keep the first-note action in view.
        if (compact && !book.current && (browseRequest.created || !where.vaultId)) {
          setDrawer(false);
          revealPath(where);
        } else browse(where);
      }
    }, [
      active,
      request,
      browseRequest,
      browse,
      navigate,
      panel,
      vaults,
      compact,
      book,
      revealPath,
    ]);

    useEffect(() => {
      if (!active) return;
      const check = () => {
        void book.current?.recheck();
      };
      check();
      window.addEventListener('focus', check);
      return () => window.removeEventListener('focus', check);
    }, [active, book]);

    useEffect(() => {
      for (const tab of book.tabs.values()) {
        const catalog = catalogs[tab.info.vaultId];
        if (!catalog) continue;
        const next = catalog.notes.find((note) => note.id === tab.info.id);
        if (
          !next ||
          next.version !== tab.info.version ||
          next.path !== tab.info.path ||
          next.readOnly !== tab.info.readOnly
        )
          void tab.recheck();
      }
    }, [book, catalogs]);

    const refresh = useCallback(async () => {
      setRefreshing(true);
      setNotice('');
      try {
        await latest.current.refresh();
        await Promise.all(Array.from(book.tabs.values(), (tab) => tab.recheck()));
        loadDrafts();
      } catch (error) {
        setNotice(explain(error));
      } finally {
        setRefreshing(false);
      }
    }, [book, loadDrafts]);

    const openVault = useCallback((mode: 'new' | 'open') => {
      setDrawer(false);
      void latest.current.openVault(mode).catch((error) => setNotice(explain(error)));
    }, []);

    const add = useCallback(() => {
      setDrawer(false);
      setPanel({ type: 'create', location: target });
    }, [target]);

    function created(where: Location, note?: NoteInfo) {
      revealPath(where);
      if (note) {
        props.updated(note);
        void open(note)
          .then((tab) => {
            if (tab) setFocusTarget(tab);
          })
          .catch((error) => setNotice(explain(error)));
      }
      void props
        .refresh(where.vaultId)
        .catch(() => setNotice('已创建，目录刷新失败，请手动刷新。'));
    }

    const link = useCallback(
      (tab: NoteSession, href: string) => {
        const { vaultId, id } = tab.info;
        void api
          .resolveLink(vaultId, id, href)
          .then((note) => {
            if (book.current !== tab || !latest.current.active) return;
            if (!note || note.vaultId !== vaultId)
              setNotice('未找到唯一的同库笔记，请检查链接或刷新目录。');
            else navigate(note);
          })
          .catch((error) => setNotice(explain(error)));
      },
      [api, book, navigate],
    );

    async function verifiedAction(tab: NoteSession, action: 'chat' | 'rename') {
      const blocked = () => book.hasUnsaved(tab.info.vaultId, tab.info.id);
      const disk = blocked() ? null : await tab.verified();
      if (!latest.current.active || book.current !== tab) return;
      if (!disk || blocked()) {
        setNotice('请先保存本篇编辑或核对草稿，再继续。');
        return;
      }
      setNotice('');
      if (action === 'rename') props.onRename?.(disk.info);
      else setChat(disk);
    }

    const afterClose = useCallback(
      (tab: NoteSession) => {
        if (chat && keyOf(chat.info) === tab.key) setChat(null);
        if (book.current) revealPath(locationOf(book.current.info));
        requestAnimationFrame(() => {
          const container = root.current;
          if (!container || !latest.current.active) return;
          (
            container.querySelector<HTMLElement>('[aria-selected=true]') ??
            container.querySelector<HTMLElement>('.wb-empty .wb-primary')
          )?.focus();
        });
      },
      [book, chat, revealPath],
    );

    const closeTab = useCallback(
      (tab: NoteSession) => {
        if (tab.unsaved) {
          tab.hold(true);
          setPanel({ type: 'close', tab });
        } else {
          void book.close(tab, 'clean').then((ok) => {
            if (ok) afterClose(tab);
            else setNotice('仍有编辑未保存，请稍后再关闭。');
          });
        }
      },
      [book, afterClose],
    );

    function cancel() {
      if (panel?.type === 'close') {
        panel.tab.hold(false);
        if (!book.tabs.has(panel.tab.key)) afterClose(panel.tab);
      }
      setPanel(null);
    }

    const focus = useCallback(
      (side: Side, moveCaret = false) => {
        const before = book.current;
        book.select(side);
        const next = book.current;
        if (next && before !== next) {
          revealPath(locationOf(next.info));
          if (!next.missing) latest.current.onViewed(next.info);
          void next.recheck();
        }
        if (next && book.focus === side && (moveCaret || next === before) && !next.info.readOnly)
          setFocusTarget(next);
      },
      [book, revealPath],
    );
    const switchSide = useCallback(
      () => focus(book.focus === 'left' ? 'right' : 'left', true),
      [book, focus],
    );
    const review = useCallback((tab: NoteSession) => setPanel({ type: 'review', tab }), []);
    const directorySettings = useCallback(
      (section?: string) => {
        setDrawer(false);
        openSettings(section);
      },
      [openSettings],
    );
    const directoryHome = useCallback(
      (id?: string) => {
        setDrawer(false);
        goHome(id);
      },
      [goHome],
    );

    useEffect(() => {
      if (!active || panel || drawer || book.locked) return;
      function keydown(event: KeyboardEvent) {
        if (
          event.defaultPrevented ||
          event.isComposing ||
          event.keyCode === 229 ||
          root.current?.closest('[inert],[hidden]') ||
          document.querySelector('dialog[open]')
        )
          return;
        const target = event.target;
        if (
          target instanceof Element &&
          target !== document.body &&
          !root.current?.contains(target)
        )
          return;
        if (chat && event.key === 'Escape' && !root.current?.querySelector('[aria-modal="true"]')) {
          setChat(null);
          return;
        }
        if (target instanceof Element && target.closest('input,textarea,select,.wb-chat')) return;
        const tab = book.current;
        if (!tab || tab.composing) return;
        if (event.key === 'F6' && book.split && !chat) {
          event.preventDefault();
          switchSide();
          return;
        }
        if ((!event.ctrlKey && !event.metaKey) || event.altKey) return;
        const key = event.key.toLowerCase();
        if ((event.shiftKey && key !== 'tab') || !['w', 's', 'tab'].includes(key)) return;
        event.preventDefault();
        if (event.repeat) return;
        if (key === 's') {
          if (tab.problem) setPanel({ type: 'review', tab });
          else void tab.save();
        } else if (key === 'w') {
          closeTab(tab);
        } else if (key === 'tab') {
          const tabs = Array.from(book.tabs.values());
          navigate(
            tabs[(tabs.indexOf(tab) + (event.shiftKey ? -1 : 1) + tabs.length) % tabs.length].info,
          );
        }
      }
      window.addEventListener('keydown', keydown);
      return () => window.removeEventListener('keydown', keydown);
    }, [active, book, book.locked, chat, closeTab, drawer, switchSide, navigate, panel]);
    const directory = (
      <Directory
        vaults={vaults}
        catalogs={catalogs}
        current={current?.info}
        location={target}
        reveal={reveal}
        setLocation={setLocation}
        open={navigate}
        add={add}
        openVault={openVault}
        refreshing={refreshing}
        refresh={refresh}
        openSettings={directorySettings}
        goHome={directoryHome}
      />
    );

    const pane = (tab: NoteSession, mirror = false) => {
      const focused = tab === current && !mirror;
      const opposite = book.focus === 'left' ? 'right' : 'left';
      const otherVisible = split && book[opposite] === tab.key;
      const side = focused ? book.focus : otherVisible ? opposite : null;
      return (
        <NotePane
          key={mirror ? 'mirror' : tab.key}
          tab={tab}
          api={api}
          vaults={vaults}
          side={side}
          focused={focused}
          split={split}
          mirror={mirror}
          focus={focus}
          link={link}
          reveal={() => browse(locationOf(tab.info))}
          review={review}
          backlinks={() => setPanel({ type: 'links', tab })}
          chat={renderNoteChat && !chat ? (doc) => void verifiedAction(doc, 'chat') : undefined}
          rename={props.onRename ? (doc) => void verifiedAction(doc, 'rename') : undefined}
        />
      );
    };

    return (
      <div
        className="wb-root"
        ref={root}
        hidden={!(props.visible ?? active)}
        inert={!active || book.locked}
      >
        <Header
          {...props}
          expanded={directoryVisible || drawer}
          toggle={() => (compact ? setDrawer(true) : setPinned((value) => !value))}
        />
        <div className="wb-body">
          {directoryVisible && directory}
          <main className="wb-main">
            <Tabs
              book={book}
              vaults={vaults}
              home={() => goHome()}
              open={navigate}
              close={closeTab}
              narrow={narrow}
              chatting={!!chat}
              switchSide={switchSide}
              compare={() => {
                setChat(null);
                book.compare();
              }}
            />
            {notice && (
              <div className="wb-alert" role="alert">
                <span>{notice}</span>
                <button className="wb-icon" aria-label="关闭提示" onClick={() => setNotice('')}>
                  <Icon name="close" />
                </button>
              </div>
            )}
            {book.unavailable.size > 0 && (
              <div className="wb-alert" role="alert">
                无法核实部分知识库的本机草稿。
                <button className="wb-text" onClick={loadDrafts}>
                  重试
                </button>
              </div>
            )}
            {book.pending.length > 0 && (
              <div className="wb-alert" role="status">
                {book.pending.length} 份本机草稿待处理
                <button className="wb-text" onClick={() => setPanel({ type: 'drafts' })}>
                  查看草稿
                </button>
              </div>
            )}
            <div className="wb-content">
              <div
                className="wb-grid"
                data-split={split}
                hidden={!!chat && narrow}
                inert={!!chat && narrow}
              >
                {Array.from(book.tabs.values(), (tab) => pane(tab))}
                {current && split && book.left === book.right && pane(current, true)}
                {!current && (
                  <div className="wb-empty">
                    <Icon name="books" size={26} />
                    <h1>
                      {vaults.length ? vaults.find((v) => v.id === target.vaultId)?.name : '知识库'}
                    </h1>
                    <p className="wb-muted">
                      {vaults.length
                        ? target.path
                          ? '将在「' + target.path + '」中创建。'
                          : '从目录打开一篇笔记，或新建笔记。'
                        : '新建知识库开始本地写作，或打开已有的 Markdown 文件夹。'}
                    </p>
                    <div className="wb-actions">
                      {vaults.length ? (
                        <>
                          <button className="wb-primary" onClick={add}>
                            新建笔记
                          </button>
                          <button
                            className="wb-action"
                            onClick={() =>
                              setPanel({ type: 'create', location: target, folder: true })
                            }
                          >
                            新建文件夹
                          </button>
                          {!directoryVisible && (
                            <button className="wb-text" onClick={() => browse(target)}>
                              浏览目录
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          <button className="wb-primary" onClick={() => openVault('new')}>
                            新建知识库
                          </button>
                          <button className="wb-action" onClick={() => openVault('open')}>
                            打开知识库
                          </button>
                          {props.onImport && (
                            <button className="wb-text" onClick={props.onImport}>
                              导入 Obsidian 副本
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                )}
              </div>
              {chat && renderNoteChat && (
                <aside
                  key={JSON.stringify([keyOf(chat.info), chat.info.version])}
                  className="wb-chat"
                  aria-label="与本篇对话"
                >
                  {current &&
                    (current.unsaved ||
                      current.problem ||
                      current.info.version !== chat.info.version ||
                      current.info.path !== chat.info.path) && (
                      <div className="wb-alert" role="status">
                        本篇已变化，对话仍关联打开时的已存版本。
                      </div>
                    )}
                  {renderNoteChat(chat, () => setChat(null))}
                </aside>
              )}
            </div>
          </main>
        </div>
        <StatusBar {...props} />
        {active && drawer && compact && !panel && (
          <Dialog title="知识库目录" drawer close={() => setDrawer(false)}>
            {directory}
          </Dialog>
        )}
        {panel && (
          <Panels
            active={active}
            key={panel.type}
            panel={panel}
            book={book}
            api={api}
            catalogs={catalogs}
            vaults={vaults}
            busyChanged={(value) => {
              busy.current = value;
            }}
            cancel={cancel}
            replace={setPanel}
            created={created}
            open={async (note, draft) => {
              await open(note, draft);
            }}
          />
        )}
      </div>
    );
  },
);
