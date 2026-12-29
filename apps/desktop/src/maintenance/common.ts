import type { DesktopError } from '../bridge';

type Failure = DesktopError & { path?: string | null; partialDir?: string | null };

export function readable(message: string, fallback: string) {
  return /[\u3400-\u9fff]/.test(message) &&
    !/[\\/\r\n]|authorization|bearer\s|(?:api[_-]?key|token|password|密钥)\s*[:：=]|\bsk-\w{6}|sqlite|panic|stack trace/i.test(
      message,
    )
    ? message
    : fallback;
}

export function failure(error: unknown): Failure {
  const fallback = '未能核实本次操作的结果，请检查本机记录后再试。';
  if (
    error &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    const message = readable(error.message, '');
    return { ...error, code: message ? error.code : 'unknown', message: message || fallback };
  }
  if (error instanceof Error && readable(error.message, '')) {
    return { code: 'local', message: error.message };
  }
  return { code: 'unknown', message: fallback };
}

export function fileNameError(value: string) {
  if (
    !value.trim() ||
    value.trim() !== value ||
    value === '.' ||
    value === '..' ||
    value.endsWith('.') ||
    /[\\/:*?"<>|\p{Cc}]/u.test(value)
  )
    return '请只输入名称，不含路径、特殊符号或首尾空格。';
  return '';
}

export function renameFile(value: string) {
  return /\.md$/i.test(value) ? value : value + '.md';
}

export function size(bytes: number) {
  if (bytes < 1024) return bytes + ' B';
  const exponent = Math.min(4, Math.floor(Math.log(bytes) / Math.log(1024)));
  return (
    Number((bytes / 1024 ** exponent).toFixed(1)) + ' ' + ['B', 'KB', 'MB', 'GB', 'TB'][exponent]
  );
}

export function operationId() {
  return crypto.getRandomValues(new Uint32Array(4)).join('-');
}
