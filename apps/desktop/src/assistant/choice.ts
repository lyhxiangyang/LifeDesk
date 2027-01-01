import type { AssistantApi, LocalAgent, ModelChoice, Service, Settings } from './index';
import { assistantIssue, detectedCodex } from './discovery';
import { effortsFor, invalidEffort } from './efforts';
import { codexEndpoint } from './endpoints';
import { assistantErrors } from './errors';

// This is a preference, never a route. Only the two public choice fields
// below are copied into an answer or an authorized organize request.
export type ModelOverride = ModelChoice & {
  serviceId: string;
  recipientId: string;
  baseModel: string;
  baseEffort: string | null;
};

export function overrideFor(service: Service, model: string, effort: string | null): ModelOverride {
  return {
    serviceId: service.id,
    recipientId: service.recipientId,
    baseModel: service.model,
    baseEffort: service.effort ?? null,
    model,
    effort,
  };
}

export function matchesBase(service: Service, choice: ModelOverride) {
  return (
    service.id === choice.serviceId &&
    service.recipientId === choice.recipientId &&
    service.model === choice.baseModel &&
    (service.effort ?? null) === choice.baseEffort
  );
}

export function choiceFields(choice?: ModelOverride) {
  return choice ? { modelChoice: { model: choice.model, effort: choice.effort } } : {};
}

export function catalogModel(agent: LocalAgent | undefined, model: string) {
  const id = model === 'default' ? agent?.defaultModel : model;
  return id && id !== 'default' && agent?.models.includes(id) ? id : undefined;
}

export function modelState(
  api: AssistantApi,
  settings: Settings | null,
  service: Service | null,
  choice?: ModelOverride,
) {
  const stale = !!choice && (!service || !matchesBase(service, choice));
  const active =
    service && choice && !stale
      ? { ...service, model: choice.model, effort: choice.effort }
      : service;
  const agent = service ? detectedCodex(api, settings, service) : undefined;
  const codex = active?.endpoint === codexEndpoint;
  const modelChanged = !!active && active.model !== service?.model;
  // A restored choice can be shown before the first explicit check, just as
  // a saved service can. Native preflight verifies it on every actual send.
  const invalidModel = modelChanged && (!codex || (!!agent && !catalogModel(agent, active.model)));
  const invalidLevel = !!active && invalidEffort(active, agent);
  const levels = effortsFor(active?.endpoint ?? null, active?.model ?? '', agent);
  const issue = stale
    ? '服务或接收方已变化，请重新选择模型或恢复跟随服务设置。'
    : assistantIssue(api, active) || (invalidModel ? assistantErrors.invalidModelSettings : '');
  return { active, agent, stale, invalidModel, invalidLevel, issue, ...levels };
}
