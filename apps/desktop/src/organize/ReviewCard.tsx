import { useState } from 'react';
import type { Decision, Edit } from './markdown';
import { explain, fileName } from './common';
import { Pair } from './Frame';
import { kinds } from './Library';
import type { Destinations } from './TargetPicker';
import { Placement, originalExcerpt } from './Placement';
import type { Plan } from './review';
import type { Conclusion, OrganizePanelProps, Target } from './types';
import add from './assets/add.svg';
import expand from './assets/expand.svg';
import arrow from './assets/right.svg';
import fileIcon from './assets/file.svg';
import s from './panel.module.css';

interface Props extends Destinations, Pick<OrganizePanelProps, 'openNote'> {
  file: Plan;
  single: boolean;
  full: boolean;
  checked: boolean;
  onToggle: () => void;
  blocked: boolean;
  onChoose: (item: Conclusion, targets: Target[]) => void;
  onDecide: (id: string, decision: Decision) => void;
  onOrder: (next: number[]) => void;
  previous?: string;
}
const labels: Record<string, string> = {
  conflict: '已变更',
  draftConflict: '草稿',
  busy: '占用中',
  readOnly: '只读',
  noSpace: '空间不足',
  pending: '已暂缓',
  review: '待核对',
  staleNote: '已变更',
};

function Conflict({ edit, decide }: { edit: Edit; decide: (next: Decision) => void }) {
  if (!edit.conflict) return null;
  const { mode, condition } = edit.decision;
  return (
    <>
      <strong className={s.conflictTitle}>新说法与原文不同</strong>
      <Pair label="笔记原文">{edit.conflict.text}</Pair>
      <Pair label="对话中提到" tone="caution">
        {edit.item.text}
      </Pair>
      <strong>这条规则怎样处理？</strong>
      {(['keep', 'replace', 'condition'] as const).map((choice, i) => (
        <button
          key={choice}
          className={s.option}
          aria-pressed={mode === choice}
          onClick={() =>
            decide({
              ...edit.decision,
              mode: choice,
              condition: choice === 'condition' ? condition : undefined,
            })
          }
        >
          {['保留原文', '替换旧规则', '补充适用条件'][i]}
          <img src={arrow} alt="" />
        </button>
      ))}
      {mode === 'condition' && (
        <label>
          适用条件
          <textarea
            value={condition ?? ''}
            onChange={(e) => decide({ ...edit.decision, condition: e.target.value })}
            placeholder="输入适用条件，原规则将保留"
          />
        </label>
      )}
      {mode === 'replace' && edit.conflict.inTable && /[\r\n]/.test(edit.addition) && (
        <p className={s.caution}>多行文本不能直接替换表格内容。请改为在表格后补充适用条件。</p>
      )}
    </>
  );
}

function Order({
  structure,
  onOrder,
}: {
  structure: NonNullable<Plan['structure']>;
  onOrder: Props['onOrder'];
}) {
  const { labels, order } = structure;
  function move(position: number, delta: number) {
    const next = [...order];
    next.splice(position + delta, 0, ...next.splice(position, 1));
    onOrder(next);
  }
  return (
    <div className={s.form}>
      <strong>全文结构</strong>
      {!order.length && '没有可以移动的同级章节，保留原有结构。'}
      {order.map((idx, i) => (
        <div key={idx} className={s.row}>
          <span className={s.fill}>{labels[idx]}</span>
          <button disabled={i === 0} onClick={() => move(i, -1)}>
            上移
          </button>
          <button disabled={i === order.length - 1} onClick={() => move(i, 1)}>
            下移
          </button>
        </div>
      ))}
    </div>
  );
}

export function ReviewCard(props: Props) {
  const { file, single, full, onToggle, checked, blocked, onDecide, onChoose, openNote, previous } =
    props;
  const [expanded, setExpanded] = useState(false);
  const { edits, target, note, recovery, issue } = file;
  const vault = props.vaults.find((v) => v.id === target.vaultId);
  const location = [vault?.name ?? '原知识库', ...target.path.split('/').slice(0, -1)].join(' / ');
  const conflict = edits.some((e) => !!e.conflict);
  const name = fileName(target.path);
  const changed = previous !== undefined && previous !== note?.content;
  return (
    <article className={s.card}>
      <div className={s.row}>
        {conflict && !file.content ? (
          <h3 className={s.fill}>
            <img src={fileIcon} alt="" />
            {name}
          </h3>
        ) : (
          <label className={s.filename}>
            <input
              type="checkbox"
              aria-label={'选择写入，' + name + '，' + location}
              checked={checked}
              onChange={onToggle}
              disabled={blocked || !file.content}
            />
            <span>{name}</span>
          </label>
        )}
        {issue ? (
          <span className={s.warnTag}>{labels[issue] ?? '待核对'}</span>
        ) : (
          !full && (
            <button
              className={s.original}
              aria-expanded={expanded}
              aria-label={
                (expanded ? '收起' : target.noteId ? '查看原文' : '查看详情') + '，' + name
              }
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? '收起' : target.noteId ? '查看原文' : '查看详情'}
              <img src={expand} alt="" />
            </button>
          )
        )}
      </div>
      <div className={issue || conflict || full ? s.stack : s.indent}>
        <p className={s.meta}>
          {location}
          {single ? ' · 仅限本篇' : target.noteId === null ? ' · 新建' : ''}
        </p>
        {issue && (
          <>
            <div role="alert" className={s.caution}>
              {issue === 'pending' ? '本篇尚未写入，请重新检查。' : explain(issue)}
            </div>
            {file.detail && file.detail !== issue && (
              <p className={s.meta}>{explain(file.detail)}</p>
            )}
            {note && (
              <button className={s.link} onClick={() => openNote(note.info)}>
                打开这篇
              </button>
            )}
          </>
        )}
        {changed && <Pair label="原先的笔记">{previous}</Pair>}
        {file.recoveryCopy !== undefined && (
          <Pair label="写入时发现的另一份原文" tone="caution">
            {file.recoveryCopy}
          </Pair>
        )}
        {recovery && (
          <details open={issue === 'review'}>
            <summary>核对上次未完成的预览</summary>
            <Pair label="写入前的原文">{recovery.before ?? '新建笔记'}</Pair>
            <Pair label="当时拟写内容" tone="caution">
              {recovery.change.content}
            </Pair>
          </details>
        )}
        {(full || issue === 'review' || issue === 'conflict' || changed) && note && (
          <Pair label="当前笔记原文">{note.content || '空白笔记'}</Pair>
        )}
        {edits.map((edit, i) => {
          const { item, section, decision } = edit;
          const context = expanded && !issue ? originalExcerpt(edit) : '';
          const change = (d: Decision) => onDecide(item.id, d);
          return (
            <div key={item.id} className={s.stack}>
              {item.kind !== 'fact' && <p className={s.meta}>{kinds[item.kind]}</p>}
              {item.previous && (
                <Pair label={'更新前 · 第 ' + item.previous.version + ' 版'}>
                  {item.previous.text}
                </Pair>
              )}
              {target.noteId && !issue && section && (
                <p className={s.meta}>
                  「{section.label}」
                  {decision.mode === 'replace'
                    ? '替换原段落'
                    : section.table
                      ? '表格下方'
                      : '段落末尾'}
                </p>
              )}
              {context && context !== edit.conflict?.text && (
                <Pair label="原文片段">{context}</Pair>
              )}
              {edit.duplicate && (
                <div className={s.caution}>
                  原文已包含这条内容，请核对，避免重复增补。
                  {edits.length > 1 && decision.mode !== 'keep' && (
                    <button onClick={() => change({ mode: 'keep' })}>跳过这条</button>
                  )}
                </div>
              )}
              {!issue && <Conflict edit={edit} decide={change} />}
              {(!edit.conflict ||
                decision.mode === 'replace' ||
                decision.mode === 'condition' ||
                issue) && (
                <div className={s.addition}>
                  <img src={add} alt="" />
                  <div className={s.copy}>{edit.addition}</div>
                </div>
              )}
              {decision.mode === 'keep' && <p className={s.meta}>保留原文，本条不参与写入。</p>}
              <Placement
                {...props}
                index={i}
                decide={change}
                choose={(next) => onChoose(item, next)}
              />
            </div>
          );
        })}
        {file.structure && <Order structure={file.structure} onOrder={props.onOrder} />}
        {recovery && file.content && recovery.change.content !== file.content && (
          <p className={s.caution}>本次预览与上次拟稿不同，请展开未完成的预览核对补充内容。</p>
        )}
        {full && file.content && (
          <Pair label="全文重整预览" tone="positive">
            {file.content}
          </Pair>
        )}
        {expanded && !issue && (
          <details>
            <summary>{note ? '查看完整原文与预览' : '查看新建笔记全文'}</summary>
            {note && <Pair label="当前笔记原文">{note.content || '空白笔记'}</Pair>}
            {file.content && (
              <Pair label={note ? '更新后全文' : '新建笔记全文'} tone="positive">
                {file.content}
              </Pair>
            )}
          </details>
        )}
      </div>
    </article>
  );
}
