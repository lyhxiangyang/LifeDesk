import { selectedIds } from './context';
import { hasContent } from './types';
import type { View } from './ui';

export function history(view: View) {
  const { current, others } = view.state;
  return [...others, ...(hasContent(current) ? [current] : [])].sort(
    (a, b) => b.updatedAt - a.updatedAt,
  );
}

export function scopeLabel({ host, state: { current } }: View) {
  const ids = selectedIds(current, host);
  if (!ids.length) return '不检索笔记';
  if (ids.length === host.vaults.length && !current.scope.vaultId) return '全部知识库';
  if (ids.length === 1) return host.vaults.find((v) => v.id === ids[0])?.name;
  return ids.length + ' 个知识库';
}

export function submits(
  event: Pick<
    KeyboardEvent,
    'key' | 'keyCode' | 'repeat' | 'shiftKey' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey'
  >,
  composing: boolean,
) {
  return (
    event.key === 'Enter' &&
    !event.shiftKey &&
    !event.repeat &&
    !event.altKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !composing &&
    !event.isComposing &&
    event.keyCode !== 229
  );
}
