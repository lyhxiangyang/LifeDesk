import { useCallback, useMemo, useSyncExternalStore } from 'react';
import type { AssistantApi, LocalAgent, Service, Settings } from './index';
import { codexEndpoint } from './endpoints';
import { invalidEffort } from './efforts';
import { assistantErrors } from './errors';

type Detection =
  | { status: 'idle' | 'failed'; reason?: keyof typeof assistantErrors }
  | { status: 'checking'; recipients: string }
  | { status: 'done'; agents: LocalAgent[]; checkedAt?: number; recipients: string };

const menuLifetime = 60_000;

function recipients(settings?: Settings | null) {
  const local = settings?.services
    .filter((service) => service.endpoint === codexEndpoint)
    .map(({ id, recipientId, account }) => [id, recipientId, account]);
  return JSON.stringify([settings?.revision, local]);
}

// The settings page and the composer share the last explicit check. Subscribing
// never starts a process, including at launch and on window focus.
function createDiscovery(api: AssistantApi) {
  let result: Detection = { status: 'idle' };
  const listeners = new Set<() => void>();
  function publish(next: Detection) {
    result = next;
    listeners.forEach((listener) => listener());
  }
  function expire() {
    // An external account switch can also happen during a slow discovery.
    if (result.status === 'checking') publish({ status: 'failed' });
    else if (result.status === 'done' && result.checkedAt !== undefined)
      publish({ ...result, checkedAt: undefined });
  }
  return {
    snapshot: () => result,
    invalidate(code?: string) {
      if (code === 'invalidModelSettings') return;
      if (code === 'assistantSignedOut' || code === 'assistantUnsupported')
        publish({ status: 'failed', reason: code });
      else if (code === 'recipientChanged' || code === 'unconfigured')
        publish({ status: 'failed' });
      else expire();
    },
    subscribe(listener: () => void) {
      if (!listeners.size) window.addEventListener('focus', expire);
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) window.removeEventListener('focus', expire);
      };
    },
    async check(key: string, menu?: Settings | null) {
      if (result.status === 'checking' && result.recipients === key) return;
      if (
        menu &&
        result.status === 'done' &&
        result.checkedAt !== undefined &&
        result.recipients === key
      ) {
        const age = Date.now() - result.checkedAt;
        const codex = result.agents.find((a) => a.id === 'codex');
        if (
          age >= 0 &&
          age < menuLifetime &&
          codexReady(codex) &&
          menu.services.some((s) => s.endpoint === codexEndpoint && s.account === codex.account)
        )
          return;
      }
      const checking: Detection = { status: 'checking', recipients: key };
      publish(checking);
      try {
        if (!api.discover) return publish({ status: 'failed' });
        const agents = await api.discover();
        if (result === checking)
          publish({ status: 'done', agents, checkedAt: Date.now(), recipients: key });
      } catch (error) {
        if (result !== checking) return;
        const code = error && typeof error === 'object' && 'code' in error ? error.code : null;
        const reason =
          code === 'assistantUnsupported' || code === 'assistantSignedOut' ? code : undefined;
        publish({ status: 'failed', reason });
      }
    },
  };
}

const checks = new WeakMap<AssistantApi, ReturnType<typeof createDiscovery>>();
function discovery(api: AssistantApi) {
  let state = checks.get(api);
  if (!state) {
    state = createDiscovery(api);
    checks.set(api, state);
  }
  return state;
}

export function useDiscovery(api: AssistantApi, settings?: Settings | null) {
  const store = discovery(api);
  const result = useSyncExternalStore(store.subscribe, store.snapshot, store.snapshot);
  const agents = result.status === 'done' ? result.agents : [];
  const reason = result.status === 'failed' && result.reason ? assistantErrors[result.reason] : '';
  const key = useMemo(() => recipients(settings), [settings]);
  const check = useCallback(() => store.check(key), [store, key]);
  const current =
    result.status === 'done' && result.checkedAt !== undefined && result.recipients === key;
  return {
    status: result.status,
    agents,
    check,
    current,
    checkMenu: () => store.check(key, settings),
    reason,
  };
}

export function invalidateAssistant(api: AssistantApi, code?: string) {
  discovery(api).invalidate(code);
}

// Only use a catalogue for the account and settings that were checked. An
// expired menu result can still describe an existing choice (send performs its
// own native preflight), but cannot be used to make a new one.
export function detectedCodex(
  api: AssistantApi,
  settings: Settings | null,
  service: Service,
  selecting = false,
) {
  if (service.endpoint !== codexEndpoint) return;
  const result = discovery(api).snapshot();
  if (
    result.status !== 'done' ||
    (selecting && result.checkedAt === undefined) ||
    result.recipients !== recipients(settings)
  )
    return;
  const agent = result.agents.find((a) => a.id === 'codex');
  if (codexReady(agent) && agent.account === service.account) return agent;
}

export function codexReady(
  agent?: LocalAgent,
): agent is LocalAgent & { id: 'codex'; status: 'ready' } {
  return agent?.id === 'codex' && agent.status === 'ready' && !!agent.account.trim();
}

export function assistantTag(api: AssistantApi, service: Service) {
  if (service.endpoint !== codexEndpoint) return '';
  const result = discovery(api).snapshot();
  if (result.status === 'checking') return ' · 检测中';
  if (
    (result.status === 'failed' && result.reason === 'assistantSignedOut') ||
    (result.status === 'done' &&
      result.agents.some((a) => a.id === 'codex' && a.status === 'signedOut'))
  )
    return ' · 未登录';
  return assistantIssue(api, service) ? ' · 暂不可用' : ' · 联网';
}

export function assistantIssue(api: AssistantApi, service: Service | null) {
  if (!service) return '';
  if (service.endpoint !== codexEndpoint)
    return invalidEffort(service) ? assistantErrors.invalidModelSettings : '';
  const result = discovery(api).snapshot();
  // For a saved service before the first check, the native send still verifies
  // the login and recipient. Never infer a successful login from installation.
  if (result.status === 'idle') return '';
  if (result.status === 'failed' && result.reason) return assistantErrors[result.reason];
  if (result.status === 'checking') return '正在检测 Codex…';
  const agent = result.status === 'done' ? result.agents.find((a) => a.id === 'codex') : undefined;
  if (agent?.status === 'signedOut') return 'Codex 未登录，暂不能发送。';
  if (agent?.status === 'unsupported') return assistantErrors.assistantUnsupported;
  if (!codexReady(agent)) return 'Codex 暂不可用，请重新检测。';
  if (agent.account !== service.account) return 'Codex 账号已变化，请在设置中重新确认接收方。';
  return invalidEffort(service, agent) ? assistantErrors.invalidModelSettings : '';
}
