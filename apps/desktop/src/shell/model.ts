import type { Binding, Routing, Service, Settings, Usage } from '../assistant';

export function validEndpoint(text: string) {
  try {
    const url = new URL(text);
    return (
      /^https:\/\/[^/]+\//i.test(text) &&
      !/[?#\s\\]/.test(text) &&
      !url.username &&
      !url.password &&
      url.pathname !== '/' &&
      !text.split('/')[2].includes('@')
    );
  } catch {
    return false;
  }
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
  return [service.name, service.account, service.model, service.endpoint].join(' · ');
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
