import { expect, test } from 'vitest';
import type { NoteSnapshot, SearchHit } from '../bridge';
import { generate } from './generate';
import { book, memorySummary } from './memory';
import { localRecommendations } from './recommend';
import { loadReview, plan } from './review';
import { hit, item, json, memory, note, reply, setup } from './testSupport';
import { writeSelected } from './write';

const refund = '已发货订单被拒收后，物流更新为“退回签收”时发起原路退款，运费按责任方扣减。';
const inventory = '退回商品经质检并重新入库后，恢复可售库存并同步台账。';
const intro = '退款申请以履约状态为判断依据，先核对订单和渠道流水。';
const table = [
  '| 订单状态 | 处理方式 | 库存动作 |',
  '| --- | --- | --- |',
  '| 待支付 | 取消订单 | 释放预占库存 |',
  '| 已支付未发货 | 原路退款 | 撤单后回补 |',
  '| 已发货 | 先申请退货 | 入库确认后回补 |',
].join('\n');
const link = '相关说明见 [渠道时效](退款原路退回时效.md)。';
const log = [
  '| 流水号 | 库存变化 | 处理结果 |',
  '| --- | --- | --- |',
  '| IN-2611 | +4 | 退货入库已核验 |',
  '| RS-2612 | -2 | 订单预占 |',
  '| RV-2613 | +2 | 撤单成功，已回补 |',
].join('\n');
const rule = '以单号和回补批次去重。同一回执重放时，沿用原流水号，不能再次增加可用数量。';
function trial() {
  const mock = setup();
  const { a, b, docs, search, ctx, send } = mock;
  a.info.path = '订单退款规则.md';
  a.content =
    [
      '# 订单退款规则',
      intro,
      '## 退款前置条件',
      table,
      '## 例外与自提规则',
      '门店自提订单先核对核销记录。已核销时，由门店寄回退回凭证。',
      link,
      '旧版退款',
    ].join('\n\n') + '\n';
  b.info.path = '库存台账.md';
  const summary = '按门店与货品分别记账。只有收到撤单成功回执，才允许新增一笔回补流水。';
  b.content =
    [
      '# 库存台账',
      summary,
      '## 门店库存流水',
      log,
      '## 回补校验',
      rule,
      '\x60\x60\x60text\nexample = "库存记录"\n\x60\x60\x60',
      '门店库存',
    ].join('\n\n') + '\n';
  const page = (id: string, title: string, text: string) =>
    note('shop', id, title + '.md', '# ' + title + '\n\n' + text);
  const timing = page('times', '退款原路退回时效', '回看[政策原文](订单退款规则.md)。');
  const record = page('record', '重复退款排查记录', '参阅[库存台账](库存台账.md)。');
  const reading = page('reading', '从售后政策看订单履约', '个人阅读标识 · 读书笔记。');
  docs.push(timing, record, reading);
  // Preserve the search result order, fields and misleading excerpts. Neither
  // query sees the desired section for its own file in the returned excerpts.
  function result(
    doc: NoteSnapshot,
    field: SearchHit['field'] = 'body',
    section?: string,
    snippet?: string,
  ): SearchHit {
    const [heading, first] = doc.content.split('\n\n');
    return {
      ...hit(doc, section ?? heading.slice(2)),
      field,
      snippet: snippet ?? (field === 'body' ? heading : first),
    };
  }
  const reference = result(a, 'body', '例外与自提规则', link);
  search.mockImplementation(async (text) =>
    text === refund
      ? [
          result(timing, 'title'),
          result(a, 'title'),
          result(record, 'title'),
          result(reading, 'title'),
          result(b, 'path'),
          result(timing),
          reference,
          result(record),
          result(reading),
          result(b, 'body', '门店库存流水', log),
        ]
      : [
          result(b, 'title'),
          result(timing, 'title'),
          result(b),
          result(record, 'body', undefined, record.content.split('\n\n')[1]),
          result(timing),
          result(a, 'body', '退款前置条件', table),
          reference,
        ],
  );
  ctx.history = [{ requestId: 'q', role: 'user', text: [refund, inventory].join('\n') }];
  send.mockImplementation(async (req) => reply(req, json(refund, inventory)));
  return { ...mock, timing };
}
async function organize({ ctx }: ReturnType<typeof setup>) {
  const result = await generate(ctx, { mode: 'initial' }, new AbortController().signal);
  if (!('memory' in result)) throw Error('missing memory');
  return result.memory;
}

test('replays ranked hits through selective confirmation and keeps the other conclusion pending', async () => {
  const mock = trial();
  const { api, docs, a, b, search, readNote, send, preview, confirm } = mock;
  const before = structuredClone(docs);
  const m = await organize(mock);
  expect(search.mock.calls.map(([text]) => text)).toEqual([refund, inventory]);
  expect(readNote).toHaveBeenCalledTimes(5);
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0].notes).toEqual([]);
  expect(JSON.stringify(m)).not.toContain(rule);
  const plans = (await loadReview(api, m)).files.map((f) => plan(f, {}));
  expect(plans.map((p) => p.edits.map((e) => e.section?.label))).toEqual([
    ['退款前置条件'],
    ['回补校验'],
  ]);
  expect(plans[0].edits[0].section?.table).toBe(true);
  expect(plans[0].edits[0].conflict).toBeUndefined();
  const order = before[0].content.replace(table, table + '\n\n' + refund);
  expect(plans[0].content).toBe(order);
  expect(plans[1].content).toBe(before[1].content.replace(rule, rule + '\n\n' + inventory));
  expect(preview).not.toHaveBeenCalled();
  expect(confirm).not.toHaveBeenCalled();
  expect(docs).toEqual(before);
  await writeSelected(api, m, plans, [plans[0].id]);
  expect(preview.mock.calls[0][0]).toHaveLength(1);
  expect(a.content).toBe(order);
  expect(docs.slice(1)).toEqual(before.slice(1));
  expect(await memorySummary(api, 'thread')).toEqual({ exists: true, pending: 1 });
  const reopened = await loadReview(api, (await book(api, 'thread'))!);
  expect(reopened.files.map((f) => f.target.path)).toEqual([b.info.path]);
  expect(plan(reopened.files[0], {}).content).toBe(plans[1].content);
  expect((await organize(mock)).items.map((i) => i.targets.map((t) => t.noteId))).toEqual([
    ['alpha'],
    ['beta'],
  ]);
});

test('previous snippet-only guesses are choices on reopen and are replaced on refresh', async () => {
  const mock = trial();
  const targets = [mock.timing, mock.a].map(({ info }) => ({
    vaultId: info.vaultId,
    noteId: info.id,
    path: info.path,
    revision: info.version,
    section: info.path.slice(0, -3),
  }));
  mock.store.set('thread', memory([{ ...item(refund), targets }]));
  const prior = (await book(mock.api, 'thread'))!;
  expect(prior.items[0].candidates).toHaveLength(2);
  expect((await loadReview(mock.api, prior)).files).toHaveLength(0);
  await organize(mock);
  const refreshed = await organize(mock);
  expect(refreshed.items.map((i) => i.targets.map((t) => t.noteId))).toEqual([['alpha'], ['beta']]);
  expect(refreshed.items.every((i) => !i.candidates)).toBe(true);
});

const inspection = '实验设备断电后必须核验温度记录。';
function laboratory() {
  const mock = setup();
  const { a, b } = mock;
  a.info.path = '仪器操作规程.md';
  a.content =
    '# 仪器操作规程\n\n## 停机\n\n### 测温要求\n\n实验设备断电后需登记温度记录。\n\n附记暂存。';
  b.info.path = '实验设备断电温度记录.md';
  b.content =
    '# 实验设备断电温度记录\n\n参阅[操作规程](手册.md)。\n\n## 示例\n\n### 场景一\n\n' + inspection;
  mock.ctx.history[0].text = inspection;
  mock.send.mockImplementation(async (req) => reply(req, json(inspection)));
  mock.search.mockImplementation(async () => [hit(b, '示例'), hit(a, '仪器操作规程')]);
  return mock;
}

test('a real nested paragraph wins over a different exact-title example, including its descendants', async () => {
  const mock = laboratory();
  const m = await organize(mock);
  expect(m.items[0].targets).toMatchObject([{ noteId: 'alpha', section: '测温要求' }]);
  mock.a.info.version = 'v2';
  mock.a.content = '前言\n\n' + mock.a.content;
  const file = (await loadReview(mock.api, m)).files[0];
  expect(plan(file, {}).content).toBeUndefined();
  const position = file.sections.at(-1)!.start;
  expect(plan(file, { [m.items[0].id]: { position } }).content).toContain(inspection);
});

test('equally plausible files require a choice and an explicit multi-file decision survives regeneration', async () => {
  const mock = laboratory();
  mock.b.info.path = '检修操作规程.md';
  mock.b.content = mock.a.content;
  const result = await organize(mock);
  const [entry] = result.items;
  expect(entry.candidates).toHaveLength(2);
  expect(entry.targets).toEqual([]);
  expect((await loadReview(mock.api, result)).files).toHaveLength(0);
  const explicit = {
    ...entry,
    targets: entry.candidates!,
    candidates: undefined,
    manualTargets: true,
  };
  mock.store.set('thread', { ...result, items: [explicit] });
  expect((await organize(mock)).items).toEqual([explicit]);
});

test('competing blocks in one section cannot be silently appended to the end', async () => {
  const mock = laboratory();
  mock.a.content += '\n\n实验设备断电后需复查温度记录。';
  const m = await organize(mock);
  const file = (await loadReview(mock.api, m)).files[0];
  expect(file.target.anchor).toBeNull();
  expect(plan(file, {}).content).toBeUndefined();
  const section = file.sections.at(-1)!;
  const picked = plan(file, {
    [m.items[0].id]: { position: section.start, paragraph: section.paragraphs[0].start },
  });
  expect(picked.content).toContain(inspection + '\n\n附记暂存');
});

test('discards a stale hit, a failed read and an out-of-scope hit without forwarding any of them', async () => {
  const mock = laboratory();
  const other = note('elsewhere', 'hidden', '设备.md', inspection);
  mock.search.mockImplementation(async () => [
    hit(other, ''),
    { ...hit(mock.a, ''), revision: 'old' },
    hit(mock.b, ''),
  ]);
  mock.readNote.mockResolvedValueOnce(mock.a).mockRejectedValueOnce(Error('gone'));
  expect((await organize(mock)).items[0].targets).toEqual([]);
  expect(mock.readNote.mock.calls).toEqual([
    ['shop', 'alpha'],
    ['warehouse', 'beta'],
  ]);
  expect(mock.send).toHaveBeenCalledOnce();
});

test('cancellation stops a bounded local read and leaves the previous book unchanged', async () => {
  const mock = laboratory();
  const controller = new AbortController();
  mock.readNote.mockImplementationOnce(async () => {
    controller.abort();
    return mock.b;
  });
  await expect(generate(mock.ctx, { mode: 'initial' }, controller.signal)).rejects.toThrow(
    'cancelled',
  );
  expect(mock.readNote).toHaveBeenCalledOnce();
  expect(mock.put).not.toHaveBeenCalled();
});

test('local inspection is bounded per query and per generation', async () => {
  const mock = setup();
  const recommend = localRecommendations(mock.api);
  for (let i = 0; i < 5; i++) {
    const results = Array.from({ length: 12 }, (_, j) =>
      hit(note('shop', i + '-' + j, '设备.md', ''), ''),
    );
    await recommend(inspection, results);
    expect(mock.readNote.mock.calls.length).toBe(Math.min(24, (i + 1) * 8));
  }
});
