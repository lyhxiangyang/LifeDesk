import type { DesktopApi, SearchHit } from '../bridge';
import { check, normalized, shared, terms } from './common';
import { scanSections, type Section } from './markdown';
import type { Target } from './types';

export interface Recommendation {
  targets: Target[];
  candidates?: Target[];
}

const example = /示例|例子|样例|演示|举例|案例|样本|(?:^|\s)(?:examples?|samples?|demo)(?:\s|$)/i;
const policy =
  /条件|校验|规则|要求|约束|标准|规范|须知|步骤|限制|流程|例外|必须|允许|不得|不能|禁止|应当|仅限|方可|需要|才可|(?:^|\s)(?:must|policy|rules?)(?:\s|$)/i;

function evidence(block: Section['blocks'][number]) {
  const text = block.text
    .replace(
      /!?\[[^\]\r\n]*\]\([^\r\n)]*\)|\[\[[^\]\r\n]*\]\]|\x60[^\x60\r\n]*\x60|https?:\/\/\S+/gi,
      ' ',
    )
    .trim();
  if (!text || example.test(text.slice(0, 6))) return '';
  // A pointer or an isolated tag is not evidence about the rule itself.
  if (
    /^(?:相关)?(?:说明|资料|链接|详情)?(?:见|回看|参见|参阅|参考|详见|查看|阅读|请见|see)?[\s：:。.,，]*$/i.test(
      text,
    )
  )
    return '';
  if (!block.inTable) return text.length < 6 && !/[。！？.!?]/.test(text) ? '' : text;
  const rows = text.split(/\r\n?|\n/).filter((line) => !/^[\s|:-]+$/.test(line));
  const data = rows.slice(1);
  // Dated events, sequential IDs and signed quantities describe instances.
  // Do not infer a policy insertion site from a log of such events.
  const records = data.filter((line) =>
    /^\s*\|?\s*(?:[a-z]+[-_])?\d+([./:-]\d+)*\s*\||\|\s*[+-]\d+\s*\|/i.test(line),
  );
  return data.length && records.length * 2 < data.length ? rows.join('\n') : '';
}

function close(best: number, other: number) {
  return best - other <= 1 || other >= best * 0.82;
}

function assess(words: Set<string>, sections: Section[], hits: SearchHit[]) {
  const hit = hits[0];
  const title = Math.min(3, shared(words, terms(hit.title)));
  const hints = new Set(
    hits.filter((h) => h.field === 'body' && h.section).map((h) => normalized(h.section!)),
  );
  const ranks: { score: number; section: string; anchor: number }[] = [];
  let exampleLevel = 0;
  for (const s of sections) {
    if (exampleLevel && s.level > exampleLevel) continue;
    exampleLevel = example.test(s.label) ? s.level : 0;
    if (exampleLevel || !s.safe) continue;
    const detail = s.level > 1;
    const heading = detail ? Math.min(3, shared(words, terms(s.label))) : 0;
    for (const block of s.blocks) {
      const body = evidence(block);
      if (!body) continue;
      const overlap = Math.min(8, shared(words, terms(body)));
      const rule = policy.test(body) || (detail && policy.test(s.label));
      // Title matches count once per file. A topic without local wording
      // needs a specific policy section, not just an overview or a link.
      if (
        !heading &&
        !overlap &&
        !(detail && rule && (title >= 2 || (title && hints.has(normalized(s.label)))))
      )
        continue;
      if (!title && !heading && overlap < 2) continue;
      const score = 2 * overlap + 2 * heading + Number(rule) + Number(detail);
      ranks.push({ score, section: s.label, anchor: block.start });
    }
  }
  ranks.sort((a, b) => b.score - a.score);
  const best = ranks[0];
  if (!best) return;
  const ambiguous = ranks[1] && close(best.score, ranks[1].score);
  const target: Target = {
    vaultId: hit.vaultId,
    noteId: hit.docId,
    path: hit.path,
    revision: hit.revision,
    section: ambiguous ? undefined : best.section,
    anchor: ambiguous ? null : best.anchor,
  };
  return { target, score: best.score + 3 * title };
}

// Deliberately scoped to one generation. A document may match multiple
// queries, but none of its text enters a request, a receipt or the memory.
export function localRecommendations(api: DesktopApi, signal?: AbortSignal) {
  const cache = new Map<string, Section[]>();
  return async (text: string, hits: SearchHit[]): Promise<Recommendation> => {
    const documents = new Map<string, SearchHit[]>();
    for (const hit of hits) {
      const key = JSON.stringify([hit.vaultId, hit.docId, hit.path, hit.revision]);
      const list = documents.get(key) ?? [];
      list.push(hit);
      documents.set(key, list);
    }
    const words = terms(text);
    const ranked: { target: Target; score: number }[] = [];
    for (const [key, matches] of [...documents].slice(0, 8)) {
      check(!signal?.aborted, 'cancelled');
      const h = matches[0];
      let sections = cache.get(key);
      if (!sections) {
        if (cache.size >= 24) continue;
        const snapshot = await api.readNote(h.vaultId, h.docId).catch(() => null);
        check(!signal?.aborted, 'cancelled');
        const info = snapshot?.info;
        sections =
          snapshot &&
          info?.vaultId === h.vaultId &&
          info.id === h.docId &&
          info.path === h.path &&
          info.version === h.revision &&
          snapshot.content.length <= 256 * 1024
            ? scanSections(snapshot.content)
            : [];
        cache.set(key, sections);
      }
      const result = assess(words, sections, matches);
      if (result) ranked.push(result);
    }
    ranked.sort((a, b) => b.score - a.score);
    if (!ranked.length) return { targets: [] };
    const candidates = ranked.filter((r) => close(ranked[0].score, r.score)).map((r) => r.target);
    return candidates.length === 1 ? { targets: candidates } : { targets: [], candidates };
  };
}
