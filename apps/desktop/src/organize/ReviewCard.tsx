import { useState } from 'react';
import type { Decision, Edit } from './markdown';
import { explain, fileName } from './common';
import { Pair } from './Frame';
import { kinds } from './Library';
import { TargetPicker, type Destinations } from './TargetPicker';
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
  const [targeting, setTargeting] = useState(false);
  const { edits, target, note, sections, recovery, issue } = file;
  const vault = props.vaults.find((v) => v.id === target.vaultId);
  const location = [vault?.name ?? '原知识库', ...target.path.split('/').slice(0, -1)].join(' / ');
  const conflict = edits.some((e) => !!e.conflict);
  const name = fileName(target.path);
  const showOriginal = full || expanded;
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
              onClick={() => setExpanded(!expanded)}
            >
              {expanded ? '收起' : target.noteId ? '查看原文' : '查看详情'}
              <img src={expand} alt="" />
            </button>
          )
        )}
      </div>
      <div className={issue || conflict || full ? s.stack : s.indent}>
        {single ? (
          <p className={s.meta}>{location} · 仅限本篇</p>
        ) : (
          <button
            className={s.location}
            title="更换写入目标"
            aria-expanded={targeting}
            aria-label={'更换写入目标，' + location}
            onClick={() => setTargeting(!targeting)}
          >
            {location}
            {target.noteId === null ? ' · 新建' : ''}
          </button>
        )}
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
        {(showOriginal || issue === 'review' || issue === 'conflict' || changed) && note && (
          <Pair label="当前笔记原文">{note.content || '空白笔记'}</Pair>
        )}
        {edits.map((edit, i) => {
          const { item, section, decision } = edit;
          const change = (d: Decision) => onDecide(item.id, d);
          return (
            <div key={item.id} className={s.stack}>
              {item.kind !== 'fact' && <p className={s.meta}>{kinds[item.kind]}</p>}
              {item.previous && (
                <Pair label={'更新前 · 第 ' + item.previous.version + ' 版'}>
                  {item.previous.text}
                </Pair>
              )}
              {!single && (targeting || showOriginal) && (
                <>
                  {edits.length > 1 && <p>{item.text}</p>}
                  <TargetPicker
                    {...props}
                    item={item}
                    index={file.members[i].index}
                    onChoose={(next) => onChoose(item, next)}
                  />
                </>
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
              {target.noteId && sections.length > 0 && (showOriginal || !section) && !issue && (
                <label className={s.meta}>
                  {section ? '调整位置' : '未能可靠定位，请选择增补章节'}
                  <select
                    aria-label={'增补章节 ' + name}
                    value={section?.start ?? ''}
                    onChange={(e) => change({ position: Number(e.target.value) })}
                  >
                    <option value="" disabled>
                      请选择章节
                    </option>
                    {sections.map((part, n) => (
                      <option key={part.start} value={part.start} disabled={!part.safe}>
                        {n + 1}. {part.label}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              {target.noteId &&
                (showOriginal || !section) &&
                !issue &&
                sections.some((s) => s.safe && s.paragraphs.length > 0) && (
                  <label className={s.meta}>
                    或指定段落
                    <select
                      aria-label={'指定段落 ' + name}
                      value={decision.paragraph ?? ''}
                      onChange={(e) => {
                        const start = Number(e.target.value);
                        const owner = sections.find((s) =>
                          s.paragraphs.some((p) => p.start === start),
                        );
                        if (owner) change({ position: owner.start, paragraph: start });
                      }}
                    >
                      <option disabled value="">
                        在指定段落后补充
                      </option>
                      {sections
                        .filter((s) => s.safe)
                        .flatMap((s) =>
                          s.paragraphs.map((p) => (
                            <option key={p.start} value={p.start}>
                              {s.label} · {p.text.slice(0, 48)}
                            </option>
                          )),
                        )}
                    </select>
                  </label>
                )}
              {showOriginal &&
                !edit.conflict &&
                !edit.duplicate &&
                section &&
                section.paragraphs.length > 0 &&
                !issue && (
                  <label className={s.meta}>
                    如有矛盾，请指定原文
                    <select
                      value=""
                      onChange={(e) =>
                        change({ ...decision, manualConflict: Number(e.target.value) })
                      }
                    >
                      <option value="" disabled>
                        选择需要处理的段落
                      </option>
                      {section.paragraphs.map((p) => (
                        <option key={p.start} value={p.start}>
                          {p.text.slice(0, 48)}
                        </option>
                      ))}
                    </select>
                  </label>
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
              {showOriginal && (
                <>
                  <p className={s.meta}>
                    {kinds[item.kind]} · 第 {item.version} 版
                  </p>
                  {item.quote && <Pair label="核对原句">{item.quote}</Pair>}
                  {!issue && (
                    <label>
                      继续补充
                      <textarea
                        value={decision.supplement ?? ''}
                        placeholder="输入后刷新下方预览"
                        onChange={(e) => change({ ...decision, supplement: e.target.value })}
                      />
                    </label>
                  )}
                  {!single && (
                    <details>
                      <summary>再写入一篇笔记</summary>
                      <TargetPicker
                        {...props}
                        item={item}
                        onChoose={(next) => onChoose(item, next)}
                      />
                    </details>
                  )}
                </>
              )}
            </div>
          );
        })}
        {file.structure && <Order structure={file.structure} onOrder={props.onOrder} />}
        {recovery && file.content && recovery.change.content !== file.content && (
          <p className={s.caution}>本次预览与上次拟稿不同，请展开未完成的预览核对补充内容。</p>
        )}
        {showOriginal && file.content && (
          <Pair
            label={full ? '全文重整预览' : target.noteId ? '更新后全文' : '新建笔记全文'}
            tone="positive"
          >
            {file.content}
          </Pair>
        )}
      </div>
    </article>
  );
}
