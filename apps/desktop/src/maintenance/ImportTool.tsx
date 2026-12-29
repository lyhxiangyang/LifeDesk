import { useState } from 'react';
import type { ToolProps } from '../shell/extensions';
import {
  operations,
  type ImportPreview,
  type ImportProgress,
  type ImportResult,
} from '../operations';
import { failure, readable } from './common';
import { planCopy, publishCopy } from './imports';
import { Notice, Panel, RecordsError, usePreview, useRecords, useTask } from './shared';
import { ImportDetails } from './ImportDetails';
import reportIcon from './icons/report.svg?no-inline';
import chevron from './icons/chevron.svg?no-inline';
import s from './maintenance.module.css';

const phases = {
  scan: '正在扫描原库',
  analyze: '正在核对文件与链接',
  copy: '正在复制文件',
  verify: '正在校验副本',
  publish: '正在完成导入',
};

function ImportStatus({
  progress,
  stopping,
  cancel,
}: {
  progress: ImportProgress | null;
  stopping: boolean;
  cancel: () => void;
}) {
  const publishing = progress?.phase === 'publish';
  const total = progress?.total;
  return (
    <>
      <div className={s.stack} role="status">
        <h3 tabIndex={-1} data-focus>
          {stopping
            ? '正在请求取消'
            : progress
              ? phases[progress.phase]
              : '请选择原库，再选择副本的存放位置'}
        </h3>
        {progress && (
          <span>
            已处理 {progress.completed}
            {total != null ? ' / ' + total : ''}
          </span>
        )}
        <progress
          aria-label="本阶段进度"
          value={total && progress ? progress.completed : undefined}
          max={total || undefined}
        />
        {publishing ? (
          <p>副本正在提交，请等待结果。</p>
        ) : (
          stopping && <p>如果已开始提交，将保留完整副本。系统选择窗口也可直接取消。</p>
        )}
      </div>
      <footer>
        <button type="button" disabled={publishing || stopping} onClick={cancel}>
          取消
        </button>
      </footer>
    </>
  );
}

type ImportIssue = ReturnType<typeof failure> & { destination?: string };

export function ImportFailure({ issue }: { issue: ImportIssue }) {
  return (
    <Notice warning={issue.code !== 'cancelled' || !!issue.partialDir}>
      <strong>{issue.code === 'cancelled' ? '已取消导入' : issue.message}</strong>
      {issue.path && (
        <p>
          相关文件 · <bdi>{issue.path}</bdi>
        </p>
      )}
      {issue.partialDir && (
        <p>
          未完成的副本已隔离在目标目录的 <bdi>{issue.partialDir}</bdi>
          ，请保留核对。再次导入请另选新位置。
        </p>
      )}
      {issue.destination && issue.code !== 'cancelled' && (
        <p>
          请核对导入报告和目标位置，避免重复导入。
          <br />
          <bdi>{issue.destination}</bdi>
        </p>
      )}
    </Notice>
  );
}

const readReports = () => operations.importReports();
const discard = (id: string) => operations.discardImport(id);

export function ImportTool({ api, run, refresh, onBrowse, close, vaults }: ToolProps) {
  const task = useTask();
  const plan = usePreview<ImportPreview>(discard);
  const reports = useRecords(readReports);
  const [folder, setFolder] = useState('');
  const [result, setResult] = useState<ImportResult | null>(null);
  const [progress, setProgress] = useState<ImportProgress | null>(null);
  const [stopping, setStopping] = useState(false);
  const [issue, setIssue] = useState<ImportIssue | null>(null);

  function back() {
    if (task.busy) return;
    plan.replace(null);
    setResult(null);
    setIssue(null);
    task.setError('');
    reports.reload();
  }
  function cancel() {
    if (progress?.phase === 'publish') return;
    task.cancel();
    setStopping(true);
  }
  function startImport() {
    const current = plan.preview;
    setIssue(null);
    setProgress(
      current ? { phase: 'copy', completed: 0, total: current.report.summary.sourceFiles } : null,
    );
    setStopping(false);
    void task.start(async (signal) => {
      const options = { signal, onProgress: setProgress };
      try {
        if (!current) {
          const next = await planCopy(run, folder, options);
          if (!next) {
            setIssue({ code: 'cancelled', message: '已取消导入' });
          } else plan.replace(next);
          return;
        }
        const token = plan.take();
        if (!token) return;
        const completed = await publishCopy({ run, refresh }, token.id, options);
        setResult(completed);
        setFolder('');
      } catch (e) {
        setIssue({ ...failure(e), destination: current?.destination });
        reports.reload();
      }
    });
  }
  const base = <p>只将副本导入知行空间，原 Obsidian 库保持不变。</p>;
  if (task.busy && !result)
    return (
      <Panel step="importing" onEscape={cancel}>
        {base}
        <ImportStatus progress={progress} stopping={stopping} cancel={cancel} />
      </Panel>
    );

  if (result) {
    const { destination } = result;
    const known = vaults.find((v) => v.root === destination);
    const registered = known ?? result.vault;
    function browse() {
      void task.start(async (signal) => {
        if (known) {
          onBrowse(known.id);
          return;
        }
        const selected = registered ?? (await run(() => api.pickVault()));
        if (!selected) return;
        try {
          await refresh();
        } catch {
          task.setError('副本已保留，知识库列表刷新失败。请重新打开知识库。');
          return;
        }
        if (!registered && selected.root !== destination) {
          task.setError('选择的目录和下方副本位置不一致。请核对后再打开。');
          return;
        }
        if (!signal.aborted) onBrowse(selected.id);
      });
    }
    return (
      <Panel step="result" onEscape={back}>
        <h3 tabIndex={-1} data-focus>
          {registered ? '导入报告' : '副本已保存，尚未添加到知识库'}
        </h3>
        {!registered && (
          <Notice warning>
            副本已完整保存，无需重复导入。点击「打开已有副本」，在系统窗口中选择下方目录。
          </Notice>
        )}
        {result.warnings.map((message, i) => (
          <Notice key={i} warning>
            {readable(message, '导入后有项目需要核对，请检查知识库和本机索引。')}
          </Notice>
        ))}
        {task.error && <Notice warning>{task.error}</Notice>}
        <ImportDetails result={result} />
        <footer>
          <button type="button" onClick={back} disabled={task.busy}>
            返回
          </button>
          <button type="button" className={s.primary} onClick={browse} disabled={task.busy}>
            {task.busy ? '正在刷新…' : registered ? '打开知识库' : '打开已有副本'}
          </button>
        </footer>
      </Panel>
    );
  }
  if (plan.preview)
    return (
      <Panel step="preview" onEscape={back}>
        {base}
        <ImportDetails result={plan.preview} />
        <footer>
          <button type="button" onClick={back}>
            取消
          </button>
          <button type="button" className={s.primary} onClick={startImport}>
            确认导入副本
          </button>
        </footer>
      </Panel>
    );
  return (
    <Panel step="setup">
      {base}
      <form
        className={s.stack}
        onSubmit={(event) => {
          event.preventDefault();
          startImport();
        }}
      >
        <label className={s.stack}>
          副本文件夹名称
          <input
            data-focus
            data-initial=""
            type="text"
            value={folder}
            placeholder="输入新的文件夹名称"
            required
            autoComplete="off"
            onChange={(e) => {
              setFolder(e.target.value);
              setIssue(null);
              task.setError('');
            }}
          />
        </label>
        <p>先选择原库，再选择存放副本的上级文件夹。核对并确认后才会复制。</p>
        {task.error && <Notice warning>{task.error}</Notice>}
        {issue && <ImportFailure issue={issue} />}
        <div>
          <button className={s.primary} type="submit">
            选择目录并预检
          </button>
        </div>
      </form>
      {reports.error && <RecordsError error={reports.error} reload={reports.reload} />}
      {reports.items.length > 0 && (
        <section className={s.stack}>
          <h3>导入报告</h3>
          <div>
            {reports.items.map((entry, i) => (
              <button
                key={i}
                type="button"
                className={s.record}
                onClick={() => {
                  setResult(entry);
                  task.setError('');
                }}
              >
                <img alt="" src={reportIcon} width={17} height={17} />
                <span>
                  <bdi>{entry.destination}</bdi>
                  <small>
                    {entry.report.summary.copiedFiles} 个文件 · {entry.report.diagnostics.length}{' '}
                    项提示
                    {!entry.vault && !vaults.some((v) => v.root === entry.destination)
                      ? ' · 副本未注册'
                      : ''}
                  </small>
                </span>
                <img alt="" src={chevron} width={14} height={14} />
              </button>
            ))}
          </div>
        </section>
      )}
      <footer>
        <button type="button" onClick={close}>
          返回
        </button>
      </footer>
    </Panel>
  );
}
