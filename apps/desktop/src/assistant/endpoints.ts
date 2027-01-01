export const codexEndpoint = 'assistant://codex';

// HTTPS forms never accept an assistant URI. Only a detected Codex account can
// create the reserved destination, with no API credential.
export function validEndpoint(text: string) {
  try {
    const url = new URL(text);
    return (
      /^https:\/\/[^/]+\//i.test(text) &&
      !/[?#\s\\\x00-\x1f\x7f]/.test(text) &&
      !url.username &&
      !url.password &&
      url.pathname !== '/' &&
      !text.split('/')[2].includes('@')
    );
  } catch {
    return false;
  }
}

export function apiEndpoint(input: string, base: boolean) {
  let text = input.trim();
  if (base) {
    text = text.replace(/\/+$/, '');
    if (!text.endsWith('/chat/completions')) text += '/chat/completions';
  }
  return validEndpoint(text) ? text : null;
}

export const apiPresets = [
  { name: 'OpenAI', base: 'https://api.openai.com/v1', model: 'gpt-5.4-mini' },
  { name: 'DeepSeek', base: 'https://api.deepseek.com', model: 'deepseek-flash' },
  { name: 'OpenCode', base: 'https://opencode.ai/inference/openai/v1', model: 'deepseek-v4-pro' },
];
