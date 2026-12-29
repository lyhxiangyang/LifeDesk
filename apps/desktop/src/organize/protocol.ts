import { check, normalized, Problem, shared, terms, uid } from './common';
import { isAccepted, replaceConclusion, type Receipt } from './memory';
import type { Conclusion, Memory } from './types';

interface Proposal {
  text: string;
  kind: 'fact' | 'suggestion';
  quote: string;
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value).length === keys.length &&
    keys.every((k) => Object.prototype.hasOwnProperty.call(value, k))
  );
}
function plain(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= 4096 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(
      value,
    )
  );
}

export function parseProposals(raw: string): Proposal[] {
  check(raw.length <= 131072, 'invalidResponse');
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new Problem('invalidResponse');
  }
  check(
    exact(data, ['items']) &&
      Array.isArray(data.items) &&
      data.items.length >= 1 &&
      data.items.length <= 128,
    'invalidResponse',
  );
  // JSON.parse discards duplicate object keys. Count the member names in the
  // wire representation too, skipping complete strings (including escapes).
  let keys = 0;
  for (const token of raw.matchAll(/"(?:[^"\\]|\\.)*"\s*(:)?/g)) if (token[1]) keys++;
  check(keys === 1 + 3 * data.items.length, 'invalidResponse');
  const seen = new Set<string>();
  return data.items.map((row: unknown) => {
    check(
      exact(row, ['text', 'kind', 'quote']) &&
        plain(row.text) &&
        row.text.trim() !== '' &&
        plain(row.quote) &&
        ((row.kind === 'fact' && !!row.quote.trim()) ||
          (row.kind === 'suggestion' && row.quote === '')),
      'invalidResponse',
    );
    check(!seen.has(normalized(row.text)), 'invalidResponse');
    seen.add(normalized(row.text));
    return { text: row.text, kind: row.kind, quote: row.quote };
  });
}

export interface Evidence {
  user: string[];
  accepted: Conclusion[];
  requestId: string;
  recipientId: string;
  sourceVaults: string[];
}
const question = /[?？]|是否|能否|如何|怎样|怎么|什么时候|吗[。！]?$/;
const opinion =
  /我(们)?(认为|觉得|希望|建议|倾向|计划|想|偏好)|我个人|在我看来|也许|可能|最好|建议|或许|拟定|暂定/;
const correction = /更正|纠正|改为|改成|修正|以.{1,35}为准|不再|取消原|调整为|此前说错/;

function classify(proposal: Proposal, evidence: Evidence): Conclusion['kind'] {
  const { kind, text, quote } = proposal;
  if (kind === 'suggestion' || !quote.trim()) return 'suggestion';
  // A quote must support this statement. A fragment of a question or of a
  // negated sentence cannot be used as proof of the opposite assertion.
  const surface = (s: string) => normalized(s).replace(/[。！.;；]$/, '');
  const supported = (s: string) => surface(s).replace(/^(?:更正|纠正|修正)[,:、 ]+/, '');
  const fragments = (s: string) =>
    (s.match(/[^。！？!?；;\n]+[。！？!?；;]?/g) ?? []).map((t) => t.trim()).filter(Boolean);
  const line = evidence.user
    .flatMap((s) => [s, ...fragments(s)])
    .find((s) => s.includes(quote) && surface(s) === surface(quote) && !question.test(s));
  const accepted = evidence.accepted.find((i) => isAccepted(i) && i.text === quote);
  if (!line && !accepted) return 'suggestion';
  const claim = surface(text);
  if (
    !claim ||
    (surface(quote) !== claim &&
      supported(quote) !== claim &&
      !fragments(quote).some((s) => supported(s) === claim))
  )
    return 'suggestion';
  if (accepted && !line) return accepted.kind;
  return opinion.test(line ?? '') ? 'opinion' : 'fact';
}

export function conclusions(raw: string, evidence: Evidence): Conclusion[] {
  return parseProposals(raw).map((p) => {
    const kind = classify(p, evidence);
    return {
      id: uid(),
      version: '1',
      requestId: evidence.requestId,
      recipientId: evidence.recipientId,
      sourceVaults: evidence.sourceVaults,
      text: p.text,
      quote: kind === 'suggestion' ? '' : p.quote,
      kind,
      enabled: kind !== 'suggestion',
      targets: [],
    };
  });
}

function topicScore(a: string, b: string) {
  const left = terms(a),
    right = terms(b);
  const overlap = shared(left, right);
  return overlap >= 2 ? overlap / Math.max(1, Math.min(left.size, right.size)) : 0;
}

export function mergeItems(previous: Memory, proposed: Conclusion[], rows: Receipt[]) {
  const items = previous.items.slice();
  const replaced = new Set<string>();
  for (const item of proposed) {
    const same = items.find((i) => normalized(i.text) === normalized(item.text));
    // A repeated model assertion cannot adopt an earlier suggestion or
    // reactivate a disabled item. Only explicit user actions do that.
    if (
      same ||
      items.some((i) => i.previous && normalized(i.previous.text) === normalized(item.text))
    )
      continue;
    const candidates = previous.items.filter(
      (i) =>
        isAccepted(i) &&
        !replaced.has(i.id) &&
        i.recipientId === item.recipientId &&
        topicScore(i.text, item.text) >= 0.45,
    );
    const old = candidates[0];
    if (old && candidates.length === 1 && isAccepted(item) && correction.test(item.quote)) {
      items[items.indexOf(old)] = replaceConclusion(old, item, rows);
      replaced.add(old.id);
    } else items.push(item);
  }
  return items;
}
