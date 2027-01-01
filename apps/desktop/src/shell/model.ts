import type { Binding, Routing, Service, Settings, Usage } from '../assistant';
import { codexEndpoint } from '../assistant/endpoints';
import { serviceDetails } from '../assistant/labels';
export { validEndpoint } from '../assistant/endpoints';

// Only abbreviate Codex's fixed-format account tags. Keep enough of the suffix
// to distinguish the detected login from every configured account.
export function codexAccount(account: string, services: Service[], detected?: string) {
  if (!/^ChatGPT · [\da-f]{24}$/i.test(account)) return account;
  const accounts = services.filter((s) => s.endpoint === codexEndpoint).map((s) => s.account);
  if (detected) accounts.push(detected);
  let length = 6;
  while (length < 24 && accounts.some((a) => a !== account && a.endsWith(account.slice(-length))))
    length++;
  return length < 24 ? 'ChatGPT · …' + account.slice(-length) : account;
}

export function routingFor(settings: Settings, vaultId: string | null, choice: string): Routing {
  const { defaultServiceId, bindings } = settings;
  if (!vaultId) return { bindings, defaultServiceId: choice || null };
  const remaining = bindings.filter((binding) => binding.vaultId !== vaultId);
  const mode: Binding['mode'] = choice === 'default' || choice === 'disabled' ? choice : 'service';
  return {
    defaultServiceId,
    bindings: [...remaining, { vaultId, mode, serviceId: mode === 'service' ? choice : null }],
  };
}

export function receiver(service: Service) {
  const { name, account, model, endpoint } = serviceDetails(service, []);
  return [name, account, model, endpoint].join(' · ');
}

export function cost(usage: Usage) {
  const { status, inputTokens, outputTokens, price, estimatedCost } = usage;
  if (
    status !== 'ok' ||
    inputTokens === null ||
    outputTokens === null ||
    !price ||
    estimatedCost === null ||
    !Number.isFinite(estimatedCost)
  )
    return null;
  return { currency: price.currency, amount: estimatedCost };
}

export function totals(records: Usage[]) {
  const currencies = new Map<string, number>();
  let unknown = 0;
  for (const usage of records) {
    const value = cost(usage);
    if (!value) ++unknown;
    else currencies.set(value.currency, (currencies.get(value.currency) ?? 0) + value.amount);
  }
  return { currencies, unknown };
}
