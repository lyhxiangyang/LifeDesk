import { assistantErrors } from '../assistant/errors';

export function uid() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (n) => n.toString(16).padStart(2, '0')).join('');
}

export class Problem extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function check(test: unknown, code = 'invalidInput'): asserts test {
  if (!test) throw new Problem(code);
}

export function codeOf(error: unknown) {
  return error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
    ? error.code
    : 'state';
}

// Never put exception text, model output or a service URL in a diagnostic.
const messages = new Map(
  Object.entries({
    ...assistantErrors,
    serviceError: '服务未能完成整理，请检查设置或稍后重试。',
    invalidResponse: '这次返回的内容无法解析，笔记没有改动。',
    invalidInput: '内容为空或不完整，请核对后再试。',
    noContext: '没有可以提供给当前服务的内容。请检查来源权限。',
    staleNote: '原文有变化，请重新打开笔记再整理。',
    conflict: '原文有变化，请核对新旧内容并刷新预览。',
    draftConflict: '请先处理这篇笔记中未保存的编辑，再回来核对。',
    busy: '笔记正被其他程序占用。关闭该文件后，请重新检查。',
    readOnly: '请检查这篇笔记所在目录的写入权限。',
    noSpace: '请先清理磁盘空间，再检查所选笔记。',
    unsafePath: '请重新选择库内的 Markdown 笔记或有效文件名。',
    alreadyExists: '同名笔记已经存在，请更换文件名或改为更新。',
    notFound: '找不到原笔记，请核对位置或选择其他目标。',
    alreadyApplied: '这份内容已写入该笔记，请重新核对记录。',
    dependency: '请同时勾选引用的新笔记，或先解除缺失、歧义或循环引用。',
    contextTooLarge: '内容超出服务限制，无法生成完整预览。可改为局部补充。',
    cancelled: '已停止整理，原先的内容已保留。',
    offline: '网络连接中断。请恢复连接后手动重试。',
    timeout: '服务响应超时，请稍后重试。',
    rateLimited: '服务请求过于频繁，请稍后重试。',
    unauthorized: '服务未通过身份验证，请检查服务设置。',
    unconfigured: '请先在设置中选择可用的服务。',
    credentialMissing: '请在设置中补充当前服务的凭据。',
    recipientChanged: '服务接收方已变化，请重新确认服务与授权。',
    permissionDenied: '未获准使用该来源，已停止提供给服务。',
    incomplete: '本次返回的内容不完整，已保留上次有效的结果。',
    memoryChanged: '本机记忆有变化，请返回后重新核对。',
    review: '写入结果待核对。请先核实磁盘内容和批次记录。',
    state: '暂时无法核实本机记录，请返回后重新检查。',
  }),
);
export function explain(code: string) {
  return messages.get(code) ?? '暂时无法完成操作，请检查后重试。';
}

export function fileName(path: string) {
  return path.slice(path.lastIndexOf('/') + 1);
}
export function normalized(text: string) {
  return text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

// Shared terms are used to rank local candidates, never to authorize a source.
export function terms(value: string) {
  const tokens = new Set<string>();
  for (const [part] of normalized(value).matchAll(/[\p{Script=Han}]+|[\p{L}\p{N}]+/gu)) {
    if (!/\p{Script=Han}/u.test(part)) tokens.add(part);
    else for (let i = 1; i < part.length; i++) tokens.add(part.slice(i - 1, i + 1));
  }
  return tokens;
}
export function shared(a: Set<string>, b: Set<string>) {
  let count = 0;
  for (const key of a) if (b.has(key)) count++;
  return count;
}
