import {
  useId,
  useImperativeHandle,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from 'react';
import type { AssistantApi, CodexLimits, Service, Settings } from '../assistant';
import { ProviderIcon } from '../assistant/ProviderIcon';
import { codexReady, type useDiscovery } from '../assistant/discovery';
import { effortSummary, invalidEffort } from '../assistant/efforts';
import { assistantErrors } from '../assistant/errors';
import { validEndpoint } from '../assistant/endpoints';
import { modelLabel, serviceLabel } from '../assistant/labels';
import { CodexDetails, useCodexRefresh } from './LocalAssistants';
import { codexAccount } from './model';
import {
  providers,
  providerFor,
  providerTerms,
  type Configurable,
  type ProviderId,
} from './providers';
import { Icon, composing } from './ui';
import s from '../App.module.css';
import p from './ProviderList.module.css';

export type ProviderHandle = {
  reveal: (provider: ProviderId, service?: Service) => void;
};

type Props = {
  ref: Ref<ProviderHandle>;
  assistant: AssistantApi;
  detection: ReturnType<typeof useDiscovery>;
  settings: Settings;
  locked: boolean;
  edit: (button: HTMLButtonElement, service: Service | Configurable) => void;
  card: (service: Service) => ReactNode;
  adding?: Configurable;
  form: ReactNode;
};

function ActionIcon({ name }: { name: 'add' | 'manage' | 'expand' | 'refresh' }) {
  return (
    <svg
      aria-hidden="true"
      width="18"
      height="18"
      viewBox="0 0 20 20"
      stroke="currentColor"
      fill="none"
      strokeWidth="1.55"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {name === 'add' && <path d="M4 10h12M10 4v12" />}
      {name === 'expand' && <path d="m5 7.5 5 5 5-5" />}
      {name === 'manage' && (
        <>
          <path d="M2 6h3m4 0h9M2 14h9m4 0h3" />
          <circle cx="7" cy="6" r="2" />
          <circle cx="13" cy="14" r="2" />
        </>
      )}
      {name === 'refresh' && (
        <path d="M17 8a7.3 7.3 0 0 0-12-3L3 7m0-4v4h4M3 12a7.3 7.3 0 0 0 12 3l2-2m0 4v-4h-4" />
      )}
    </svg>
  );
}

function windowLabel(minutes: number) {
  if (minutes % 1440 === 0) return minutes / 1440 + ' 天';
  if (minutes % 60 === 0) return minutes / 60 + ' 小时';
  return minutes + ' 分钟';
}

function Quota({ windows }: { windows: CodexLimits['windows'] }) {
  return (
    <span className={p.quota}>
      {windows.map(({ windowMinutes, remainingPercent }) => (
        <span className={p.window} key={windowMinutes} data-low={remainingPercent < 15}>
          <span>{windowLabel(windowMinutes)}</span>
          <span
            className={p.track}
            role="meter"
            aria-label={windowLabel(windowMinutes) + '剩余额度'}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={remainingPercent}
          >
            <span style={{ width: remainingPercent + '%' }} />
          </span>
          <span>剩余 {remainingPercent}%</span>
        </span>
      ))}
    </span>
  );
}

function normalize(text: string) {
  return text.normalize('NFKC').toLowerCase().trim();
}

export function ProviderList({
  ref,
  assistant,
  settings,
  detection,
  locked,
  edit,
  card,
  adding,
  form,
}: Props) {
  const prefix = useId();
  const table = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const composingQuery = useRef(false);
  const rows = useRef(new Map<string, HTMLElement>());
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<ProviderId | null>(null);
  const [focus, setFocus] = useState<{ provider: ProviderId; service?: Service }>();
  const { agent, checking, refreshing, refresh, windows } = useCodexRefresh(assistant, detection);
  const local = settings.services.filter((item) => providerFor(item) === 'codex');
  const ready = codexReady(agent);
  const detected = ready ? codexAccount(agent.account, local) : '';

  function loginStatus() {
    if (checking) return '检测中';
    if (ready) return detection.current ? '已登录' : '上次检测';
    if (local.length) {
      if (
        agent?.status === 'unsupported' ||
        detection.reason === assistantErrors.assistantUnsupported
      )
        return '暂不支持';
      if (agent?.status === 'unavailable' || (detection.status === 'failed' && !detection.reason))
        return '不可用';
    }
    return '未登录';
  }

  function reveal(provider: ProviderId, service?: Service) {
    setQuery('');
    setOpen(provider);
    setFocus({ provider, service });
  }
  useImperativeHandle(ref, () => ({ reveal }));
  useLayoutEffect(() => {
    if (!focus) return;
    const row = focus.service && rows.current.get(focus.service.id);
    const target =
      row ?? table.current?.querySelector<HTMLElement>('[data-provider=' + focus.provider + ']');
    target?.focus({ preventScroll: true });
    target?.scrollIntoView?.({ block: 'nearest' });
    setFocus(undefined);
  }, [focus]);

  function clear() {
    setQuery('');
    search.current?.focus();
  }
  function account(service: Service) {
    return providerFor(service) === 'codex'
      ? codexAccount(service.account, local, agent?.account)
      : service.account;
  }
  const terms = normalize(query).split(/\s+/);
  const entries = providers.flatMap((provider) => {
    const services = settings.services.filter((service) => providerFor(service) === provider.id);
    const labels = providerTerms(provider) + (provider.id === 'codex' ? ' ' + detected : '');
    // Match terms within one account. Never inspect the form, raw URL or credential.
    const matches = (extra: string) => {
      const text = normalize(labels + ' ' + extra);
      return terms.every((term) => text.includes(term));
    };
    const byProvider = matches('');
    const match = byProvider
      ? undefined
      : services.find((item) => matches(item.name + ' ' + account(item)));
    if (!match && !byProvider && !(locked && open === provider.id)) return [];
    return [{ provider, services, match }];
  });
  return (
    <div className={p.directory}>
      <div className={p.tools}>
        <div className={p.search}>
          <Icon name="search" size={18} />
          <input
            ref={search}
            type="search"
            placeholder="搜索所有提供商和账户"
            aria-label="搜索所有提供商和账户"
            autoComplete="off"
            spellCheck={false}
            disabled={locked}
            value={query}
            onChange={(event) => setQuery(event.currentTarget.value)}
            onCompositionStart={() => {
              composingQuery.current = true;
            }}
            onCompositionEnd={() => {
              composingQuery.current = false;
            }}
            onBlur={() => {
              composingQuery.current = false;
            }}
            onKeyDown={(event) => {
              if (composingQuery.current || composing(event.nativeEvent)) {
                event.stopPropagation();
                return;
              }
              if (event.defaultPrevented) return;
              if (event.key === 'Escape' && query) {
                event.stopPropagation();
                event.preventDefault();
                clear();
              }
              if (event.key === 'Enter' && entries.length && !event.repeat) {
                event.preventDefault();
                const first =
                  normalize(query) === 'opencode'
                    ? entries.find((entry) => entry.provider.id === 'api')
                    : undefined;
                const { provider, match } = first ?? entries[0];
                setOpen(provider.id);
                setFocus({ provider: provider.id, service: match });
              }
            }}
          />
          {query && (
            <button type="button" aria-label="清空提供商搜索" disabled={locked} onClick={clear}>
              <Icon name="close" size={16} />
            </button>
          )}
        </div>
        <button
          className={p.refresh}
          type="button"
          aria-label="刷新提供商状态"
          title="重新检测本机 Codex 登录并读取可用额度"
          aria-busy={refreshing}
          disabled={locked || refreshing || !assistant.discover}
          onClick={refresh}
        >
          <ActionIcon name="refresh" />
        </button>
      </div>
      <div className={p.table} ref={table}>
        {!entries.length && (
          <div className={p.empty} role="status">
            未找到匹配的提供商或账户
            <button type="button" className={s.link} onClick={clear}>
              清空搜索
            </button>
          </div>
        )}
        {entries.map(({ provider: { id, name }, services, match }) => {
          const expanded = open === id;
          const controls = prefix + id;
          const codex = id === 'codex';
          const configured = services.length > 0;
          const supported = codex || id === 'api' || id === 'deepseek';
          const primary = services.find((item) => item.id === settings.defaultServiceId);
          const sample = match || primary || services[0];
          const changed = codex && ready && services.some((item) => item.account !== agent.account);
          const warning =
            changed ||
            services.some(
              (item) => invalidEffort(item, agent) || (!codex && !validEndpoint(item.endpoint)),
            );
          const status = codex
            ? loginStatus()
            : configured
              ? '已配置'
              : id === 'api'
                ? ''
                : '未登录';
          const quota =
            codex && (!sample || sample.account === agent?.account) ? windows : undefined;
          const count = new Set(services.map((item) => item.account)).size;
          const summary = sample
            ? [account(sample), modelLabel(sample), effortSummary(sample)].join(' · ')
            : codex
              ? detected
              : id === 'api'
                ? 'OpenAI、OpenCode、自定义 API'
                : '';
          const addLabel = codex
            ? configured
              ? '添加 Codex 模型'
              : '启用 Codex'
            : id === 'deepseek'
              ? '添加 DeepSeek API'
              : '添加自定义 API';
          const canEdit = !codex || ready;
          return (
            <section
              key={id}
              aria-label={codex ? '本机 AI 助手' : id === 'api' ? '自定义 API' : name}
            >
              <div className={p.header}>
                <button
                  type="button"
                  data-provider={id}
                  data-quota={!!quota}
                  className={p.toggle}
                  aria-label={name}
                  aria-expanded={expanded}
                  aria-controls={controls}
                  aria-describedby={controls + '-summary ' + controls + '-status'}
                  disabled={locked}
                  onClick={() => setOpen(expanded ? null : id)}
                >
                  <ProviderIcon name={name} />
                  <span id={controls + '-summary'} className={p.identity}>
                    <strong>{name}</strong>
                    <span className={p.meta}>
                      {configured ? (
                        <span>{codex ? count + ' 个账号' : services.length + ' 个服务'}</span>
                      ) : (
                        codex && ready && <span>1 个账号</span>
                      )}
                      {primary && sample === primary && <span className={p.badge}>系统默认</span>}
                      {warning && <span className={p.warning}>需核对</span>}
                      {summary && (
                        <bdi className={p.summary} title={summary}>
                          {summary}
                        </bdi>
                      )}
                    </span>
                  </span>
                  <span
                    id={controls + '-status'}
                    className={p.status}
                    aria-live={supported ? 'polite' : undefined}
                  >
                    <span data-ready={status === '已登录' || status === '已配置'}>{status}</span>
                    {quota && <Quota windows={quota} />}
                  </span>
                  <span className={p.indicator}>
                    <ActionIcon name="expand" />
                  </span>
                </button>
                {supported && (
                  <div className={p.inline}>
                    <button
                      type="button"
                      aria-label={addLabel}
                      aria-controls={controls}
                      title={canEdit ? addLabel : '请先在 Codex 登录后刷新'}
                      disabled={locked || !canEdit}
                      onClick={(event) => {
                        setOpen(id);
                        edit(event.currentTarget, id);
                      }}
                    >
                      <ActionIcon name="add" />
                    </button>
                    {configured && (
                      <button
                        type="button"
                        aria-label={'管理 ' + name}
                        aria-controls={controls}
                        title={'管理 ' + name}
                        disabled={locked}
                        onClick={(event) => {
                          if (services.length === 1 && canEdit) {
                            setOpen(id);
                            edit(event.currentTarget, services[0]);
                          } else {
                            setOpen(id);
                            setFocus({ provider: id, service: sample });
                          }
                        }}
                      >
                        <ActionIcon name="manage" />
                      </button>
                    )}
                  </div>
                )}
              </div>
              <div className={p.body} id={controls} hidden={!expanded}>
                {expanded && (
                  <>
                    <div className={p.info}>
                      {codex ? (
                        <CodexDetails detection={detection} services={services} />
                      ) : supported ? (
                        <small>
                          {id === 'deepseek'
                            ? '点击右侧加号，使用 DeepSeek API 密钥添加服务。'
                            : '点击右侧加号，使用 OpenAI、OpenCode 预设，或填写兼容 Chat Completions 的 HTTPS 地址。'}
                        </small>
                      ) : (
                        <small>
                          当前版本暂未接入 {name} 原生登录，暂不支持直接连接。
                          {(id === 'go' || id === 'grok') && (
                            <button type="button" className={s.link} onClick={() => reveal('api')}>
                              {id === 'go'
                                ? '前往「更多提供商」配置普通 OpenCode API'
                                : '前往「更多提供商」配置兼容 HTTPS API'}
                            </button>
                          )}
                        </small>
                      )}
                    </div>
                    {adding === id && form}
                    {services.map((service) => (
                      <section
                        key={service.id}
                        aria-label={serviceLabel(service, settings.services)}
                        tabIndex={-1}
                        ref={(node) => {
                          if (node) rows.current.set(service.id, node);
                          else rows.current.delete(service.id);
                        }}
                      >
                        {card(service)}
                      </section>
                    ))}
                  </>
                )}
              </div>
            </section>
          );
        })}
      </div>
    </div>
  );
}
