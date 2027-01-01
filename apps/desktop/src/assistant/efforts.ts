import apiEfforts from '../../../../crates/assistant/api-efforts.json';
import { codexEndpoint } from './endpoints';
import type { LocalAgent, Service } from './index';

const names = new Map([
  ['none', '关闭推理'],
  ['minimal', '极低'],
  ['low', '低'],
  ['medium', '中'],
  ['high', '高'],
  ['xhigh', '很高'],
  ['max', '极高'],
  ['ultra', '超高'],
  ['persistent', '持续推理'],
]);

export function effortLabel(value: string) {
  const name = names.get(value);
  return name ? name + '（' + value + '）' : '不可用';
}

export function effortName(value?: string | null) {
  return value == null ? '默认' : (names.get(value) ?? '不可用');
}

export function effortSummary(service: Service) {
  const value = service.effort;
  if (value == null) return '强度 默认';
  return (
    '强度 ' + (['low', 'medium', 'high'].includes(value) ? names.get(value) : effortLabel(value))
  );
}

export function effortsFor(endpoint: string | null, model: string, agent?: LocalAgent) {
  if (endpoint !== codexEndpoint) {
    const api = apiEfforts.find((row) => row.endpoint === endpoint && row.model === model);
    return { options: api?.efforts ?? [] };
  }
  const id = model === 'default' ? agent?.defaultModel : model;
  // The sentinel "default" alone does not identify a model in the catalog.
  if (!id || id === 'default' || !agent?.models.includes(id)) return { options: [] };
  const advertised = agent.reasoningEfforts?.[id];
  const options = Array.isArray(advertised)
    ? [...new Set(advertised.filter((value) => names.has(value)))]
    : [];
  const current = agent.defaultEfforts?.[id];
  return { options, current: current && options.includes(current) ? current : undefined };
}

export function invalidEffort(service: Service, agent?: LocalAgent) {
  if (service.effort == null) return false;
  if (
    service.endpoint === codexEndpoint &&
    (agent?.status !== 'ready' || !agent.account.trim() || agent.account !== service.account)
  )
    return false;
  return !effortsFor(service.endpoint, service.model, agent).options.includes(service.effort);
}
