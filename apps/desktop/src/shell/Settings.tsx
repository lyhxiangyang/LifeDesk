import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import type { AssistantApi } from '../assistant';
import type { Library } from './library';
import type { ShellTools, ToolProps } from './extensions';
import { ModelSettings } from './ModelSettings';
import { Recovery } from './Recovery';
import { useIndex, useResource, type usePendingBatches } from './resources';
import { UsagePanel } from './UsagePanel';
import { Icon, mac, shortcut } from './ui';
import s from '../App.module.css';
import { sectionFor, sections, type Section } from './sections';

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
  newChat: () => void;
  globalSearch: () => void;
  goHome: () => void;
  goSchedule: () => void;
}

function General({
  select,
  state,
  tools,
  service,
}: Pick<SettingsProps, 'select' | 'state' | 'tools'> & { service: string }) {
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
    <>
      <p className={s.intro}>管理这台电脑上的知识库与使用偏好。</p>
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
      {row(
        'shortcuts',
        'edit',
        '键盘快捷键',
        '查看本机的输入、检索与预览按键。',
        mac ? 'macOS' : 'Windows',
      )}
      {row('services', 'chat', '模型服务', '连接自定义 API，设置默认模型。', service)}
      {tools.cleanup &&
        row(
          'attachments',
          'directory',
          '清理无引用附件',
          '检查无引用的图片，按需移入回收站。',
          '查看清单',
        )}
      {row('backup', 'directory', '备份与恢复', '保存本机状态，核对异常写入记录。', '查看记录')}
    </>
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
    <>
      {[
        ['搜索所有知识库', shortcut('K')],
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
    </>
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
  newChat,
  globalSearch,
  goHome,
  goSchedule,
}: SettingsProps) {
  const { api, vaults, openNote, close } = toolProps;
  const models = useResource(useCallback(() => assistant.settings(), [assistant]));
  const [serviceNotice, setServiceNotice] = useState('');
  const index = useIndex(api, state.scanning.length > 0);
  const [compact, setCompact] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const content = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    heading.current?.focus({ preventScroll: true });
    if (content.current) content.current.scrollTop = 0;
  }, [section]);
  const sectionsAvailable = (Object.keys(sections) as Section[]).filter(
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
  const indexed =
    !index.failed &&
    index.status &&
    !index.status.pending &&
    !index.status.error &&
    !index.rebuilding;
  return (
    <div className={s.settings} data-compact={compact}>
      <header className={s.toolbar} inert={busy}>
        {mac && (
          <div className={s.brand}>
            <Icon name="logo" size={17} />
            <strong>LifeDesk</strong>
            <span>知行空间</span>
          </div>
        )}
        <button className={s.icon} aria-label="切换设置导航" onClick={() => setCompact((v) => !v)}>
          <Icon name={mac ? 'directory' : 'menu'} size={16} />
        </button>
        <nav className={s.switcher} aria-label="主视图">
          <button onClick={goHome}>
            <Icon name="vault" size={14} />
            知识库
          </button>
          <button onClick={goSchedule}>
            <Icon name="calendar" size={14} />
            日程
          </button>
        </nav>
        <button className={s.searchBar} aria-label="搜索所有知识库" onClick={globalSearch}>
          <Icon name="search" size={14} />
          <span>搜索所有知识库</span>
          <kbd>{shortcut('K')}</kbd>
        </button>
        <button aria-label="通用设置" onClick={() => select('general')}>
          <Icon name="settings" size={16} />
        </button>
        <button className={s.new} aria-label="记下新知识" onClick={newChat}>
          <Icon name="new" size={14} />
          <span>记下新知识</span>
          <kbd>{shortcut('N')}</kbd>
        </button>
      </header>
      <div className={s.panes}>
        <nav className={s.sidebar} aria-label="设置导航" inert={busy}>
          <h2>
            <Icon name="settings" size={18} />
            设置
          </h2>
          {sectionsAvailable.map((key) => (
            <button
              key={key}
              title={sections[key][0]}
              aria-label={sections[key][0]}
              aria-current={key === section ? 'page' : undefined}
              onClick={() => select(key)}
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
          <button className={s.back} onClick={goHome} aria-label="返回知识库">
            <Icon name="back" size={14} />
            <span>返回知识库</span>
          </button>
        </nav>
        <div className={s.content} ref={content}>
          <div className={s.heading}>
            <h1 ref={heading} tabIndex={-1}>
              {sections[section][0]}
            </h1>
            <select
              className={s.mobile}
              disabled={busy}
              aria-label="设置分类"
              value={section}
              onChange={(e) => select(sectionFor(e.target.value, tools))}
            >
              {sectionsAvailable.map((key) => (
                <option key={key} value={key}>
                  {sections[key][0]}
                </option>
              ))}
            </select>
            <button className={s.icon} onClick={close} disabled={busy} aria-label="关闭设置">
              <Icon name="close" size={14} />
            </button>
          </div>
          {section === 'general' && <General {...{ state, tools, select, service }} />}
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
                key={section}
                assistant={assistant}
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
          {section === 'usage' && <UsagePanel {...{ assistant, index }} settings={models.value} />}
          {section === 'backup' && (
            <Recovery {...{ api, vaults, openNote, batches, recoverRename }} />
          )}
        </div>
      </div>
      <footer className={s.status} inert={busy}>
        {indexed ? (
          <>
            <Icon name="status" size={6} />
            本地索引正常
          </>
        ) : (
          <button className={s.link} onClick={() => select('usage')}>
            {index.failed || index.status?.error ? '索引异常' : '查看本地索引'}
          </button>
        )}
        <span>{vaults.length} 个知识库</span>
        {!state.scanning.length && !state.unavailable.length && (
          <>
            {' '}
            ·{' '}
            <span>
              {vaults.reduce((n, v) => n + (state.catalogs[v.id]?.notes.length ?? 0), 0)} 篇
            </span>
          </>
        )}
        <span>仅本地</span>
        <span>UTF-8　·　Markdown</span>
      </footer>
    </div>
  );
}
