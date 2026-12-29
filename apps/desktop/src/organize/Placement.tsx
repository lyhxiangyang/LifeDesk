import { useState } from 'react';
import { fileName } from './common';
import { Pair } from './Frame';
import { kinds } from './Library';
import type { Decision, Edit } from './markdown';
import type { Plan } from './review';
import { TargetAdjustments, type Destinations } from './TargetPicker';
import type { Target } from './types';
import s from './panel.module.css';

interface Props extends Destinations {
  file: Plan;
  index: number;
  single: boolean;
  decide: (next: Decision) => void;
  choose: (next: Target[]) => void;
}

// Use one selector for a section boundary or a particular block. Both
// resolve to offsets in this preview, never to model-supplied ranges.
function Position({ file, index, decide }: Pick<Props, 'file' | 'index' | 'decide'>) {
  const { item, decision, section } = file.edits[index];
  const target = item.targets[file.members[index].index];
  const block = decision.position === undefined ? target.anchor : decision.paragraph;
  const value = !section ? '' : block == null ? 'end-' + section.start : 'block-' + block;
  return (
    <label className={s.meta}>
      {section ? '写入位置' : '未能可靠定位，请选择写入位置'}
      <select
        aria-label={'写入位置，' + fileName(target.path) + '，第 ' + (index + 1) + ' 条'}
        value={value}
        onChange={(e) => {
          const [kind, offset] = e.target.value.split('-');
          const start = Number(offset);
          const owner = file.sections.find(
            (part) =>
              part.safe &&
              (kind === 'end' ? part.start === start : part.blocks.some((p) => p.start === start)),
          );
          if (owner)
            decide({
              position: owner.start,
              paragraph: kind === 'block' ? start : undefined,
              supplement: decision.supplement,
            });
        }}
      >
        <option value="" disabled>
          请选择章节或段落
        </option>
        {file.sections.map((part, n) => (
          <optgroup key={part.start} label={n + 1 + '. ' + part.label} disabled={!part.safe}>
            <option value={'end-' + part.start}>{part.label} · 章节末尾</option>
            {part.blocks.map((p) => (
              <option key={p.start} value={'block-' + p.start}>
                {part.label} · {p.inTable ? '表格后' : '段落后'} · {p.text.slice(0, 48)}
              </option>
            ))}
          </optgroup>
        ))}
      </select>
    </label>
  );
}

export function Placement(props: Props) {
  const { file, index, single, decide, choose, vaults, catalogs, openSettings } = props;
  const destinations = { vaults, catalogs, openSettings };
  const edit = file.edits[index];
  const { item, decision, section } = edit;
  const [needsPosition] = useState(!section);
  const [opened, setOpened] = useState(false);
  const { issue, target } = file;
  const canLocate = !!target.noteId && !issue && file.sections.length > 0;
  const label = fileName(target.path) + '，第 ' + (index + 1) + ' 条';
  const original = section?.paragraphs ?? [];
  return (
    <>
      {canLocate && needsPosition && <Position {...props} />}
      <details
        className={s.adjust}
        onToggle={(e) => {
          if (e.currentTarget.open) setOpened(true);
        }}
      >
        <summary aria-label={'调整写入，' + label}>调整写入</summary>
        {opened && (
          <div className={s.stack}>
            {canLocate && !needsPosition && <Position {...props} />}
            {!issue && !edit.conflict && !edit.duplicate && original.length > 0 && (
              <label className={s.meta}>
                如有矛盾，请指定原文
                <select
                  aria-label={'指定矛盾原文，' + label}
                  value=""
                  onChange={(e) => decide({ ...decision, manualConflict: Number(e.target.value) })}
                >
                  <option value="" disabled>
                    选择需要处理的段落
                  </option>
                  {original.map((p) => (
                    <option key={p.start} value={p.start}>
                      {p.text.slice(0, 48)}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {decision.manualConflict !== undefined && (
              <button
                onClick={() =>
                  decide({
                    ...decision,
                    manualConflict: undefined,
                    condition: undefined,
                    mode: undefined,
                  })
                }
              >
                取消指定原文
              </button>
            )}
            {!issue && (
              <label>
                继续补充
                <textarea
                  aria-label={'继续补充，' + label}
                  value={decision.supplement ?? ''}
                  placeholder="补充内容将显示在预览中"
                  onChange={(e) => decide({ ...decision, supplement: e.target.value })}
                />
              </label>
            )}
            {!single && (
              <TargetAdjustments
                {...destinations}
                item={item}
                index={file.members[index].index}
                onChoose={choose}
              />
            )}
            <p className={s.meta}>
              {kinds[item.kind]} · 第 {item.version} 版
            </p>
            {item.quote && <Pair label="核对原句">{item.quote}</Pair>}
          </div>
        )}
      </details>
    </>
  );
}

// Keep a small verbatim excerpt beside the addition. The complete original
// and the complete proposed file can still be inspected together.
export function originalExcerpt({ section }: Edit) {
  if (!section) return '';
  const block = section.blocks.filter((b) => b.end <= section.end).at(-1);
  if (!block) return '';
  const lines = block.text.split(/\r\n?|\n/);
  const text = lines.length > 5 ? [lines[0], '…', ...lines.slice(-3)].join('\n') : block.text;
  if (text.length <= 152) return text;
  return (block.inTable ? lines[0].slice(0, 52) + '\n' : '') + '…' + text.slice(-96);
}
