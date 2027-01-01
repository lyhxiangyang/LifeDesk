import { useCallback, useEffect, useState } from 'react';
import { assistant as defaultAssistant } from '../assistant';
import { inspectReference, sameRef } from './memory';
import type { MemoryReferencesProps, SelectedMemory } from './types';
import { Pair } from './Frame';
import s from './panel.module.css';

type Checked = Awaited<ReturnType<typeof inspectReference>>;

function Reference({
  api,
  assistant = defaultAssistant,
  recipientId,
  vaultIds,
  value,
  onRemove,
  onUpdate,
}: Pick<MemoryReferencesProps, 'api' | 'assistant' | 'recipientId' | 'vaultIds'> & {
  value: SelectedMemory;
  onRemove: () => void;
  onUpdate: (next: SelectedMemory) => void;
}) {
  const [result, setResult] = useState<Checked>();
  const [tick, setTick] = useState(0);
  const recheck = useCallback(() => setTick((t) => t + 1), []);
  useEffect(() => {
    let live = true;
    const check = async () => {
      try {
        const next = await inspectReference(api, value, await assistant.settings());
        if (live) setResult(next);
      } catch {
        if (live) setResult(null);
      }
    };
    void check();
    window.addEventListener('focus', recheck);
    window.addEventListener('lifedesk:memory-change', recheck);
    return () => {
      live = false;
      window.removeEventListener('focus', recheck);
      window.removeEventListener('lifedesk:memory-change', recheck);
    };
  }, [api, assistant, value.memoryId, value.itemId, value.version, value.text, tick, recheck]);
  const withheld =
    result &&
    ((recipientId !== undefined && recipientId !== result.item.recipientId) ||
      (vaultIds && result.item.sourceVaults.some((id) => !vaultIds.includes(id))));
  const changed = result && !sameRef(result.current, value);
  return (
    <div className={s.ref}>
      <div className={s.row}>
        <strong className={s.fill}>
          {result?.source.title ?? '引用的记忆'}
          {changed ? '有更新' : ''}
        </strong>
        {(result === null || withheld) && <span className={s.warnTag}>未发送</span>}
        {!changed && <button onClick={onRemove}>移除引用</button>}
      </div>
      {result === undefined && '正在核实来源…'}
      {result === null && (
        <div role="status">
          来源已删除、停用或无法核实授权。这条记忆和它的摘要不会随下条消息发送。
        </div>
      )}
      {withheld && <div role="status">这条记忆不在当前服务获准的范围内，不会随消息发送。</div>}
      {result && !changed && <div className={s.copy}>{result.current.text}</div>}
      {changed && (
        <>
          <Pair label="原来引用的内容">{value.text}</Pair>
          <Pair label="更新后的内容" tone="positive">
            {result.current.text}
          </Pair>
          <p>之前的消息保持原样。旧版已失效，确认前不发送新版。</p>
          <div className={s.row}>
            <button onClick={onRemove}>移除引用</button>
            <button
              className={s.primary}
              onClick={async () => {
                const latest = await assistant
                  .settings()
                  .then((settings) => inspectReference(api, value, settings))
                  .catch(() => null);
                if (
                  latest &&
                  sameRef(latest.current, result.current) &&
                  latest.current.text === result.current.text
                )
                  onUpdate(latest.current);
                else setResult(latest);
              }}
            >
              改用新版
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export function MemoryReferences({ references, onChange, ...context }: MemoryReferencesProps) {
  if (!references.length) return null;
  return (
    <div className={s.references} aria-label="本次引用的记忆">
      {references.map((ref, i) => (
        <Reference
          {...context}
          key={JSON.stringify([ref.memoryId, ref.itemId, ref.version])}
          value={ref}
          onRemove={() => onChange(references.filter((_, index) => i !== index))}
          onUpdate={(value) => onChange(references.map((r, index) => (i === index ? value : r)))}
        />
      ))}
    </div>
  );
}
