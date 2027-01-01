import { useEffect, useState } from 'react';
import type { AssistantApi, CodexLimits, LocalAgent, SaveService, Service } from '../assistant';
import { codexReady, type useDiscovery } from '../assistant/discovery';
import { codexEndpoint } from '../assistant/endpoints';
import { assistantErrors } from '../assistant/errors';
import { EffortField, useEffort } from './EffortField';
import { codexAccount } from './model';
import s from '../App.module.css';
import m from './ModelSettings.module.css';

type Discovery = ReturnType<typeof useDiscovery>;

function validLimits(limits: CodexLimits, agent: LocalAgent) {
  return (
    limits?.account === agent.account &&
    Array.isArray(limits.windows) &&
    limits.windows.length > 0 &&
    limits.windows.length <= 2 &&
    limits.windows.every(
      (item, index, windows) =>
        item &&
        Number.isInteger(item.windowMinutes) &&
        item.windowMinutes > 0 &&
        item.windowMinutes <= 0xffffffff &&
        (!index || item.windowMinutes !== windows[0].windowMinutes) &&
        Number.isInteger(item.remainingPercent) &&
        item.remainingPercent >= 0 &&
        item.remainingPercent <= 100,
    )
  );
}

// Discovery is shared with chat. The optional limit snapshot is local to this
// page and bound to the specific manual check, including its account.
export function useCodexRefresh(assistant: AssistantApi, detection: Discovery) {
  const { status, agents, current, check } = detection;
  const agent = agents.find((item) => item.id === 'codex');
  const checking = status === 'checking' || status === 'idle';
  const [manual, setManual] = useState(false);
  const [limits, setLimits] = useState<CodexLimits & { agent: LocalAgent }>();
  function refresh() {
    if (checking || manual) return;
    setLimits(undefined);
    setManual(true);
    void check();
  }
  useEffect(() => {
    if (!manual || checking) return;
    if (!current || !codexReady(agent) || !assistant.codexLimits) {
      setManual(false);
      return;
    }
    let active = true;
    void assistant
      .codexLimits()
      .then((result) => {
        if (active && validLimits(result, agent))
          setLimits({ agent, account: result.account, windows: result.windows });
      })
      .catch(() => {
        // A missing quota must not invalidate the login or expose diagnostics.
      })
      .finally(() => {
        if (active) setManual(false);
      });
    return () => {
      active = false;
    };
  }, [manual, checking, current, agent, assistant]);
  return {
    agent,
    checking,
    refreshing: manual || checking,
    refresh,
    windows:
      current && limits && agent === limits.agent && agent.account === limits.account
        ? limits.windows
        : undefined,
  };
}

export function CodexDetails({
  detection,
  services,
}: {
  detection: Discovery;
  services: Service[];
}) {
  const { status, agents, reason, current } = detection;
  const agent = agents.find((item) => item.id === 'codex');
  function description() {
    if (status === 'idle' || status === 'checking') return '正在检测 Codex…';
    if (codexReady(agent))
      return (
        <>
          {current ? '已登录' : '上次检测'}　<bdi>{codexAccount(agent.account, services)}</bdi>
          {current ? '。点刷新可更新额度。' : '。请刷新以核对当前账号。'}
        </>
      );
    if (agent?.status === 'signedOut') return '尚未登录，请先在 Codex 登录后点击上方刷新。';
    if (agent?.status === 'unsupported') return assistantErrors.assistantUnsupported;
    if (agent || status === 'failed')
      return reason || '无法核实账号或运行环境，请检查安装与登录状态后刷新。';
    return '未检测到 Codex，安装并登录后可点击上方刷新。';
  }
  return (
    <>
      <small role="status">{description()}</small>
      <small>助手通过外部账号联网响应，并非本地离线推理。仅向已授权的接收方发送库内资料。</small>
      {agents
        .filter((item) => item.id !== 'codex')
        .map((item) => (
          <small key={item.id}>已检测到 {item.name}，当前版本暂不支持接入。</small>
        ))}
    </>
  );
}

export function CodexForm({
  agent,
  service,
  busy,
  save,
  cancel,
}: {
  agent: LocalAgent;
  service?: Service;
  busy: boolean;
  save(value: SaveService): void;
  cancel(): void;
}) {
  const models = [...new Set(['default', ...agent.models, agent.defaultModel].filter(Boolean))];
  const initial = service?.model ?? 'default';
  const [choice, setChoice] = useState(models.includes(initial) ? initial : '');
  const [custom, setCustom] = useState(models.includes(initial) ? '' : initial);
  const [error, setError] = useState('');
  const model = choice || custom.trim();
  const effort = useEffort(service?.effort, codexEndpoint, model, agent);
  const changed = service && service.account !== agent.account;
  return (
    <form
      className={m.form}
      aria-label={service ? '编辑 Codex' : '启用 Codex'}
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || !codexReady(agent) || effort.invalid) return;
        const data = new FormData(event.currentTarget);
        const name = String(data.get('name') ?? '').trim();
        if (!name || !/^[a-zA-Z0-9][\w.:-]{0,127}$/.test(model))
          return setError('请填写服务名称和有效的模型 ID。');
        setError('');
        save({
          id: service?.id ?? null,
          recipientId: service?.recipientId ?? null,
          name,
          account: agent.account,
          model,
          ...(effort.value && { effort: effort.value }),
          endpoint: codexEndpoint,
          apiKey: null,
          stream: false,
          price: null,
        });
      }}
    >
      <small>
        接收方　Codex · <bdi>{agent.account}</bdi>
      </small>
      {changed && (
        <p role="alert">
          原账号为 <bdi>{service.account}</bdi>。保存新账号后需要重新授权。
        </p>
      )}
      <fieldset disabled={busy}>
        <label className={m.full}>
          服务名称
          <input autoFocus name="name" required defaultValue={service?.name ?? 'Codex'} />
        </label>
        <label>
          可用模型
          <select
            name="modelChoice"
            value={choice}
            onChange={(event) => {
              const next = event.target.value;
              effort.changeModel(next || custom.trim());
              setChoice(next);
              setError('');
            }}
          >
            {models.map((model) => (
              <option value={model} key={model}>
                {model === 'default'
                  ? '助手默认' +
                    (agent.defaultModel && agent.defaultModel !== 'default'
                      ? ' · ' + agent.defaultModel
                      : '')
                  : model}
              </option>
            ))}
            <option value="">自填模型 ID</option>
          </select>
        </label>
        {!choice && (
          <label>
            模型 ID
            <input
              required
              name="model"
              spellCheck={false}
              value={custom}
              onChange={(event) => {
                effort.changeModel(event.target.value.trim());
                setCustom(event.target.value);
                setError('');
              }}
            />
          </label>
        )}
        <EffortField effort={effort} />
      </fieldset>
      <small>沿用本机登录，无需 API 密钥。保存不会发送测试请求或笔记。</small>
      {error && <p role="alert">{error}</p>}
      <div className={m.actions}>
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button type="submit" className={s.primary} disabled={busy || effort.invalid}>
          保存服务
        </button>
      </div>
    </form>
  );
}
