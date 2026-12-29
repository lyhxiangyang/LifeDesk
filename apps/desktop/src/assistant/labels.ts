import type { Service } from './index';

// Display only. Routing, saved history and model input keep their own fields.
function describe(service: Service) {
  const { id } = service;
  // Native selectors and assistive readers may collapse repeated spaces.
  const name = service.name.trim().replace(/\s+/g, ' ');
  const account = service.account.trim().replace(/\s+/g, ' ');
  const model = service.model.trim().replace(/\s+/g, ' ');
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

function concise(item: Description, all: Description[]) {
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
    parts.push(pathNeeded ? item.endpoint.replace(/^https:\/\//, '') : item.host);
  }
  return parts.join(' · ');
}

export function serviceLabel(s: Service, all: readonly Service[], full = false): string {
  const item = describe(s);
  const others = all.filter((other) => other.id !== s.id).map(describe);
  const rows = [item, ...others];
  function label(row: Description) {
    return full
      ? [row.name, '账户 ' + row.account, '模型 ' + row.model, row.endpoint].join(' · ')
      : concise(row, rows);
  }
  const text = label(item);
  // Check the displayed text itself, including names containing separators.
  const duplicates = others.filter(
    (other) =>
      (text === other.name || text.startsWith(other.name + ' · ')) && label(other) === text,
  );
  if (!duplicates.length) return text;
  let length = 1;
  while (length < s.id.length && duplicates.some((other) => other.id.endsWith(s.id.slice(-length))))
    length++;
  return text + ' · 编号 ' + s.id.slice(-length);
}
