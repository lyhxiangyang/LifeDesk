import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { AssistantApi, SaveService, Service, Settings } from '../assistant';
import { serviceLabel } from '../assistant/labels';
import type { VaultInfo } from '../bridge';
import { routingFor, validEndpoint } from './model';
import { Icon, codeOf } from './ui';
import s from '../App.module.css';

export function serviceMessage(code: string) {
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
  save,
  cancel,
  busy,
}: {
  service?: Service;
  save: (value: SaveService) => void;
  cancel: () => void;
  busy: boolean;
}) {
  const [error, setError] = useState('');
  const [priced, setPriced] = useState(!!service?.price);
  const [endpoint, setEndpoint] = useState(service?.endpoint ?? '');
  const [account, setAccount] = useState(service?.account ?? '');
  const secret = useRef<HTMLInputElement>(null);
  const replaced =
    service && (endpoint.trim() !== service.endpoint || account.trim() !== service.account);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy || !secret.current) return;
    const data = new FormData(event.currentTarget);
    const field = (name: string) => String(data.get(name) ?? '').trim();
    if (!validEndpoint(endpoint.trim())) return setError(serviceMessage('invalidEndpoint'));
    if (!field('name') || !account.trim() || !field('model'))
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
      endpoint: endpoint.trim(),
      model: field('model'),
      apiKey,
      price,
      stream: data.has('stream'),
    });
  };
  return (
    <form
      className={s.form}
      autoComplete="off"
      onSubmit={submit}
      onKeyDown={(event) => {
        if (event.key === 'Escape' && !event.nativeEvent.isComposing && event.keyCode !== 229) {
          event.stopPropagation();
          if (!busy) cancel();
        }
      }}
    >
      <h3>{service ? '编辑服务' : '添加服务'}</h3>
      <p>仅支持兼容 Chat Completions 的文本接口。请核对实际接收方，地址中不要填写密钥或账户。</p>
      <fieldset disabled={busy}>
        <label>
          服务名称
          <input name="name" required defaultValue={service?.name} />
        </label>
        <label>
          模型名称
          <input name="model" required spellCheck={false} defaultValue={service?.model} />
        </label>
        <label className={s.full}>
          完整 HTTPS 地址
          <input
            type="url"
            required
            spellCheck={false}
            value={endpoint}
            onChange={(e) => {
              if (secret.current) secret.current.value = '';
              setEndpoint(e.target.value);
            }}
          />
        </label>
        <label>
          账户或租户
          <input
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
        <p className={s.full}>
          密钥只保存到系统凭据库。{service && '更换地址、账户或密钥会改变接收方，需重新授权。'}
        </p>
        <label className={s.check}>
          <input name="stream" type="checkbox" defaultChecked={service?.stream ?? true} />
          流式响应
        </label>
        <label className={s.check}>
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
      <div className={s.actions}>
        <button type="button" disabled={busy} onClick={cancel}>
          取消
        </button>
        <button className={s.primary} disabled={busy} type="submit">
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
}: {
  vault?: VaultInfo;
  settings: Settings;
  busy: boolean;
  apply: (value: string) => void;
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
  return (
    <div className={s.row}>
      <div className={s.flex}>
        <strong>{label}</strong>
        {service && (
          <small id={description}>{serviceLabel(service, settings.services, true)}</small>
        )}
        {choice === 'default' && !service && <small>全局默认未配置</small>}
      </div>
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
          <option key={item.id} value={item.id} title={serviceLabel(item, settings.services, true)}>
            {serviceLabel(item, settings.services)}
          </option>
        ))}
      </select>
      {choice !== initial && (
        <button className={s.primary} disabled={busy} onClick={() => apply(choice)}>
          保存选择
        </button>
      )}
    </div>
  );
}

export function ModelSettings({
  assistant,
  settings,
  vaults,
  scope,
  reload,
  select,
}: {
  assistant: AssistantApi;
  settings: Settings;
  vaults: VaultInfo[];
  scope: boolean;
  reload: (message?: string) => void;
  select: (section: 'usage' | 'scope' | 'services') => void;
}) {
  const [editing, setEditing] = useState<Service | 'new' | null>(null);
  const [removing, setRemoving] = useState<Service | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [testing, setTesting] = useState<Service | null>(null);
  const [stopping, setStopping] = useState(false);
  const pending = useRef(false);
  const request = useRef<string | null>(null);
  useEffect(
    () => () => {
      const id = request.current;
      request.current = null;
      if (id) void assistant.cancel(id).catch(() => {});
    },
    [assistant],
  );

  async function change(run: () => Promise<unknown>) {
    if (pending.current) return;
    pending.current = true;
    setBusy(true);
    setNotice('');
    try {
      await run();
      setEditing(null);
      setRemoving(null);
      reload();
    } catch (error) {
      const code = codeOf(error);
      // Removing the old credential may fail after its routing was revoked.
      if (code === 'credentialStore' || code === 'state' || code === 'recipientChanged') {
        const current = await assistant.settings().catch(() => null);
        if (current?.revision !== settings.revision) {
          reload('服务配置已变化或无法核实，请重新核对。' + serviceMessage(code));
          return;
        }
      }
      setNotice(serviceMessage(code));
    } finally {
      pending.current = false;
      setBusy(false);
    }
  }
  function bind(vaultId: string | null, choice: string) {
    void change(() =>
      assistant.setRouting(routingFor(settings, vaultId, choice), settings.revision),
    );
  }

  async function test(service: Service) {
    if (pending.current) return;
    const label = serviceLabel(service, settings.services);
    pending.current = true;
    const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
      byte.toString(16).padStart(2, '0'),
    ).join('');
    request.current = id;
    setNotice('');
    setTesting(service);
    setBusy(true);
    setStopping(false);
    try {
      const usage = await assistant.test(id, service.id, service.recipientId);
      if (request.current === id) {
        const matches =
          usage.requestId === id &&
          usage.serviceId === service.id &&
          usage.recipientId === service.recipientId;
        setNotice(
          label + ' · 连接测试' + serviceMessage(matches ? usage.status : 'invalidResponse'),
        );
      }
    } catch (error) {
      if (request.current === id) setNotice(label + ' · ' + serviceMessage(codeOf(error)));
    } finally {
      if (request.current === id) {
        request.current = null;
        pending.current = false;
        setTesting(null);
        setBusy(false);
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
  const actionsDisabled = busy || !!removing;
  const cards = settings.services.map((service) => ({
    service,
    label: serviceLabel(service, settings.services),
  }));
  return (
    <>
      {notice && (
        <p role="status" className={s.notice}>
          {notice}
          {!busy && (
            <button className={s.link} onClick={() => reload()}>
              重新加载
            </button>
          )}
        </p>
      )}
      {scope ? (
        <>
          <section className={s.group}>
            <h3>与本篇对话</h3>
            <blockquote>从笔记发起时，只读取这篇笔记和本次对话。切换标签不会扩大范围。</blockquote>
            <p>默认只补充相关小节。全文重整需要先获得同意，预览也要最终确认才能写回。</p>
          </section>
          <section className={s.group}>
            <h3>记下新知识与跨库搜索</h3>
            <p>先通过本地索引查找相关片段。新知识推荐存放位置，确认后只保存最终稿。</p>
            <button className={s.link} onClick={() => select('usage')}>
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
            <button className={s.link} onClick={() => select('services')}>
              管理模型服务与全局默认
            </button>
          </section>
        </>
      ) : editing ? (
        <ServiceForm
          service={editing === 'new' ? undefined : editing}
          busy={busy}
          cancel={() => {
            setEditing(null);
            setNotice('');
          }}
          save={(value) => void change(() => assistant.saveService(value))}
        />
      ) : (
        <>
          <p>仅向下方指定的接收方提供获准内容。测试连接会向所选服务发送测试请求，可能产生费用。</p>
          <RouteRow
            key={settings.revision}
            settings={settings}
            busy={actionsDisabled}
            apply={(choice) => bind(null, choice)}
          />
          <button className={s.link} onClick={() => select('scope')}>
            设置各库的模型与读取权限
          </button>
          <div className={s.heading}>
            <h3>自定义服务</h3>
            <button
              className={s.primary}
              disabled={actionsDisabled}
              onClick={() => {
                setNotice('');
                setEditing('new');
              }}
            >
              添加服务
            </button>
          </div>
          {!settings.services.length && (
            <p>尚未配置模型。可以继续在本机写作、查找笔记和管理历史。</p>
          )}
          {cards.map(({ service, label }) => (
            <section key={service.id} className={s.group} aria-label={label}>
              <h3>{label}</h3>
              <p>
                {service.model} · {service.stream ? '流式' : '整段'} · 账户 {service.account}
              </p>
              <p>接收地址　{validEndpoint(service.endpoint) ? service.endpoint : '地址不可用'}</p>
              {removing === service ? (
                <div>
                  <p>删除此服务和系统凭据后，需要重新配置才能继续使用。</p>
                  <div className={s.actions}>
                    <button disabled={busy} onClick={() => setRemoving(null)}>
                      取消
                    </button>
                    <button
                      aria-label={'确认删除 ' + label}
                      disabled={busy}
                      onClick={() =>
                        void change(() => assistant.removeService(service.id, service.recipientId))
                      }
                    >
                      确认删除
                    </button>
                  </div>
                </div>
              ) : (
                <div className={s.actions}>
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
                      disabled={actionsDisabled}
                      onClick={() => void test(service)}
                    >
                      测试连接
                    </button>
                  )}
                  <button
                    aria-label={'编辑 ' + label}
                    disabled={actionsDisabled}
                    onClick={() => {
                      setNotice('');
                      setEditing(service);
                    }}
                  >
                    编辑
                  </button>
                  <button
                    aria-label={'删除 ' + label}
                    disabled={actionsDisabled}
                    onClick={() => {
                      setNotice('');
                      setRemoving(service);
                    }}
                  >
                    删除
                  </button>
                </div>
              )}
            </section>
          ))}
        </>
      )}
    </>
  );
}
