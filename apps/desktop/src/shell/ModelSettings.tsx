import {
  useEffect,
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type FormEvent,
  type Ref,
} from 'react';
import type { AssistantApi, SaveService, Service, Settings } from '../assistant';
import {
  assistantIssue,
  codexReady,
  invalidateAssistant,
  useDiscovery,
} from '../assistant/discovery';
import { assistantErrors } from '../assistant/errors';
import { effortSummary, invalidEffort } from '../assistant/efforts';
import { apiEndpoint, apiPresets, codexEndpoint, validEndpoint } from '../assistant/endpoints';
import { modelLabel, serviceLabel } from '../assistant/labels';
import type { VaultInfo } from '../bridge';
import { EffortField, staleEffort, useEffort } from './EffortField';
import { CodexForm } from './LocalAssistants';
import { ProviderIcon } from '../assistant/ProviderIcon';
import { ProviderList, type ProviderHandle } from './ProviderList';
import { presetFor, providerFor, type Configurable } from './providers';
import { codexAccount, routingFor } from './model';
import { Icon, codeOf, composing } from './ui';
import s from '../App.module.css';
import m from './ModelSettings.module.css';

export function serviceMessage(code: string, local = false) {
  if (
    code === 'assistantSignedOut' ||
    code === 'assistantUnsupported' ||
    code === 'invalidModelSettings'
  )
    return assistantErrors[code];
  if (
    local &&
    ['unauthorized', 'credentialMissing', 'recipientChanged', 'unconfigured'].includes(code)
  )
    return '请核对 Codex 当前登录账号和模型权限，重新检测并确认接收方。';
  switch (code) {
    case 'ok':
      return '成功';
    case 'cancelled':
      return '已取消';
    case 'offline':
      return '无法连接，请检查网络和服务地址。';
    case 'timeout':
      return '请求超时，请稍后手动重试。';
    case 'credentialStore':
      return '无法访问系统凭据库，请检查权限。';
    case 'credentialMissing':
    case 'unauthorized':
      return '凭据不可用，请检查账户并重新输入密钥。';
    case 'recipientChanged':
    case 'state':
      return '服务配置已变化或无法读取，请重新加载后核对。';
    case 'permissionDenied':
      return '未获得授权，请核对接收方和读取范围。';
    case 'invalidEndpoint':
    case 'redirect':
      return '地址不可用，请填写最终接收请求的完整 HTTPS 地址。';
    case 'rateLimited':
      return '服务已限流，请稍后手动重试。';
    case 'invalidInput':
      return '请检查服务名称、接口、模型和计价。';
    case 'incomplete':
    case 'invalidResponse':
      return '返回内容不完整或格式不兼容。';
    default:
      return '请求未完成，请检查服务配置后重试。';
  }
}

function ServiceForm({
  service,
  deepseek,
  save,
  cancel,
  busy,
}: {
  service?: Service;
  deepseek: boolean;
  save: (value: SaveService) => void;
  cancel: () => void;
  busy: boolean;
}) {
  const [error, setError] = useState('');
  const [priced, setPriced] = useState(!!service?.price);
  const initial = deepseek ? apiPresets.find((item) => item.name === 'DeepSeek') : undefined;
  const [name, setName] = useState(service?.name ?? initial?.name ?? '');
  const [model, setModel] = useState(service?.model ?? initial?.model ?? '');
  const [address, setAddress] = useState(
    service && validEndpoint(service.endpoint) ? service.endpoint : (initial?.base ?? ''),
  );
  const [base, setBase] = useState(!service);
  const [preset, setPreset] = useState(initial?.name ?? '');
  const [account, setAccount] = useState(service?.account ?? '');
  const secret = useRef<HTMLInputElement>(null);
  const addressField = useRef<HTMLInputElement>(null);
  const endpoint = apiEndpoint(address, base);
  const effort = useEffort(service?.effort, endpoint, model.trim());
  const replaced = service && (endpoint !== service.endpoint || account.trim() !== service.account);
  function changeAddress(text: string, asBase: boolean, nextModel = model) {
    if (secret.current) secret.current.value = '';
    effort.changeModel(nextModel.trim(), apiEndpoint(text, asBase));
    setError('');
    setPreset('');
    setAddress(text);
    setBase(asBase);
  }
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !secret.current || effort.invalid) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    if (!endpoint) return setError(serviceMessage('invalidEndpoint'));
    if (!field('name') || !account.trim() || !model.trim())
      return setError('请填写服务名称、账户与模型。');
    if ((!service || replaced) && !secret.current.value.trim())
      return setError('请为这个接收方输入密钥。');
    const price = priced
      ? {
          currency: field('currency').toUpperCase(),
          version: field('version'),
          inputPerMillion: Number(field('input')),
          outputPerMillion: Number(field('output')),
        }
      : null;
    if (
      price &&
      (!/^[A-Z]{3}$/.test(price.currency) ||
        !price.version ||
        !field('input') ||
        !field('output') ||
        ![price.inputPerMillion, price.outputPerMillion].every((n) => Number.isFinite(n) && n >= 0))
    )
      return setError('请填写三位货币代码、计价版本及非负单价，或取消计价。');
    const apiKey = secret.current.value.trim() || null;
    secret.current.value = '';
    setError('');
    save({
      id: service?.id ?? null,
      recipientId: service?.recipientId ?? null,
      name: field('name'),
      account: account.trim(),
      endpoint,
      model: model.trim(),
      ...(effort.value && { effort: effort.value }),
      apiKey,
      price,
      stream: data.has('stream'),
    });
  };
  return (
    <form
      className={m.form}
      aria-label={service ? '编辑自定义 API' : '添加自定义 API'}
      autoComplete="off"
      onSubmit={submit}
    >
      <small>仅支持兼容 Chat Completions 的文本接口。请勿在地址中填写密钥或账户。</small>
      <fieldset disabled={busy}>
        <label>
          服务预设
          <select
            autoFocus
            name="preset"
            value={preset}
            onChange={(e) => {
              const next = apiPresets.find((p) => p.name === e.target.value);
              changeAddress(next?.base ?? '', true, next?.model);
              if (next) {
                setPreset(next.name);
                if (!name.trim() || name === preset) setName(next.name);
                setModel(next.model);
              }
            }}
          >
            <option value="">自定义</option>
            {apiPresets.map((item) => (
              <option key={item.name}>{item.name}</option>
            ))}
          </select>
        </label>
        <label>
          地址类型
          <select
            name="addressType"
            value={base ? 'base' : 'full'}
            onChange={(e) => {
              const asBase = e.target.value === 'base';
              changeAddress(asBase ? address : (endpoint ?? address), asBase);
            }}
          >
            <option value="base">Base URL</option>
            <option value="full">完整 HTTPS 地址</option>
          </select>
        </label>
        <label className={m.full}>
          {base ? 'Base URL' : '完整 HTTPS 地址'}
          <input
            ref={addressField}
            type="url"
            required
            spellCheck={false}
            placeholder={
              base ? 'https://example.com/v1' : 'https://example.com/v1/chat/completions'
            }
            value={address}
            onChange={(e) => changeAddress(e.target.value, base)}
          />
        </label>
        <small className={m.full}>
          {endpoint ? (
            <>
              最终接收地址　<bdi>{endpoint}</bdi>
            </>
          ) : base ? (
            '填写含版本路径的 HTTPS 基础地址，将自动补全 /chat/completions。'
          ) : (
            '填写服务商提供的完整 HTTPS 路径，不会自动追加路径。'
          )}
          {preset && ' 请核对账号支持的模型和地址。'}
        </small>
        <label>
          服务名称
          <input name="name" required value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          账户或租户
          <input
            name="account"
            required
            spellCheck={false}
            value={account}
            onChange={(e) => {
              if (secret.current) secret.current.value = '';
              setAccount(e.target.value);
            }}
          />
        </label>
        <label>
          模型名称
          <input
            name="model"
            required
            spellCheck={false}
            value={model}
            onChange={(e) => {
              effort.changeModel(e.target.value.trim());
              setModel(e.target.value);
            }}
          />
        </label>
        <EffortField effort={effort} />
        <label className={m.full}>
          API 密钥
          <input
            ref={secret}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            required={!service || !!replaced}
            placeholder={service && !replaced ? '留空保留原密钥' : '输入新密钥'}
          />
        </label>
        <small className={m.full}>
          密钥只保存到系统凭据库。{service && '更换地址、账户或密钥会改变接收方，需重新授权。'}
        </small>
        <label className={m.check}>
          <input name="stream" type="checkbox" defaultChecked={service?.stream ?? true} />
          流式响应
        </label>
        <label className={m.check}>
          <input type="checkbox" checked={priced} onChange={(e) => setPriced(e.target.checked)} />
          设置用量单价
        </label>
        {priced && (
          <>
            <label>
              币种代码
              <input
                name="currency"
                required
                maxLength={3}
                defaultValue={service?.price?.currency}
              />
            </label>
            <label>
              计价版本
              <input name="version" required defaultValue={service?.price?.version} />
            </label>
            <label>
              输入单价 / 百万 token
              <input
                type="number"
                min="0"
                step="any"
                required
                name="input"
                defaultValue={service?.price?.inputPerMillion}
              />
            </label>
            <label>
              输出单价 / 百万 token
              <input
                type="number"
                min="0"
                step="any"
                required
                name="output"
                defaultValue={service?.price?.outputPerMillion}
              />
            </label>
          </>
        )}
      </fieldset>
      {error && <p role="alert">{error}</p>}
      <div className={m.actions}>
        {endpoint && (
          <button
            type="button"
            className={s.link + ' ' + m.receiver}
            disabled={busy}
            onClick={() => addressField.current?.focus()}
          >
            核对接收方 <bdi>{new URL(endpoint).host}</bdi>
          </button>
        )}
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button className={s.primary} disabled={busy || effort.invalid} type="submit">
          保存服务
        </button>
      </div>
    </form>
  );
}

function RouteRow({
  vault,
  settings,
  busy,
  apply,
  detected,
}: {
  vault?: VaultInfo;
  settings: Settings;
  busy: boolean;
  apply: (value: string) => void;
  detected?: string;
}) {
  const binding = settings.bindings.find((b) => b.vaultId === vault?.id);
  const initial = vault
    ? binding?.mode === 'service'
      ? (binding.serviceId ?? 'disabled')
      : (binding?.mode ?? 'default')
    : (settings.defaultServiceId ?? '');
  const [choice, setChoice] = useState(initial);
  const target = choice === 'default' ? settings.defaultServiceId : choice;
  const service = settings.services.find((item) => item.id === target);
  const label = vault?.name ?? '全局默认';
  const description = useId();
  const full = service && serviceLabel(service, settings.services, true);
  const compact = service && !vault && choice === initial && service.endpoint === codexEndpoint;
  return (
    <div className={m.route}>
      <div className={s.flex}>
        <strong>{label}</strong>
        {service && (
          <small id={description} title={full}>
            {compact
              ? [
                  modelLabel(service),
                  codexAccount(service.account, settings.services, detected),
                ].join(' · ')
              : full}{' '}
            · {effortSummary(service)}
          </small>
        )}
        {choice === 'default' && !service && <small>全局默认未配置</small>}
      </div>
      <div className={m.routing}>
        <select
          aria-label={label + '的模型服务'}
          aria-describedby={service ? description : undefined}
          disabled={busy}
          value={choice}
          onChange={(e) => setChoice(e.target.value)}
        >
          {vault ? (
            <>
              <option value="default">跟随全局默认</option>
              <option value="disabled">停用 AI</option>
            </>
          ) : (
            <option value="">不使用默认服务</option>
          )}
          {settings.services.map((item) => (
            <option
              key={item.id}
              value={item.id}
              title={serviceLabel(item, settings.services, true)}
            >
              {serviceLabel(item, settings.services)}
            </option>
          ))}
        </select>
        {choice !== initial && (
          <button type="button" className={s.primary} disabled={busy} onClick={() => apply(choice)}>
            保存选择
          </button>
        )}
      </div>
    </div>
  );
}

// Settings reloads by unmounting this panel. Keep the focus request only for
// the same containing settings view, without putting recipient IDs in the DOM.
const focusAfterSave = new WeakMap<HTMLElement, string>();

export function ModelSettings({
  ref,
  assistant,
  settings,
  vaults,
  scope,
  reload,
  select,
  onBusyChange,
}: {
  ref?: Ref<ProviderHandle>;
  assistant: AssistantApi;
  settings: Settings;
  vaults: VaultInfo[];
  scope: boolean;
  reload: (message?: string) => void;
  select: (section: 'usage' | 'scope' | 'services') => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [editing, setEditing] = useState<Service | Configurable | null>(null);
  const [removing, setRemoving] = useState<Service | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [testing, setTesting] = useState<Service | null>(null);
  const [stopping, setStopping] = useState(false);
  const pending = useRef<(() => void) | null>(null);
  const panel = useRef<HTMLDivElement>(null);
  const list = useRef<ProviderHandle>(null);
  useImperativeHandle(ref, () => ({
    reveal(provider) {
      // A cross-section search must never unmount the user's draft.
      if (editing || removing) {
        panel.current
          ?.querySelector<HTMLElement>('form :enabled:not(fieldset), [role=group] button')
          ?.focus();
      } else list.current?.reveal(provider);
    },
  }));
  const trigger = useRef<HTMLButtonElement | null>(null);
  const request = useRef<string | null>(null);
  const detection = useDiscovery(assistant, settings);
  const { check, agents } = detection;
  const codex = agents.find((agent) => agent.id === 'codex');
  useEffect(() => {
    if (!scope) void check();
  }, [check, scope]);
  useEffect(
    () => () => {
      pending.current?.();
      pending.current = null;
      const id = request.current;
      request.current = null;
      if (id) void assistant.cancel(id).catch(() => {});
    },
    [assistant],
  );
  useLayoutEffect(() => {
    if (editing || removing) return;
    const parent = panel.current?.parentElement;
    const saved = parent && focusAfterSave.get(parent);
    if (parent) focusAfterSave.delete(parent);
    const service = saved && settings.services.find((item) => item.id === saved);
    if (service) list.current?.reveal(providerFor(service), service);
    else trigger.current?.focus();
    trigger.current = null;
  }, [editing, removing, settings]);

  function begin() {
    if (pending.current) return false;
    pending.current = () => onBusyChange?.(false);
    onBusyChange?.(true);
    setBusy(true);
    setNotice('');
    return true;
  }
  function finish() {
    pending.current?.();
    pending.current = null;
    setBusy(false);
  }
  async function change(run: () => Promise<unknown>, local = false) {
    if (!begin()) return;
    try {
      await run();
      if (local) invalidateAssistant(assistant);
      setEditing(null);
      setRemoving(null);
      reload();
    } catch (error) {
      const code = codeOf(error);
      if (local) invalidateAssistant(assistant, code);
      // Removing the old credential may fail after its routing was revoked.
      if (code === 'credentialStore' || code === 'state' || code === 'recipientChanged') {
        const current = await assistant.settings().catch(() => null);
        if (current?.revision !== settings.revision) {
          reload('服务配置已变化或无法核实，请重新核对。' + serviceMessage(code, local));
          return;
        }
      }
      setNotice(serviceMessage(code, local));
    } finally {
      finish();
    }
  }
  function bind(vaultId: string | null, choice: string) {
    void change(() =>
      assistant.setRouting(routingFor(settings, vaultId, choice), settings.revision),
    );
  }

  async function test(service: Service) {
    if (pending.current) return;
    const local = service.endpoint === codexEndpoint;
    if (assistantIssue(assistant, service)) return;
    const label = serviceLabel(service, settings.services);
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    if (!begin()) return;
    request.current = id;
    setTesting(service);
    setStopping(false);
    try {
      const usage = await assistant.test(id, service.id, service.recipientId);
      if (request.current === id) {
        const matches =
          usage.requestId === id &&
          usage.purpose === 'test' &&
          usage.serviceId === service.id &&
          usage.recipientId === service.recipientId;
        const status = matches ? usage.status : 'invalidResponse';
        if (local && status !== 'ok') invalidateAssistant(assistant, status);
        setNotice(label + ' · 连接测试' + serviceMessage(status, local));
      }
    } catch (error) {
      if (request.current === id) {
        if (local) invalidateAssistant(assistant, codeOf(error));
        setNotice(label + ' · ' + serviceMessage(codeOf(error), local));
      }
    } finally {
      if (request.current === id) {
        request.current = null;
        finish();
        setTesting(null);
        setStopping(false);
      }
    }
  }
  async function cancel() {
    const id = request.current;
    if (!id || stopping) return;
    setStopping(true);
    try {
      if (!(await assistant.cancel(id)) && request.current === id) {
        setStopping(false);
        setNotice('尚未确认取消，可再次停止或等待请求结束。');
      }
    } catch {
      if (request.current === id) {
        setNotice('暂时无法取消，请重试。');
        setStopping(false);
      }
    }
  }
  const actionsDisabled = busy || !!removing || !!editing;
  const localServices = settings.services.filter((item) => item.endpoint === codexEndpoint);
  const adding = typeof editing === 'string' ? editing : undefined;

  function closeEditor() {
    setEditing(null);
    setRemoving(null);
    setNotice('');
  }
  function edit(button: HTMLButtonElement, item: Service | Configurable) {
    trigger.current = button;
    setNotice('');
    setEditing(item);
  }
  const form = {
    service: editing && typeof editing === 'object' ? editing : undefined,
    busy,
    cancel: closeEditor,
    save: (value: SaveService) =>
      void change(async () => {
        const saved = await assistant.saveService(value);
        const parent = panel.current?.parentElement;
        if (parent) focusAfterSave.set(parent, saved.id);
      }, value.endpoint === codexEndpoint),
  };

  function editor(local: boolean) {
    if (!local) return <ServiceForm {...form} deepseek={adding === 'deepseek'} />;
    if (codexReady(codex)) return <CodexForm agent={codex} {...form} />;
    return (
      <div className={m.form}>
        <button
          disabled={busy}
          onClick={() => {
            closeEditor();
            void check();
          }}
        >
          返回并重新检测
        </button>
      </div>
    );
  }

  function card(service: Service) {
    const label = serviceLabel(service, settings.services);
    const local = service.endpoint === codexEndpoint;
    const valid = local ? codexReady(codex) : validEndpoint(service.endpoint);
    const issue = assistantIssue(assistant, service);
    const changed = local && codexReady(codex) && service.account !== codex.account;
    const obsolete = invalidEffort(service, codex);
    const remove = local ? '停用' : '删除';
    const expanded = editing === service;
    const full = serviceLabel(service, settings.services, true);
    return (
      <>
        <div className={m.row}>
          <ProviderIcon name={local ? 'Codex' : (presetFor(service.endpoint)?.name ?? 'API')} />
          <div className={m.details}>
            <div className={m.name}>
              <h3>{label}</h3>
              {settings.defaultServiceId === service.id && (
                <span className={m.badge} data-active>
                  全局默认
                </span>
              )}
            </div>
            <span className={m.summary}>
              <bdi>{modelLabel(service)}</bdi>
              {local &&
                !changed &&
                codexReady(codex) &&
                service.model === 'default' &&
                codex.defaultModel &&
                codex.defaultModel !== 'default' && (
                  <>
                    {' '}
                    · <bdi>{codex.defaultModel}</bdi>
                  </>
                )}{' '}
              · {effortSummary(service)}
            </span>
            {local ? (
              (changed || !codexReady(codex)) && (
                <small title={full}>
                  接收方　<bdi>{codexAccount(service.account, localServices, codex?.account)}</bdi>
                </small>
              )
            ) : (
              <small title={full}>
                <bdi>{service.account}</bdi> ·{' '}
                <bdi>
                  {valid
                    ? service.endpoint
                        .replace(/^https:\/\//i, '')
                        .replace(/\/chat\/completions$/, '')
                    : '地址不可用'}
                </bdi>{' '}
                · {service.stream ? '流式' : '整段'}
              </small>
            )}
            {!expanded && (changed || obsolete) && (
              <span role="status" className={m.warning}>
                {obsolete ? staleEffort : issue}
              </span>
            )}
          </div>
          <div className={m.actions}>
            <button
              aria-label={(expanded ? '编辑中 ' : '编辑 ') + label}
              aria-expanded={expanded}
              disabled={actionsDisabled || (local && !valid)}
              onClick={(event) => edit(event.currentTarget, service)}
            >
              {expanded ? '编辑中' : changed ? '重新确认账号' : '编辑'}
            </button>
            {testing === service ? (
              <button
                aria-label={(stopping ? '正在取消 ' : '取消测试 ') + label}
                onClick={() => void cancel()}
                disabled={stopping}
              >
                {stopping ? '正在取消…' : '取消测试'}
              </button>
            ) : (
              <button
                aria-label={'测试连接 ' + label}
                title={full + ' · 测试可能产生费用'}
                disabled={actionsDisabled || !valid || !!issue}
                onClick={() => void test(service)}
              >
                测试连接
              </button>
            )}
            <button
              className={m.remove}
              aria-label={remove + ' ' + label}
              aria-expanded={removing === service}
              disabled={actionsDisabled}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                setNotice('');
                setRemoving(service);
              }}
            >
              {remove}
            </button>
          </div>
        </div>
        {expanded && editor(local)}
        {removing === service && (
          <div className={m.form} role="group" aria-label={'确认' + remove + '服务'}>
            <small>
              {full} · {effortSummary(service)}
            </small>
            <p>
              {local
                ? '停用会移除这项服务和相关授权，保留 Codex 的登录状态。'
                : '删除会移除服务、系统凭据和相关授权。继续使用时需要重新配置。'}
            </p>
            <div className={m.actions}>
              <button autoFocus disabled={busy} onClick={closeEditor}>
                取消
              </button>
              <button
                className={m.remove}
                aria-label={'确认' + remove + ' ' + label}
                disabled={busy}
                onClick={() =>
                  void change(() => assistant.removeService(service.id, service.recipientId), local)
                }
              >
                确认{remove}
              </button>
            </div>
          </div>
        )}
      </>
    );
  }
  const message = notice && (
    <div role="status" className={m.notice}>
      {notice}
      {!actionsDisabled && (
        <button className={s.link} onClick={() => reload()}>
          重新加载
        </button>
      )}
    </div>
  );
  if (scope)
    return (
      <>
        {message}
        <section className={s.group}>
          <h3>与本篇对话</h3>
          <blockquote>从笔记发起时，只读取这篇笔记和本次对话。切换标签不会扩大范围。</blockquote>
          <p>默认只补充相关小节。全文重整需要先获得同意，预览也要最终确认才能写回。</p>
        </section>
        <section className={s.group}>
          <h3>记下新知识与跨库搜索</h3>
          <p>先通过本地索引查找相关片段。新知识推荐存放位置，确认后只保存最终稿。</p>
          <button className={s.link} disabled={busy} onClick={() => select('usage')}>
            <Icon name="link" size={14} />
            查看索引状态
          </button>
        </section>
        <section className={s.group}>
          <h3>各库的模型与读取权限</h3>
          {vaults.map((v) => (
            <RouteRow
              key={v.id + settings.revision}
              vault={v}
              settings={settings}
              busy={busy}
              apply={(choice) => bind(v.id, choice)}
            />
          ))}
          <p>停用 AI 后，本库仍可在本机查找和编辑。独立指定的服务不随全局默认改变。</p>
          <button className={s.link} disabled={busy} onClick={() => select('services')}>
            管理模型服务与全局默认
          </button>
        </section>
      </>
    );
  return (
    <div
      ref={panel}
      className={m.panel}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.defaultPrevented || composing(event.nativeEvent))
          return;
        if (!editing && !removing && !busy) return;
        event.preventDefault();
        event.stopPropagation();
        if (!busy) closeEditor();
      }}
    >
      {message}
      <div className={m.defaults}>
        <RouteRow
          key={settings.revision}
          settings={settings}
          detected={codex?.account}
          busy={actionsDisabled}
          apply={(choice) => bind(null, choice)}
        />
        <div className={m.hint}>
          <button className={s.link} disabled={actionsDisabled} onClick={() => select('scope')}>
            设置各库的模型与读取权限
          </button>
          <small>测试连接会向所选服务发送请求，可能产生费用。</small>
        </div>
      </div>
      <ProviderList
        ref={list}
        assistant={assistant}
        detection={detection}
        settings={settings}
        locked={actionsDisabled}
        edit={edit}
        adding={adding}
        form={adding && editor(adding === 'codex')}
        card={card}
      />
    </div>
  );
}
