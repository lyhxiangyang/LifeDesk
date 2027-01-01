import { Channel, invoke } from '@tauri-apps/api/core';
import { assistantErrors } from './errors';

export type LocalAgent = {
  id: string;
  name: string;
  status: 'ready' | 'signedOut' | 'unavailable' | 'unsupported';
  models: string[];
  defaultModel: string;
  reasoningEfforts?: Record<string, string[]>;
  defaultEfforts?: Record<string, string>;
  account: string;
};
export type CodexLimits = {
  account: string;
  windows: { windowMinutes: number; remainingPercent: number }[];
};
export type Price = {
  currency: string;
  version: string;
  inputPerMillion: number;
  outputPerMillion: number;
};
export type Service = {
  id: string;
  name: string;
  endpoint: string;
  account: string;
  model: string;
  effort?: string | null;
  stream: boolean;
  price: Price | null;
  recipientId: string;
};
export type SaveService = Omit<Service, 'id' | 'recipientId'> & {
  id: string | null;
  recipientId: string | null;
  apiKey: string | null;
};
export type Binding = {
  vaultId: string;
  mode: 'default' | 'service' | 'disabled';
  serviceId: string | null;
};
export type Routing = { defaultServiceId: string | null; bindings: Binding[] };
export type Settings = Routing & { services: Service[]; revision: string };
export type Purpose = 'answer' | 'append' | 'record' | 'organize';
export type NoteRef = {
  vaultId: string;
  docId: string;
  revision: string;
  start: number;
  end: number;
};
export type MemoryRef = { memoryId: string; itemId: string; version: string };
export type HistoryMessage = { requestId: string; role: 'user' | 'assistant'; text: string };
export type Scope = {
  conversationId: string;
  vaultId: string | null;
  docId: string | null;
  vaultIds: string[];
  fullDocument?: boolean;
  selectedServiceId?: string;
};
export type ModelChoice = { model: string; effort: string | null };
export type AssistantRequest = {
  requestId: string;
  serviceId: string;
  recipientId: string;
  purpose: Purpose;
  modelChoice?: ModelChoice;
  scope: Scope;
  input: string;
  history: HistoryMessage[];
  notes: NoteRef[];
  memories: MemoryRef[];
};
export type Usage = {
  requestId: string;
  serviceId: string;
  recipientId: string;
  model: string;
  purpose: Purpose | 'test';
  startedAt: number;
  durationMs: number;
  status: string;
  inputTokens: number | null;
  outputTokens: number | null;
  price: Price | null;
  estimatedCost: number | null;
};
export type AssistantResult = {
  requestId: string;
  text: string;
  omitted: number;
  partialNote?: boolean;
  notes: NoteRef[];
  memories: MemoryRef[];
  history: HistoryMessage[];
  usage: Usage;
};
export type Delta = { requestId: string; text: string };
export type AssistantError = { code: string; message: string };
export interface AssistantApi {
  discover?(): Promise<LocalAgent[]>;
  codexLimits?(): Promise<CodexLimits>;
  settings(): Promise<Settings>;
  saveService(service: SaveService): Promise<Service>;
  removeService(serviceId: string, recipientId: string): Promise<void>;
  setRouting(routing: Routing, revision: string): Promise<Settings>;
  usage(): Promise<Usage[]>;
  test(requestId: string, serviceId: string, recipientId: string): Promise<Usage>;
  send(request: AssistantRequest, onDelta?: (delta: Delta) => void): Promise<AssistantResult>;
  cancel(requestId: string): Promise<boolean>;
}

export function resolveService(settings: Settings, vaultId: string | null): Service | null {
  const binding = settings.bindings.find((item) => item.vaultId === vaultId);
  if (binding?.mode === 'disabled') return null;
  const id = binding?.mode === 'service' ? binding.serviceId : settings.defaultServiceId;
  return settings.services.find((service) => service.id === id) ?? null;
}

export type ServiceIdentity = Pick<Service, 'id' | 'recipientId'>;

export function matchingService(settings: Settings, expected: ServiceIdentity) {
  return (
    settings.services.find(
      (service) => service.id === expected.id && service.recipientId === expected.recipientId,
    ) ?? null
  );
}

export function summarizeUsage(records: readonly Usage[]) {
  const byCurrency = new Map<string, number>();
  let unknown = 0;
  for (const { price, estimatedCost, status } of records) {
    if (
      status !== 'ok' ||
      !price ||
      estimatedCost === null ||
      !Number.isFinite(estimatedCost) ||
      estimatedCost < 0
    ) {
      unknown++;
      continue;
    }
    byCurrency.set(price.currency, (byCurrency.get(price.currency) ?? 0) + estimatedCost);
  }
  return { byCurrency, unknown };
}

// IPC rejections can contain raw provider or deserialization details.
// Display only fixed strings for known native error codes.
const messages = new Map<string, string>([
  ...Object.entries(assistantErrors),
  ['staleNote', '本篇内容已变化或不可用，请重新打开并核对后再发送。'],
  ['invalidInput', '请检查输入、模型和服务设置。'],
  ['invalidEndpoint', '请填写完整的 HTTPS 接口地址，不含账户、查询或片段。'],
  ['unconfigured', '请先选择已配置的 AI 服务。'],
  ['recipientChanged', '服务或授权已变化，请重新确认接收方和资料范围。'],
  ['permissionDenied', '当前服务未获此范围的授权，请在设置中核对。'],
  ['credentialMissing', '缺少匹配的密钥，请在服务设置中重新填写。'],
  ['credentialStore', '无法操作系统凭据，请解锁后检查服务设置。'],
  ['cancelled', '操作已取消。'],
  ['duplicateRequest', '此请求已处理或正在处理，请勿重复发送。'],
  ['noContext', '没有可发送的内容，请核对来源和授权。'],
  ['contextTooLarge', '内容过长，请缩小资料范围或减少引用。'],
  ['offline', '连接失败，请检查网络和服务地址后重试。'],
  ['timeout', '等待服务超时，请稍后手动重试。'],
  ['rateLimited', '服务请求过于频繁，请稍后重试。'],
  ['unauthorized', '服务拒绝了请求，请检查账户、密钥和模型权限。'],
  ['serviceError', '服务未能完成请求，请检查设置或稍后重试。'],
  ['redirect', '服务返回了重定向，已停止发送。请核对接收地址。'],
  ['incomplete', '回答不完整，已保留输入，请手动重试。'],
  ['invalidResponse', '服务返回的内容无法识别，请核对接口格式。'],
  ['state', '本机状态无法读取或保存，请检查存储和权限。'],
  ['internal', '本机 AI 服务暂时不可用，请稍后重试。'],
]);
async function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(command, args);
  } catch (error) {
    if (
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof error.code === 'string'
    ) {
      const message = messages.get(error.code);
      if (message) throw { code: error.code, message } satisfies AssistantError;
    }
    throw {
      code: 'internal',
      message: '无法连接本机 AI 服务，请稍后重试。',
    } satisfies AssistantError;
  }
}

export const assistant: AssistantApi = {
  discover: () => call('assistant_discover'),
  codexLimits: () => call('assistant_codex_limits'),
  settings: () => call('assistant_settings'),
  saveService: (service) => call('assistant_save_service', { service }),
  removeService: (serviceId, recipientId) =>
    call('assistant_remove_service', { serviceId, recipientId }),
  setRouting: (routing, revision) => call('assistant_set_routing', { routing, revision }),
  usage: () => call('assistant_usage'),
  test: (requestId, serviceId, recipientId) =>
    call('assistant_test', { requestId, serviceId, recipientId }),
  async send(request, onDelta) {
    const channel = new Channel<Delta>();
    channel.onmessage = (delta) => {
      if (delta.requestId === request.requestId) onDelta?.(delta);
    };
    try {
      return await call<AssistantResult>('assistant_send', { request, channel });
    } finally {
      // A queued fragment must not replace a final answer or resurrect a cancelled turn.
      channel.onmessage = () => {};
    }
  },
  cancel: (requestId) => call('assistant_cancel', { requestId }),
};
