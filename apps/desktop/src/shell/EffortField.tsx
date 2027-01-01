import { useId, useState } from 'react';
import type { LocalAgent } from '../assistant';
import { effortLabel, effortsFor } from '../assistant/efforts';
import s from './ModelSettings.module.css';

export const staleEffort = '当前推理强度已不可用，请重新选择';

export function useEffort(
  initial: string | null | undefined,
  endpoint: string | null,
  model: string,
  agent?: LocalAgent,
) {
  const [value, setValue] = useState(initial ?? null);
  const [reset, setReset] = useState(false);
  const { options, current } = effortsFor(endpoint, model, agent);
  const invalid = value !== null && !options.includes(value);

  // Only an explicit destination/model edit may reset a choice. A fresh catalog
  // or a reopened service must leave an obsolete value visible for repair.
  function changeModel(next: string, address = endpoint) {
    if (value === null || (next === model && address === endpoint)) return;
    if (!effortsFor(address, next, agent).options.includes(value)) {
      setValue(null);
      setReset(true);
    }
  }
  function select(next: string) {
    setReset(false);
    setValue(next || null);
  }
  return { value, reset, options, current, invalid, changeModel, select };
}

export function EffortField({ effort }: { effort: ReturnType<typeof useEffort> }) {
  const { value, reset, options, current, invalid, select } = effort;
  const hint = useId();
  return (
    <div className={s.effort}>
      {options.length ? (
        <label>
          推理强度
          <select
            name="effort"
            aria-describedby={invalid || reset ? hint : undefined}
            value={invalid ? 'invalid' : (value ?? '')}
            onChange={(event) => select(event.target.value)}
          >
            <option value="">跟随模型默认{current && ' · ' + effortLabel(current)}</option>
            {invalid && (
              <option value="invalid" disabled>
                原强度不可用
              </option>
            )}
            {options.map((option) => (
              <option key={option} value={option}>
                {effortLabel(option)}
              </option>
            ))}
          </select>
        </label>
      ) : invalid ? (
        <button
          type="button"
          onClick={(event) => {
            event.currentTarget.form?.setAttribute('data-settings-draft', '');
            select('');
          }}
        >
          改用模型默认
        </button>
      ) : (
        <small>当前模型使用服务默认强度</small>
      )}
      {invalid && (
        <span className={s.warning} id={hint} role="alert">
          {staleEffort}
        </span>
      )}
      {reset && (
        <span className={s.warning} id={hint} role="status">
          原强度不可用，已改为模型默认
        </span>
      )}
    </div>
  );
}
