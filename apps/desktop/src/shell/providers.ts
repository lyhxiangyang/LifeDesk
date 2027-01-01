import type { Service } from '../assistant';
import { apiEndpoint, apiPresets, codexEndpoint } from '../assistant/endpoints';

// Only static labels and aliases go into the settings-wide search index.
export const providers = [
  { id: 'codex', name: 'Codex', aliases: '本机AI助手 ChatGPT' },
  { id: 'claude', name: 'Claude', aliases: 'Anthropic' },
  { id: 'antigravity', name: 'Antigravity', aliases: 'Google' },
  { id: 'grok', name: 'Grok (xAI)', aliases: 'Grok xAI' },
  { id: 'go', name: 'OpenCode Go', aliases: 'OpenCodeGo' },
  { id: 'minimax', name: 'MiniMax', aliases: '海螺' },
  { id: 'cursor', name: 'Cursor', aliases: '' },
  { id: 'copilot', name: 'GitHub Copilot', aliases: 'GitHubCopilot' },
  { id: 'glm', name: 'GLM Coding Plan', aliases: '智谱 GLMCodingPlan' },
  { id: 'deepseek', name: 'DeepSeek API', aliases: '深度求索 DeepSeekAPI' },
  { id: 'api', name: '更多提供商', aliases: '接口 自定义API 密钥 OpenAI OpenCode' },
] as const;

export type Provider = (typeof providers)[number];
export type ProviderId = Provider['id'];
export type Configurable = 'codex' | 'deepseek' | 'api';

export function providerTerms({ name, aliases }: Provider) {
  return name + ' ' + aliases;
}

const destinations = new Map(apiPresets.map((preset) => [apiEndpoint(preset.base, true), preset]));

export function presetFor(endpoint: string) {
  return destinations.get(endpoint);
}

export function providerFor(service: Service): Configurable {
  if (service.endpoint === codexEndpoint) return 'codex';
  // The saved destination, never a name, model or partial host match, owns the row.
  return presetFor(service.endpoint)?.name === 'DeepSeek' ? 'deepseek' : 'api';
}
