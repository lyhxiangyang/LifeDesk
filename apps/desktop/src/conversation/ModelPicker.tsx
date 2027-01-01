import { useId, type KeyboardEvent } from 'react';
import type { LocalAgent, Service } from '../assistant';
import { catalogModel } from '../assistant/choice';
import { assistantIssue, codexReady, useDiscovery } from '../assistant/discovery';
import { effortLabel, effortName, effortSummary, invalidEffort } from '../assistant/efforts';
import { codexEndpoint, validEndpoint } from '../assistant/endpoints';
import { modelLabel, serviceLabel, serviceDetails } from '../assistant/labels';
import { ProviderIcon } from '../assistant/ProviderIcon';
import { codexAccount } from '../shell/model';
import { presetFor } from '../shell/providers';
import { chatModel, disabledScope } from './context';
import { PickerMenu } from './PickerMenu';
import { running } from './session';
import { Button, Icon, type View } from './ui';
import s from './chat.module.css';

type Model = ReturnType<typeof chatModel>;

function modelName(service: Service, agent?: LocalAgent) {
  return (service.model === 'default' && catalogModel(agent, service.model)) || modelLabel(service);
}

function openOnArrow(event: KeyboardEvent<HTMLButtonElement>) {
  if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    event.preventDefault();
    event.currentTarget.click();
  }
}

export function ModelPicker({ view, model }: { view: View; model: Model }) {
  const {
    host,
    state: { current, settings, preparing, deleting, panel },
  } = view;
  const services = settings?.services ?? [];
  const { active, agent, options, stale, invalidModel, invalidLevel, issue } = model;
  const detection = useDiscovery(host.assistant, settings);
  const checkLocal = services.some((v) => v.endpoint === codexEndpoint);
  const local = active?.endpoint === codexEndpoint;
  const busy = running(current) || preparing || deleting || !!panel;
  const name = active ? modelName(active, agent) : '选择模型';
  const label = active && serviceLabel(active, services, true) + ' · ' + effortSummary(active);
  const details =
    label && active.model === 'default' && name !== '助手默认' ? label + ' · ' + name : label;
  const level = invalidLevel ? '强度失效' : effortName(active?.effort);
  // Before the first explicit check the capabilities are unknown. Opening
  // either picker can check this account, never on launch or focus.
  const unverified = local && !agent && detection.status === 'idle';
  const adjustable = !stale && !invalidModel && (unverified || invalidLevel || !!options.length);
  const levelTitle = unverified
    ? '检测 Codex 后选择推理强度'
    : adjustable
      ? '选择推理强度，当前为 ' + level
      : issue || '当前模型使用服务默认强度';
  return (
    <>
      <Button
        className={s.model}
        aria-label={details ? '选择模型，当前为 ' + details : '选择模型'}
        aria-haspopup={services.length ? 'menu' : undefined}
        aria-expanded={services.length ? view.modelOpen : undefined}
        data-model-trigger=""
        title={(details ?? '选择模型') + (checkLocal ? '，按需检测已配置的本机助手' : '')}
        disabled={busy}
        onClick={(event) => {
          if (view.modelOpen) return view.show(null);
          if (!services.length) return host.openSettings('services');
          if (checkLocal) void detection.checkMenu();
          view.show({ model: event.currentTarget });
        }}
        onKeyDown={openOnArrow}
      >
        <bdi className={s.ellipsis}>{name}</bdi>
        <Icon name="down" />
      </Button>
      <Button
        className={s.effort}
        aria-label={'选择推理强度，当前为 ' + level}
        aria-haspopup={adjustable ? 'menu' : undefined}
        aria-expanded={adjustable ? view.effortOpen : undefined}
        data-effort-trigger=""
        data-invalid={invalidLevel}
        title={levelTitle}
        disabled={busy || !adjustable}
        onClick={(event) => {
          if (view.effortOpen) return view.show(null);
          if (local) void detection.checkMenu();
          view.show({ effort: event.currentTarget });
        }}
        onKeyDown={openOnArrow}
      >
        <span>{level}</span>
        <Icon name="down" />
      </Button>
    </>
  );
}

function provider(service: Service) {
  const preset = presetFor(service.endpoint);
  return preset?.name === 'DeepSeek' ? 'DeepSeek API' : (preset?.name ?? 'API');
}

function ModelOptions({ view, hint }: { view: View; hint: string }) {
  const {
    host,
    session,
    state: { current, settings },
    show,
  } = view;
  const detection = useDiscovery(host.assistant, settings);
  const { active, stale } = chatModel(settings, current, host);
  const services = settings?.services ?? [];
  const local = services.filter((v) => v.endpoint === codexEndpoint);
  const apis = services.filter((v) => validEndpoint(v.endpoint));
  const agent = detection.current && detection.agents.find((a) => a.id === 'codex');
  const disabled = disabledScope(settings, current, host);
  const locked = current.scope.vaultId !== null || 'note' in host;
  const id = current.scope.conversationId;
  const close = () => show(null);

  function option(service: Service, model: string, codex?: LocalAgent) {
    const same = active?.id === service.id && active.recipientId === service.recipientId;
    const checked = !stale && same && active.model === model;
    const saved = service.model === model;
    const target = checked ? active : saved ? service : { ...service, model, effort: null };
    const { label, name, account, endpoint, suffix } = serviceDetails(target, services);
    const strength = effortSummary(target);
    const unavailable = invalidEffort(target, codex);
    const resolved = codex && model === 'default' && catalogModel(codex, model);
    const caption = modelLabel(target) + (resolved ? ' · ' + resolved : '');
    const source = serviceLabel(service, services);
    const shared = codex && (local.length > 1 || apis.some((api) => api.model === model));
    const description =
      label +
      (resolved ? ' · ' + resolved : '') +
      ' · ' +
      strength +
      (codex && source !== name ? ' · 服务 ' + source : '');
    return (
      <Button
        key={codex ? model : service.id}
        role="menuitemradio"
        aria-checked={checked}
        disabled={disabled || unavailable || (locked && !same)}
        aria-label={description}
        title={description}
        data-model={model}
        onClick={() => {
          session.selectService(id, service, model);
          close();
        }}
      >
        {!codex && <ProviderIcon name={provider(service)} size={16} />}
        <span>
          {codex ? (
            <bdi>{caption}</bdi>
          ) : (
            <>
              {name} · <bdi>{caption}</bdi>
              {suffix}
            </>
          )}
          {codex ? (
            (saved || checked) && (
              <small>
                {source} · {saved && !checked ? '服务设置 · ' : ''}
                {strength} · 联网
              </small>
            )
          ) : (
            <small>
              {account} · <bdi>{endpoint}</bdi> · {strength}
            </small>
          )}
          {unavailable && <small>当前推理强度已不可用，请重新选择</small>}
        </span>
        {shared && !saved && !checked && <small className={s.modelOrigin}>{source}</small>}
        {checked && <span aria-hidden="true">✓</span>}
      </Button>
    );
  }

  return (
    <>
      <div className={s.modelList}>
        <p id={hint}>
          {disabled
            ? '本库已停用 AI。'
            : locked
              ? '仅使用本库已授权的服务，可就地切换该服务的模型与推理强度。'
              : '仅切换本次对话，其他服务的回答与未授权资料不会带入。'}
        </p>
        {local.length > 0 && (
          <div role="group" aria-label="本机 AI 助手">
            <strong>本机 AI 助手</strong>
            {local.map((service) => {
              const name = serviceLabel(service, services);
              const account = codexAccount(
                service.account,
                local,
                agent ? agent.account : undefined,
              );
              if (!agent || !codexReady(agent) || agent.account !== service.account) {
                return (
                  <p key={service.id} role="status">
                    {name} · {account}
                    <br />
                    {assistantIssue(host.assistant, service) || '请重新检测 Codex。'}
                  </p>
                );
              }
              const models = new Set([service.model, ...agent.models]);
              if (catalogModel(agent, 'default')) models.add('default');
              return (
                <div key={service.id} role="group" aria-label={name + ' · ' + account}>
                  <div className={s.modelGroup}>
                    <ProviderIcon name="Codex" size={16} />
                    <span>
                      {name} · <bdi>{account}</bdi>
                    </span>
                  </div>
                  {Array.from(models, (model) => option(service, model, agent))}
                </div>
              );
            })}
          </div>
        )}
        {apis.length > 0 && (
          <div role="group" aria-label="自定义 API">
            <strong>自定义 API</strong>
            {apis.map((service) => option(service, service.model))}
          </div>
        )}
        {current.modelOverride && (
          <Button
            role="menuitem"
            onClick={() => {
              session.resetModel(id);
              close();
            }}
          >
            恢复跟随服务设置
          </Button>
        )}
        {!locked && current.selection && !disabled && (
          <Button
            role="menuitem"
            onClick={() => {
              session.selectService(id, null);
              close();
            }}
          >
            恢复跟随全局默认
          </Button>
        )}
        {local.length > 0 && (
          <Button
            role="menuitem"
            disabled={detection.status === 'checking'}
            onClick={() => void detection.check()}
          >
            重新检测 Codex
          </Button>
        )}
      </div>
      <div className={s.manageModels}>
        {(locked || disabled) && (
          <Button
            role="menuitem"
            onClick={() => {
              close();
              host.openSettings('scope');
            }}
          >
            AI 读取范围…
          </Button>
        )}
        <Button
          role="menuitem"
          onClick={() => {
            close();
            host.openSettings('services');
          }}
        >
          <Icon name="settings" />
          管理模型服务…
        </Button>
      </div>
    </>
  );
}

function EffortOptions({ view, hint }: { view: View; hint: string }) {
  const {
    host,
    session,
    state: { current, settings },
    show,
  } = view;
  const detection = useDiscovery(host.assistant, settings);
  const {
    service,
    active,
    agent,
    stale,
    invalidModel,
    invalidLevel,
    options,
    current: normal,
    issue,
  } = chatModel(settings, current, host);
  const id = current.scope.conversationId;
  const ready =
    active &&
    service &&
    !stale &&
    !invalidModel &&
    (active.endpoint !== codexEndpoint || (agent && detection.current));
  const available = ready && (options.length > 0 || invalidLevel);
  return (
    <div className={s.modelList}>
      <p id={hint}>{active && modelName(active, agent)} · 仅调整本次对话</p>
      {invalidLevel && (
        <p className={s.levelWarning} role="alert">
          当前推理强度已不可用，请重新选择
        </p>
      )}
      {current.modelOverride && service && current.modelOverride.model === service.model && (
        <Button
          role="menuitem"
          onClick={() => {
            session.resetModel(id);
            show(null);
          }}
        >
          <span>
            跟随服务设置
            <small>
              {modelLabel(service)} · {effortSummary(service)}
            </small>
          </span>
        </Button>
      )}
      {available ? (
        [null, ...options].map((effort) => {
          const checked = (active.effort ?? null) === effort;
          return (
            <Button
              key={effort ?? 'default'}
              role="menuitemradio"
              data-effort={effort ?? 'default'}
              aria-checked={checked}
              onClick={() => {
                session.selectEffort(id, service, active.model, effort);
                show(null);
              }}
            >
              <span>
                {effort === null
                  ? '模型默认' + (normal ? ' · ' + effortName(normal) : '')
                  : effortLabel(effort)}
              </span>
              {checked && <span aria-hidden="true">✓</span>}
            </Button>
          );
        })
      ) : (
        <>
          <p role="status">{issue || '当前模型使用服务默认强度'}</p>
          {!ready && !stale && detection.status !== 'checking' && (
            <Button role="menuitem" onClick={() => void detection.check()}>
              重新检测 Codex
            </Button>
          )}
          <Button role="menuitem" onClick={() => show(null)}>
            关闭
          </Button>
        </>
      )}
    </div>
  );
}

export function ModelMenu({
  view,
  anchor,
  effort = false,
}: {
  view: View;
  anchor: HTMLButtonElement;
  effort?: boolean;
}) {
  const hint = useId();
  const detection = useDiscovery(view.host.assistant, view.state.settings);
  return (
    <PickerMenu
      key={effort ? 'effort' : 'model'}
      label={effort ? '选择推理强度' : '选择模型'}
      anchor={anchor}
      hint={hint}
      checking={detection.status === 'checking'}
      current={detection.current}
      close={() => view.show(null)}
    >
      {effort ? (
        <EffortOptions view={view} hint={hint} />
      ) : (
        <ModelOptions view={view} hint={hint} />
      )}
    </PickerMenu>
  );
}
