import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type RefObject,
} from 'react';
import type { Window as NativeWindow } from '@tauri-apps/api/window';
import type { NoteInfo } from '../bridge';
import { Conversation, NoteConversation } from '../conversation';
import { deferred, deferredRoute } from '../deferred';
import { HomeSchedule } from '../schedule/HomeSchedule';
import type { RenameRequest, ShellTools, ToolProps } from './extensions';
import { useExit } from './Exit';
import { recentNotes, type Library } from './library';
import { Navigation, RoutePane, type Route } from './Navigation';
import type { Operations } from './operations';
import { usePendingBatches } from './resources';
import { Search } from './Search';
import { sectionFor, type Section } from './sections';
import { CloseButton, Dialog, Icon, composing, localError, mac } from './ui';
import s from '../App.module.css';

const useWorkbenchRoute = deferredRoute(
  '工作区',
  async () => (await import('../workbench')).Workbench,
);
const useScheduleRoute = deferredRoute(
  '日程',
  async () => (await import('../schedule/Schedule')).Schedule,
);
const Settings = deferred(
  '设置',
  async () => (await import('./Settings')).Settings,
  (p) => p.toolProps.close(),
);

type ChatRequest = { nonce: string; vaultId?: string };
type BrowseRequest = ChatRequest & { created?: boolean };
type NoteRequest = { nonce: string; note: NoteInfo };
type VaultMode = 'new' | 'open';
type Modal =
  | { kind: 'search' }
  | { kind: 'discard'; next: Section | null }
  | { kind: 'vault'; mode: VaultMode }
  | { kind: 'rename'; request: RenameRequest };

export function Shell({
  library,
  operations,
  native,
  closing,
  tools,
}: {
  library: Library;
  operations: Operations;
  native: Pick<NativeWindow, 'destroy'>;
  closing: RefObject<(() => void) | null>;
  tools: ShellTools;
}) {
  const { api, assistant, workbench, withSavedDrafts } = operations;
  const state = useSyncExternalStore(library.subscribe, library.snapshot, library.snapshot);
  const { vaults, catalogs } = state;
  const recent = useMemo(() => recentNotes(state), [state]);
  const { refresh, updated, onViewed } = library;
  const [{ route, previous }, setRoute] = useState<{ route: Route; previous: Route }>({
    route: 'chat',
    previous: 'chat',
  });
  const displayed = useRef<Route>('chat');
  const knowledge = useRef<'chat' | 'notes'>('chat');
  const notes = useWorkbenchRoute(route === 'notes');
  const schedule = useScheduleRoute(route === 'schedule');
  const { View: Workbench } = notes;
  const { View: Schedule } = schedule;
  const pending =
    route === 'notes' && !Workbench ? notes : route === 'schedule' && !Schedule ? schedule : null;
  const busy = !!pending;
  useLayoutEffect(() => {
    if (busy) return;
    displayed.current = route;
    if (route !== 'schedule') knowledge.current = route;
  }, [route, busy]);
  const [section, setSection] = useState<Section | null>(null);
  const [modal, setModal] = useState<Modal | null>(null);
  const [history, setHistory] = useState<string[]>([]);
  const [chat, setChat] = useState<ChatRequest | null>(null);
  const [documentRequest, setDocumentRequest] = useState<NoteRequest | BrowseRequest | null>(null);
  const [opening, setOpening] = useState(false);
  const [hasVaultName, setHasVaultName] = useState(false);
  const [vaultError, setVaultError] = useState('');
  const [reviewed, setReviewed] = useState(false);
  const [importHidden, setImportHidden] = useState(false);
  const [toolBusy, setToolBusy] = useState(false);
  const [modelBusy, setModelBusy] = useState(false);
  const settingsBusy = toolBusy || modelBusy;
  const settingsSearch = useRef<HTMLInputElement>(null);
  const runTool = useCallback(
    async (task: () => Promise<void>) => {
      setToolBusy(true);
      try {
        await operations.runTool(task);
      } finally {
        setToolBusy(operations.maintaining());
      }
    },
    [operations],
  );
  const counter = useRef(0);
  const finishVault = useRef<(() => void) | null>(null);
  const picking = useRef(false);
  const composingTarget = useRef<EventTarget | null>(null);

  const batches = usePendingBatches(api);
  const needsReview = !reviewed && (batches.failed || !!batches.value?.length);

  const navigate = useCallback((next: Route) => {
    setSection(null);
    setModal(null);
    setRoute({ route: next, previous: displayed.current });
  }, []);
  const goHome = useCallback(
    (vaultId?: string) => {
      if (operations.maintaining()) return;
      if (typeof vaultId === 'string' && vaultId)
        setChat({ nonce: String(++counter.current), vaultId });
      navigate('chat');
    },
    [navigate, operations],
  );
  const newChat = useCallback(() => {
    if (operations.maintaining()) return;
    setChat({ nonce: String(++counter.current) });
    navigate('chat');
  }, [navigate, operations]);
  const goSchedule = useCallback(() => {
    if (operations.maintaining()) return;
    navigate('schedule');
  }, [navigate, operations]);
  const resumeKnowledge = useCallback(() => {
    if (!operations.maintaining()) navigate(knowledge.current);
  }, [navigate, operations]);
  function selectKnowledge() {
    if (operations.maintaining()) return;
    if (busy) navigate(previous);
    else if (route === 'schedule') resumeKnowledge();
    else if (route === 'chat') onBrowse();
    else goHome();
  }
  const onBrowse = useCallback(
    (vaultId?: string, created = false) => {
      setDocumentRequest({ nonce: String(++counter.current), vaultId, created });
      navigate('notes');
    },
    [navigate],
  );
  const openNote = useCallback(
    (note: NoteInfo) => {
      if (operations.maintaining()) return;
      setDocumentRequest({ nonce: String(++counter.current), note });
      navigate('notes');
    },
    [navigate, operations],
  );
  const globalSearch = useCallback(() => {
    if (!operations.maintaining()) setModal({ kind: 'search' });
  }, [operations]);
  const openSettings = useCallback(
    (name?: string) => {
      if (operations.maintaining() || modelBusy) return;
      setModal(null);
      setSection(sectionFor(name, tools));
      if (name === 'backup') {
        setReviewed(true);
        batches.reload();
      }
    },
    [operations, tools, batches.reload, modelBusy],
  );

  const exit = useExit({
    closing,
    workbench,
    operations,
    library,
    destroy: () => native.destroy(),
    showNotes: () => navigate('notes'),
    showSchedule: goSchedule,
  });
  const blocked = !!(exit || modal || section);
  const activeChat = !blocked && !pending && route === 'chat';
  const activeNotes = !blocked && !pending && route === 'notes';
  const activeSchedule = !blocked && !pending && route === 'schedule';

  const dismiss = useCallback(() => {
    if (picking.current) return;
    finishVault.current?.();
    finishVault.current = null;
    setModal(null);
    setVaultError('');
  }, []);
  const pick = useCallback(
    async (name?: string) => {
      if (picking.current) return;
      picking.current = true;
      setOpening(true);
      setVaultError('');
      try {
        const vault = name ? await api.createVault(name) : await api.pickVault();
        picking.current = false;
        if (vault) {
          library.register(vault);
          dismiss();
          onBrowse(vault.id, !!name);
        } else if (!name) dismiss();
      } catch (error) {
        setVaultError(localError(error));
      } finally {
        picking.current = false;
        setOpening(false);
      }
    },
    [api, library, dismiss, onBrowse],
  );
  const openVault = useCallback(
    (mode: VaultMode) => {
      if (operations.maintaining() || finishVault.current) return Promise.resolve();
      setHasVaultName(false);
      setVaultError('');
      setModal({ kind: 'vault', mode });
      return new Promise<void>((resolve) => {
        finishVault.current = resolve;
        if (mode === 'open') void pick();
      });
    },
    [pick, operations],
  );

  useEffect(() => {
    function shortcut(event: KeyboardEvent) {
      // Some IMEs omit the keydown flag. Keep their confirmation and dismissal
      // keys out of child forms and the surrounding settings dialog.
      if (event.target === composingTarget.current || composing(event)) {
        if (section && (event.key === 'Enter' || event.key === 'Escape')) event.stopPropagation();
        return;
      }
      if (
        event.defaultPrevented ||
        event.altKey ||
        event.shiftKey ||
        (event.target instanceof Element && event.target.closest('[inert],[hidden]'))
      )
        return;
      if (!event.metaKey && !event.ctrlKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'k' && key !== 'n' && key !== ',') return;
      event.preventDefault();
      event.stopPropagation();
      if (
        operations.maintaining() ||
        settingsBusy ||
        modal ||
        exit ||
        event.repeat ||
        document.querySelector('dialog[open]')
      )
        return;
      // Only the settings dialog itself may delegate to the settings search.
      const settingsDialog = settingsSearch.current?.closest('[aria-modal="true"]');
      if (
        [...document.querySelectorAll('[aria-modal="true"]')].some(
          (panel) => panel !== settingsDialog && !panel.closest('[inert],[hidden]'),
        )
      )
        return;
      if (section) {
        if (key === 'k') {
          settingsSearch.current?.focus({ preventScroll: true });
          settingsSearch.current?.select();
        }
        return;
      }
      if (key === 'k') globalSearch();
      if (key === 'n') newChat();
      if (key === ',') openSettings();
    }
    window.addEventListener('keydown', shortcut, true);
    return () => window.removeEventListener('keydown', shortcut, true);
  }, [globalSearch, newChat, openSettings, modal, exit, section, operations, settingsBusy]);

  const shared = { api, vaults, catalogs, refresh, updated, openNote, openSettings };
  const navigation = { openVault, globalSearch, goSchedule };
  function changeSection(next: Section | null) {
    if (next) openSettings(next);
    else {
      setSection(null);
      setModal(null);
    }
  }
  function leaveSection(next: Section | null) {
    if (modal || exit || settingsBusy || operations.maintaining()) return;
    const draft = settingsSearch.current
      ?.closest('[data-settings="services"]')
      ?.querySelector('form[data-settings-draft]');
    if (draft && next !== section) {
      // Dialog will return focus to the editor if the user decides to stay.
      draft.querySelector<HTMLElement>('input:enabled, select:enabled')?.focus();
      setModal({ kind: 'discard', next });
    } else changeSection(next);
  }
  function closeTool() {
    if (modal) {
      if (modal.kind === 'rename') batches.reload();
      dismiss();
    } else leaveSection(null);
  }
  function dismissTool() {
    if (!operations.maintaining() && !settingsBusy) closeTool();
  }
  const toolProps: ToolProps = {
    ...shared,
    refresh: library.refreshChecked,
    syncRename: async (batch) => {
      await workbench.current?.syncRename?.(batch);
    },
    onBrowse,
    runTool,
    run: operations.run,
    withSavedDrafts,
    close: closeTool,
    hasUnsaved: (...args) => workbench.current?.hasUnsaved(...args) ?? false,
  };
  const Rename = tools.rename;
  const notice =
    state.listError || state.unavailable.length > 0 || state.recentError || needsReview;
  const offerImport = tools.import && !importHidden && !vaults.length && !notice;
  return (
    <main
      className={s.app}
      data-mac={mac}
      onClickCapture={(event) => {
        // Inert blocks native input. Also ignore synthetic clicks still
        // targeting controls from a previous route or a covered drawer.
        if (event.target instanceof Element && event.target.closest('[inert],[hidden]')) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onCompositionStartCapture={(e) => {
        composingTarget.current = e.target;
      }}
      onCompositionEndCapture={() => {
        composingTarget.current = null;
      }}
      onBlurCapture={(e) => {
        if (e.target === composingTarget.current) composingTarget.current = null;
      }}
    >
      <div className={s.background} inert={blocked} hidden={!!section}>
        <Navigation
          route={route}
          visible={pending ? previous : route}
          busy={busy}
          blocked={blocked}
          knowledge={selectKnowledge}
          goSchedule={goSchedule}
          newChat={newChat}
          globalSearch={globalSearch}
          openSettings={() => openSettings()}
        >
          {notice && (
            <div className={s.banner} role="status">
              {(state.listError || !!state.unavailable.length) && (
                <button onClick={() => openSettings('vaults')}>部分知识库无法读取，检查目录</button>
              )}
              {state.recentError && (
                <button onClick={() => void library.flush()}>最近记录未同步，重试</button>
              )}
              {needsReview && (
                <>
                  <button onClick={() => openSettings('backup')}>
                    {batches.failed ? '无法读取写入记录，重试' : '有未完成的写入，逐项核对'}
                  </button>
                  <CloseButton label="稍后核对" onClick={() => setReviewed(true)} />
                </>
              )}
            </div>
          )}
          <div className={s.stage}>
            <RoutePane page="chat">
              {offerImport && (
                <div
                  className={s.banner}
                  role="status"
                  style={{ background: 'var(--shell-tint)', color: 'var(--shell-accent)' }}
                >
                  <button onClick={() => openSettings('import')}>
                    <Icon name="import" size={16} />
                    导入 Obsidian 副本，保留原库不变
                    <Icon name="chevron" size={12} />
                  </button>
                  <CloseButton label="隐藏导入提示" onClick={() => setImportHidden(true)} />
                </div>
              )}
              <Conversation
                {...shared}
                {...navigation}
                assistant={assistant}
                active={activeChat}
                recentNotes={recent}
                onBrowse={onBrowse}
                chatRequest={chat}
                scheduleSummary={
                  <HomeSchedule api={api} active={activeChat} goSchedule={goSchedule} />
                }
              />
            </RoutePane>
            <RoutePane page="notes">
              {Workbench && documentRequest && (
                <Workbench
                  ref={workbench}
                  visible
                  exiting={!!exit}
                  {...shared}
                  {...navigation}
                  active={activeNotes}
                  request={'note' in documentRequest ? documentRequest : null}
                  browseRequest={'note' in documentRequest ? null : documentRequest}
                  onViewed={onViewed}
                  goHome={goHome}
                  newChat={newChat}
                  onImport={tools.import ? () => openSettings('import') : undefined}
                  onRename={
                    Rename ? (note) => setModal({ kind: 'rename', request: { note } }) : undefined
                  }
                  renderNoteChat={(note, close) => (
                    <NoteConversation
                      {...shared}
                      key={JSON.stringify([note.info.vaultId, note.info.id, note.info.version])}
                      assistant={assistant}
                      active={activeNotes}
                      note={note}
                      close={close}
                    />
                  )}
                />
              )}
            </RoutePane>
            <RoutePane page="schedule">
              {Schedule && (
                <Schedule
                  api={api}
                  active={activeSchedule}
                  goHome={resumeKnowledge}
                  newChat={newChat}
                />
              )}
            </RoutePane>
            {pending && (
              <div className={s.pending}>{pending.feedback(() => navigate(previous))}</div>
            )}
          </div>
        </Navigation>
      </div>
      {section && (
        <Dialog full label="设置" inactive={!!(modal || exit)} dismiss={dismissTool}>
          <Settings
            section={section}
            select={leaveSection}
            state={state}
            openVault={openVault}
            searchRef={settingsSearch}
            onBusyChange={setModelBusy}
            assistant={assistant}
            tools={tools}
            toolProps={toolProps}
            busy={settingsBusy}
            recoverRename={
              Rename
                ? (recoveryBatchId) => setModal({ kind: 'rename', request: { recoveryBatchId } })
                : undefined
            }
            batches={batches}
          />
        </Dialog>
      )}
      {modal?.kind === 'discard' && (
        <Dialog label="放弃未保存的更改" dismiss={dismiss} inactive={!!exit}>
          <h2>放弃未保存的更改？</h2>
          <p>离开后，这次对模型服务的修改将不会保留。</p>
          <div className={s.actions}>
            <button onClick={() => changeSection(modal.next)}>放弃更改</button>
            <button className={s.primary} data-initial="" onClick={dismiss}>
              继续编辑
            </button>
          </div>
        </Dialog>
      )}
      {modal?.kind === 'search' && (
        <Dialog wide label="跨库搜索" dismiss={dismiss} inactive={!!exit}>
          <Search
            {...{ api, vaults, openNote, openSettings, recent, history, dismiss }}
            refresh={library.refreshChecked}
            remember={(term) =>
              setHistory((list) => [term, ...list.filter((q) => q !== term)].slice(0, 3))
            }
          />
        </Dialog>
      )}
      {modal?.kind === 'vault' && (
        <Dialog
          label={modal.mode === 'new' ? '新建知识库' : '打开知识库'}
          dismiss={dismiss}
          inactive={!!exit}
        >
          {modal.mode === 'new' ? (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                const name = String(new FormData(e.currentTarget).get('name') ?? '').trim();
                if (name) void pick(name);
                else setVaultError('请输入知识库名称。');
              }}
            >
              <h2>新建知识库</h2>
              <label>
                知识库名称
                <input
                  data-initial=""
                  name="name"
                  placeholder="个人笔记"
                  required
                  autoComplete="off"
                  disabled={opening}
                  onChange={(event) => setHasVaultName(!!event.currentTarget.value.trim())}
                />
              </label>
              <p>选择存放位置后，将创建同名文件夹。</p>
              {vaultError && <p role="alert">{vaultError}</p>}
              <div className={s.actions}>
                <button type="button" onClick={dismiss} disabled={opening}>
                  取消
                </button>
                <button className={s.primary} disabled={opening || !hasVaultName}>
                  选择存放位置
                </button>
              </div>
            </form>
          ) : (
            <>
              <h2>打开知识库</h2>
              {vaultError ? (
                <>
                  <p role="alert">{vaultError}</p>
                  <div className={s.actions}>
                    <button onClick={dismiss}>取消</button>
                    <button onClick={() => void pick()}>重试</button>
                  </div>
                </>
              ) : (
                <p role="status">请选择知识库文件夹…</p>
              )}
            </>
          )}
        </Dialog>
      )}
      {modal?.kind === 'rename' && Rename && (
        <Dialog wide label="重命名笔记" dismiss={dismissTool} inactive={!!exit}>
          <Rename {...toolProps} {...modal.request} />
        </Dialog>
      )}
      {exit}
    </main>
  );
}
