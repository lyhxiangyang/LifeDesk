import { useCallback, useId, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import type { AssistantApi } from '../assistant';
import type { Library } from './library';
import type { ShellTools, ToolProps } from './extensions';
import { ModelSettings } from './ModelSettings';
import type { ProviderHandle } from './ProviderList';
import { Recovery } from './Recovery';
import { useIndex, useResource, type usePendingBatches } from './resources';
import { UsagePanel } from './UsagePanel';
import { composing, Icon, mac, shortcut } from './ui';
import s from '../App.module.css';
import {
  matchSections,
  sectionFor,
  sections,
  serviceTarget,
  targetName,
  type Section,
} from './sections';

interface SettingsProps {
  section: Section;
  select: (section: Section) => void;
  assistant: AssistantApi;
  toolProps: ToolProps;
  tools: ShellTools;
  busy: boolean;
  batches: ReturnType<typeof usePendingBatches>;
  recoverRename?: (batchId: string) => void;
  state: ReturnType<Library['snapshot']>;
  openVault: (mode: 'new' | 'open') => Promise<void>;
  searchRef: RefObject<HTMLInputElement | null>;
  onBusyChange: (busy: boolean) => void;
}

function SettingsSearch({
  searchRef,
  available,
  select,
  busy,
}: Pick<SettingsProps, 'searchRef' | 'busy'> & {
  available: Section[];
  select: (key: Section, query: string) => void;
}) {
  const listId = useId();
  const previous = useRef<HTMLElement | null>(null);
  const [query, setQuery] = useState('');
  const [index, setIndex] = useState(0);
  const [ime, setIme] = useState(false);
  const show = !busy && !ime && !!query.trim();
  const results = show ? matchSections(available, query) : [];
  const target = results.includes('services') && serviceTarget(query);
  const active = results[index] ?? results[0];
  const currentId = active && listId + active;

  useLayoutEffect(() => {
    if (currentId) document.getElementById(currentId)?.scrollIntoView?.({ block: 'nearest' });
  }, [currentId]);

  function clear() {
    setQuery('');
    searchRef.current?.focus();
  }
  function choose(key: Section) {
    if (busy) return;
    setQuery('');
    select(key, query);
  }

  return (
    <div
      className={s.settingsSearch}
      onFocus={(event) => {
        const from = event.relatedTarget;
        if (from instanceof HTMLElement && !event.currentTarget.contains(from)) {
          previous.current = from.closest('form, input, textarea, select') ? from : null;
        }
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) {
          previous.current = null;
          setIme(false);
          setQuery('');
        }
      }}
      onKeyDown={(event) => {
        if (busy || ime || composing(event.nativeEvent) || event.defaultPrevented) return;
        if (event.key === 'Escape') {
          if (query) clear();
          else if (previous.current?.isConnected) previous.current.focus();
          else return;
          event.preventDefault();
          event.stopPropagation();
          return;
        }
        if (
          event.target !== searchRef.current ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.shiftKey
        )
          return;
        if (event.key === 'Enter') {
          event.preventDefault();
          if (active && !event.repeat) choose(active);
        }
        if (active && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
          event.preventDefault();
          const step = event.key === 'ArrowDown' ? 1 : -1;
          setIndex((index + step + results.length) % results.length);
        }
      }}
    >
      <Icon name="search" size={16} />
      <input
        ref={searchRef}
        type="search"
        role="combobox"
        aria-label="搜索设置"
        aria-keyshortcuts="Control+k Meta+k"
        aria-autocomplete="list"
        aria-expanded={!!active}
        aria-controls={active ? listId : undefined}
        aria-activedescendant={currentId}
        placeholder="搜索设置…"
        autoComplete="off"
        spellCheck={false}
        value={query}
        disabled={busy}
        onCompositionStart={() => setIme(true)}
        onCompositionEnd={() => setIme(false)}
        onChange={(event) => {
          setQuery(event.currentTarget.value);
          setIndex(0);
        }}
      />
      {query ? (
        <button
          type="button"
          className={s.clearSearch}
          aria-label="清除搜索"
          disabled={busy}
          onMouseDown={(event) => event.preventDefault()}
          onClick={clear}
        >
          {show && !active ? '清除搜索' : <Icon name="close" size={14} />}
        </button>
      ) : (
        <kbd>{shortcut('K')}</kbd>
      )}
      {show &&
        (active ? (
          <div
            id={listId}
            className={s.matches}
            role="listbox"
            aria-label="设置搜索结果"
            onMouseDown={(event) => event.preventDefault()}
          >
            {results.map((key) => (
              <button
                type="button"
                key={key}
                id={listId + key}
                role="option"
                aria-selected={key === active}
                tabIndex={-1}
                onClick={() => choose(key)}
              >
                <Icon name={sections[key][1]} />
                {sections[key][0]}
                {key === 'services' && target && <small> › {targetName(target)}</small>}
              </button>
            ))}
          </div>
        ) : (
          <div className={s.matches} role="status">
            未找到相关设置
          </div>
        ))}
    </div>
  );
}

function General({
  select,
  state,
  tools,
  service,
  index,
}: Pick<SettingsProps, 'select' | 'state' | 'tools'> & {
  service: string;
  index: ReturnType<typeof useIndex>;
}) {
  const { vaults } = state;
  function row(section: Section, icon: string, label: string, description: string, detail: string) {
    return (
      <button className={s.option} onClick={() => select(section)}>
        <Icon name={icon} size={section === 'services' ? 15 : 17} />
        <span className={s.flex}>
          <strong>{label}</strong>
          <small>{description}</small>
        </span>
        <span>{detail}</span>
        <Icon name="chevron" size={14} />
      </button>
    );
  }
  return (
    <div className={s.settingsList}>
      {row(
        'vaults',
        'vaultRow',
        '本地知识库',
        vaults.map((v) => v.name).join('、') || '打开已有文件夹或新建知识库。',
        vaults.length + ' 个库',
      )}
      {tools.import &&
        row(
          'import',
          'import',
          '导入 Obsidian 笔记',
          '导入一次，后续在知行空间中独立编辑副本。',
          '查看详情',
        )}
      {row('scope', 'list', '整理与对话范围', '本篇对话只读取当前文件和本次对话。', '查看范围')}
      {row('shortcuts', 'edit', '键盘快捷键', '查看本机的输入、检索与预览按键。', '查看按键')}
      {row('services', 'chat', '模型服务', '接入本机 AI 助手或自定义 API，设置默认模型。', service)}
      {row(
        'usage',
        'usage',
        'AI 成本与索引',
        '查看请求用量、费用估算及本地索引状态。',
        index.failed || index.status?.error ? '索引异常' : '查看用量',
      )}
      {tools.cleanup &&
        row(
          'attachments',
          'directory',
          '清理无引用附件',
          '检查无引用的图片，按需移入回收站。',
          '查看清单',
        )}
      {row('backup', 'directory', '备份与恢复', '保存本机状态，核对异常写入记录。', '查看记录')}
    </div>
  );
}

function Vaults({
  state,
  toolProps,
  openVault,
  select,
  tools,
}: Pick<SettingsProps, 'state' | 'toolProps' | 'openVault' | 'select' | 'tools'>) {
  const { vaults, catalogs, scanning, unavailable } = state;
  function refresh(id?: string) {
    // The vault list displays listError and unavailable next to the retry.
    void toolProps.refresh(id).catch(() => {});
  }
  return (
    <>
      <div className={s.actions}>
        <button className={s.primary} onClick={() => void openVault('open')}>
          打开知识库
        </button>
        <button onClick={() => void openVault('new')}>新建知识库</button>
        {tools.import && <button onClick={() => select('import')}>导入 Obsidian 副本</button>}
        <button disabled={!!scanning.length} onClick={() => refresh()}>
          刷新全部
        </button>
      </div>
      <p>打开已有文件夹后，编辑会写回原目录。{tools.import && '想保持原库不变，请导入副本。'}</p>
      {state.listError && <p role="alert">暂时无法更新知识库列表，请重试。</p>}
      {vaults.map((v) => {
        const catalog = catalogs[v.id];
        const failed = unavailable.includes(v.id);
        const loading = scanning.includes(v.id);
        return (
          <section key={v.id} className={s.group}>
            <div className={s.row}>
              <div className={s.flex}>
                <strong>{v.name}</strong>
                <small>{v.root}</small>
              </div>
              {loading
                ? '正在扫描…'
                : failed
                  ? '无法读取'
                  : catalog
                    ? catalog.notes.length + ' 篇'
                    : ''}
              <button disabled={loading} onClick={() => refresh(v.id)}>
                {failed ? '重试' : '刷新'}
              </button>
              <button onClick={() => toolProps.onBrowse(v.id)}>浏览</button>
            </div>
            {failed && <p role="alert">请检查目录位置和访问权限。已有列表可能已过期。</p>}
            {!!catalog?.skipped.length && (
              <details className={s.details}>
                <summary>已跳过 {catalog.skipped.length} 项</summary>
                <pre>{catalog.skipped.join('\n')}</pre>
              </details>
            )}
          </section>
        );
      })}
    </>
  );
}

function Shortcuts() {
  return (
    <div className={s.settingsList}>
      {[
        ['工作区内搜索所有知识库', shortcut('K')],
        ['设置内搜索分类', shortcut('K')],
        ['新对话', shortcut('N')],
        ['设置', shortcut(',')],
        ['保存当前笔记', shortcut('S')],
        ['关闭当前标签', shortcut('W')],
        ['切换标签', shortcut('Tab')],
        ['切换编辑栏', 'F6'],
        ['选择搜索结果', '↑ / ↓'],
        ['打开所选结果', 'Enter'],
        ['在控件间移动', 'Tab / Shift + Tab'],
        ['关闭当前面板', 'Esc'],
      ].map(([label, keys]) => (
        <div className={s.row} key={label}>
          <span className={s.flex}>{label}</span>
          <kbd>{keys}</kbd>
        </div>
      ))}
    </div>
  );
}

export function Settings({
  section,
  select,
  assistant,
  state,
  tools,
  toolProps,
  busy,
  batches,
  recoverRename,
  openVault,
  searchRef,
  onBusyChange,
}: SettingsProps) {
  const { api, vaults, openNote, close } = toolProps;
  const models = useResource(useCallback(() => assistant.settings(), [assistant]));
  const [serviceNotice, setServiceNotice] = useState('');
  const index = useIndex(api, state.scanning.length > 0);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const providers = useRef<ProviderHandle>(null);
  const target = useRef<ReturnType<typeof serviceTarget>>(undefined);
  function revealTarget() {
    if (!target.current || section !== 'services' || !models.value) return;
    const match = target.current;
    target.current = undefined;
    // An asynchronous settings read must not move focus away from a new interaction.
    if (document.activeElement !== heading.current) return;
    const effort = match === 'effort' && content.current?.querySelector('select[name=effort]');
    if (effort instanceof HTMLElement) {
      effort.focus({ preventScroll: true });
      effort.scrollIntoView?.({ block: 'nearest' });
    } else providers.current?.reveal(match === 'effort' ? 'codex' : match);
  }
  function focusSection() {
    heading.current?.focus({ preventScroll: true });
    if (content.current) content.current.scrollTop = 0;
    revealTarget();
  }
  useLayoutEffect(focusSection, [section]);
  useLayoutEffect(revealTarget, [models.value]);

  function showSection(key: Section, query = '') {
    if (busy) return;
    target.current = key === 'services' ? serviceTarget(query) : undefined;
    if (key === section) focusSection();
    else select(key);
  }
  const available = (Object.keys(sections) as Section[]).filter(
    (key) => sectionFor(key, tools) === key,
  );
  const Import = tools.import,
    Cleanup = tools.cleanup;
  const service = models.failed
    ? '无法读取'
    : !models.value
      ? '读取中…'
      : (models.value.services.find((item) => item.id === models.value!.defaultServiceId)?.name ??
        (models.value.services.length ? '无默认服务' : '未配置'));
  const system = mac
    ? 'macOS'
    : typeof navigator !== 'undefined' && navigator.platform.startsWith('Win')
      ? 'Windows'
      : '';
  return (
    <div
      className={s.settings}
      data-settings={section}
      aria-busy={busy}
      onChangeCapture={(event) => {
        // The flag leaves with the form on save/cancel. No input values are copied.
        if (section === 'services' && event.target instanceof Element)
          event.target.closest('form')?.setAttribute('data-settings-draft', '');
      }}
    >
      <header className={s.toolbar} inert={busy}>
        <div className={s.settingsTitle}>
          <strong>设置</strong>
          {system && <small>{system}</small>}
        </div>
        <select
          className={s.mobile}
          disabled={busy}
          aria-label="设置分类"
          value={section}
          onChange={(event) => showSection(sectionFor(event.currentTarget.value, tools))}
        >
          {available.map((key) => (
            <option key={key} value={key}>
              {sections[key][0]}
            </option>
          ))}
        </select>
        <SettingsSearch {...{ searchRef, available, busy }} select={showSection} />
        <button
          className={s.leaveSettings}
          onClick={close}
          disabled={busy}
          aria-label="关闭设置"
          title="返回工作区"
        >
          <Icon name="back" size={16} />
          <span>返回</span>
          <Icon name="close" size={16} />
        </button>
      </header>
      <div className={s.panes}>
        <nav className={s.sidebar} aria-label="设置导航" inert={busy}>
          {available.map((key) => (
            <button
              key={key}
              disabled={busy}
              aria-label={sections[key][0]}
              aria-current={key === section ? 'page' : undefined}
              onClick={() => showSection(key)}
            >
              <Icon
                name={
                  sections[key][1] +
                  (key === section && (key === 'scope' || key === 'general') ? 'Active' : '')
                }
              />
              <span>{sections[key][0]}</span>
            </button>
          ))}
        </nav>
        <div className={s.content} ref={content}>
          <div className={s.settingsPanel}>
            <h1 ref={heading} data-initial="" tabIndex={-1}>
              {sections[section][0]}
            </h1>
            {section === 'general' && <General {...{ state, tools, select, service, index }} />}
            {section === 'vaults' && <Vaults {...{ state, toolProps, openVault, select, tools }} />}
            {section === 'shortcuts' && <Shortcuts />}
            {section === 'import' && Import && <Import {...toolProps} />}
            {section === 'attachments' && Cleanup && <Cleanup {...toolProps} />}
            {serviceNotice && (section === 'scope' || section === 'services') && (
              <p role="alert" className={s.notice}>
                {serviceNotice}
              </p>
            )}
            {(section === 'scope' || section === 'services') &&
              (models.value ? (
                <ModelSettings
                  ref={providers}
                  key={section}
                  assistant={assistant}
                  onBusyChange={onBusyChange}
                  settings={models.value}
                  vaults={vaults}
                  scope={section === 'scope'}
                  reload={(message = '') => {
                    setServiceNotice(message);
                    models.reload();
                  }}
                  select={select}
                />
              ) : models.failed ? (
                <p role="alert">
                  无法读取模型服务。<button onClick={models.reload}>重试</button>
                </p>
              ) : (
                <p>读取中…</p>
              ))}
            {section === 'usage' && (
              <UsagePanel {...{ assistant, index }} settings={models.value} />
            )}
            {section === 'backup' && (
              <Recovery {...{ api, vaults, openNote, batches, recoverRename }} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
