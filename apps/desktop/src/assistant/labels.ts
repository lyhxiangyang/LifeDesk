import type { Service } from './index';
import { codexEndpoint } from './endpoints';

export function modelLabel(service: Service) {
  return service.endpoint === codexEndpoint && service.model === 'default'
    ? '助手默认'
    : service.model.trim().replace(/\s+/g, ' ');
}

// Display only. Routing, saved history and model input keep their own fields.
function describe(service: Service) {
  const { id } = service;
  // Native selectors and assistive readers may collapse repeated spaces.
  const name = service.name.trim().replace(/\s+/g, ' ');
  const account = service.account.trim().replace(/\s+/g, ' ');
  const model = modelLabel(service);
  if (service.endpoint === codexEndpoint)
    return { id, name, account, model, host: 'Codex（联网）', endpoint: '本机 Codex（联网）' };
  try {
    const url = new URL(service.endpoint);
    if (url.protocol === 'https:') {
      // Never reflect userinfo, a query or a fragment from an untrusted address.
      return { id, name, account, model, host: url.host, endpoint: url.origin + url.pathname };
    }
  } catch {
    // A malformed setting must not prevent the user from selecting another service.
  }
  return { id, name, account, model, host: '地址不可用', endpoint: '地址不可用' };
}

type Description = ReturnType<typeof describe>;

// Only the invitation to open the confirmation can omit shared path segments.
function appendPath(item: Description, different: Description[]) {
  if (different.some((other) => other.host !== item.host)) return null;
  const paths = [item, ...different].map((row) => row.endpoint.split('/').slice(3));
  const [path] = paths;
  if (paths.some((other) => other.length !== path.length)) return null;
  const common = (i: number) => paths.every((other) => other[i] === path[i]);
  let start = 0,
    end = path.length;
  while (start < end && common(start)) start++;
  while (end > start && common(end - 1)) end--;
  const excerpt = path.slice(start, end).join('/');
  if (!excerpt || (start === 0 && end === path.length)) return null;
  return '…/' + excerpt + (end < path.length ? '/…' : '');
}

function concise(item: Description, all: Description[], append: boolean) {
  const parts = [item.name];
  let matches = all.filter((other) => other.name === item.name);
  for (const field of ['account', 'model'] as const) {
    const remaining = matches.filter((other) => other[field] === item[field]);
    if (remaining.length < matches.length) parts.push(item[field]);
    matches = remaining;
  }
  const different = matches.filter((other) => other.endpoint !== item.endpoint);
  if (different.length) {
    const pathNeeded = different.some((other) => other.host === item.host);
    const path = append && pathNeeded ? appendPath(item, different) : null;
    parts.push(path ?? (pathNeeded ? item.endpoint.replace(/^https:\/\//, '') : item.host));
  }
  return parts.join(' · ');
}

function format(s: Service, all: readonly Service[], mode: 'full' | 'short' | 'append') {
  const item = describe(s);
  const others = all.filter((other) => other.id !== s.id).map(describe);
  const rows = [item, ...others];
  function label(row: Description) {
    return mode === 'full'
      ? [row.name, '账户 ' + row.account, '模型 ' + row.model, row.endpoint].join(' · ')
      : concise(row, rows, mode === 'append');
  }
  const text = label(item);
  // Check the displayed text itself, including names containing separators.
  const duplicates = others.filter(
    (other) =>
      (text === other.name || text.startsWith(other.name + ' · ')) && label(other) === text,
  );
  let length = 1;
  while (length < s.id.length && duplicates.some((other) => other.id.endsWith(s.id.slice(-length))))
    length++;
  const suffix = duplicates.length ? ' · 编号 ' + s.id.slice(-length) : '';
  return { label: text + suffix, item, suffix };
}

export function serviceLabel(s: Service, all: readonly Service[], full = false): string {
  return format(s, all, full ? 'full' : 'short').label;
}

export function appendServiceLabel(s: Service, all: readonly Service[]) {
  return format(s, all, 'append').label;
}

// Keep the visible parts and the accessible name on the same sanitized address.
export function serviceDetails(s: Service, all: readonly Service[]) {
  const { label, item, suffix } = format(s, all, 'full');
  const { name, account, model, endpoint } = item;
  return { label, name, account, model, endpoint, suffix };
}
