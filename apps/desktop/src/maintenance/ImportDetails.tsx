import { useMemo, useState } from 'react';
import type { ImportDiagnostic, ImportPreview, ImportResult } from '../operations';
import { size } from './common';
import s from './maintenance.module.css';

const reasons: Record<string, string> = {
  ambiguous: '找到多篇同名笔记',
  missing: '没有找到目标笔记',
  external: '外部链接，不读取库外内容',
  unsafePath: '路径不安全或超出原库范围',
  fragment: '含标题或块引用',
  embedded: '嵌入内容保留原文',
  unsupported: '链接格式无法安全转换',
  encoding: '无法识别文本编码',
  tooLarge: '文件过大，按原样复制',
  invalidImage: '无法核实图片格式，按原样复制',
  private: '配置、缓存、隐藏或回收项目',
  invalidName: '名称不可用',
  link: '文件系统链接',
  special: '特殊文件',
  outsideRoot: '原库之外的存储位置',
};

export function diagnosticReason(reason: string) {
  return Object.hasOwn(reasons, reason) ? reasons[reason] : '无法自动处理，请核对原文件';
}

export function isSkipped(item: ImportDiagnostic) {
  return ['private', 'invalidName', 'link', 'special', 'outsideRoot'].includes(item.reason);
}

function Diagnostics({ items }: { items: ImportDiagnostic[] }) {
  const [skips, review] = useMemo(
    () => [items.filter(isSkipped), items.filter((item) => !isSkipped(item))],
    [items],
  );
  const [skipped, setSkipped] = useState(!review.length);
  const [limit, setLimit] = useState(50);
  const [filter, setFilter] = useState('');
  if (!items.length) return null;
  const group = skipped ? skips : review;
  const filtered = filter ? group.filter((item) => item.reason === filter) : group;
  const choices = Array.from(new Set(group.map((item) => item.reason)));
  function choose(next: boolean) {
    setSkipped(next);
    setFilter('');
    setLimit(50);
  }
  return (
    <>
      <div className={s.row} role="group" aria-label="筛选清单">
        {review.length > 0 && (
          <button
            type="button"
            className={s.filter}
            aria-pressed={!skipped}
            onClick={() => choose(false)}
          >
            待核对 {review.length}
          </button>
        )}
        {skips.length > 0 && (
          <button
            type="button"
            className={s.filter}
            aria-pressed={skipped}
            onClick={() => choose(true)}
          >
            跳过的项目 {skips.length}
          </button>
        )}
        {choices.length > 1 && (
          <select
            value={filter}
            aria-label="按原因筛选"
            onChange={(e) => {
              setFilter(e.target.value);
              setLimit(50);
            }}
          >
            <option value="">全部原因</option>
            {choices.map((reason) => (
              <option key={reason} value={reason}>
                {diagnosticReason(reason)}
              </option>
            ))}
          </select>
        )}
      </div>
      <div className={s.table}>
        <table aria-label={skipped ? '跳过的项目' : '待核对的项目'}>
          <thead>
            <tr>
              <th>来源路径</th>
              {!skipped && <th>原文位置</th>}
              <th>{skipped ? '跳过原因' : '保留原因'}</th>
            </tr>
          </thead>
          <tbody>
            {filtered.slice(0, limit).map(({ path, range, reason }, idx) => (
              <tr key={idx}>
                <td>
                  <bdi>{path}</bdi>
                </td>
                {!skipped && (
                  <td>
                    {range
                      ? '第 ' + (range.startUtf16 + 1) + '–' + range.endUtf16 + ' 位'
                      : '整个文件'}
                  </td>
                )}
                <td>{diagnosticReason(reason)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {filtered.length > limit && (
        <div>
          <button type="button" className={s.link} onClick={() => setLimit(limit + 50)}>
            显示更多（还有 {filtered.length - limit} 项）
          </button>
        </div>
      )}
    </>
  );
}

export function ImportDetails({ result }: { result: ImportPreview | ImportResult }) {
  const preview = 'id' in result;
  const { summary, diagnostics } = result.report;
  return (
    <>
      <div className={s.row}>
        <h3 tabIndex={-1} data-focus>
          {preview
            ? '核对导入内容 · ' + result.sourceName
            : '已复制 ' + summary.copiedFiles + ' 个文件'}
        </h3>
        <span className={s.badge}>{summary.notes} 篇笔记</span>
        <span className={s.count}>跳过 {summary.skipped} 项</span>
      </div>
      <div>
        <p>
          副本位置 · <bdi>{result.destination}</bdi>
        </p>
        <small>
          原库纳入 {summary.sourceFiles} 个文件（{size(summary.sourceBytes)}）
          {preview &&
            ' · 需要 ' + size(summary.requiredBytes) + ' · 可用 ' + size(summary.availableBytes)}
        </small>
      </div>
      <p>
        {summary.convertedLinks} 条可唯一定位的链接{preview ? '将' : '已'}
        转换为相对路径，保留链接文字和附件目录。
        {diagnostics.length > 0 && '其余问题可在导入报告中复查。'}
      </p>
      <Diagnostics items={diagnostics} />
    </>
  );
}
