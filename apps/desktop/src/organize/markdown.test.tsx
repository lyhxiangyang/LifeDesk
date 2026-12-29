import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test, vi } from 'vitest';
import { ReviewCard } from './ReviewCard';
import { ReviewPanel } from './ReviewPanel';
import { originalExcerpt } from './Placement';
import { memoryLabel } from './Library';
import { MemoryReferences, OrganizePanel } from './index';
import { describe, patch, regroup, scanSections } from './markdown';
import { plan, type FileReview } from './review';
import { TargetAdjustments, validName } from './TargetPicker';
import { item, memory, note, refund, setup, source } from './testSupport';

function file(content: string, text: string, section?: string): FileReview {
  const target = {
    vaultId: 'store',
    noteId: 'rules',
    path: '自提规则.md',
    section,
    revision: 'v1',
  };
  return {
    id: 'f',
    members: [{ index: 0, item: { ...item(text), targets: [target] } }],
    target,
    note: note('store', 'rules', target.path, content),
    sections: scanSections(content),
  };
}
const oldRule = '柜台核销后必须核验退回凭证。';
const newRule = '柜台核销后可以免验退回凭证。';
const conflict = '# 自提凭证\r\n\r\n' + oldRule + '\r\n\r\n## 尾注\r\n\r\n保留该条。\r\n';
test('counter-pickup exception requires an explicit choice and replaces only the conflicting text', () => {
  const review = file(conflict, newRule, '自提凭证');
  expect(plan(review, {}).content).toBeUndefined();
  expect(plan(review, { one: { mode: 'keep' } }).content).toBeUndefined();
  expect(plan(review, { one: { mode: 'condition', condition: '  ' } }).content).toBeUndefined();
  expect(plan(review, { one: { mode: 'replace' } }).content).toBe(
    conflict.replace(oldRule, newRule),
  );
  const appended = plan(review, {
    one: { mode: 'condition', condition: '仅限电子回执已验证的订单。' },
  });
  expect(appended.content).toBe(
    conflict.replace('## 尾注', '仅限电子回执已验证的订单。\r\n' + newRule + '\r\n\r\n## 尾注'),
  );
});
test.each(['- ' + oldRule, '2. ' + oldRule, '| 已核销 | ' + oldRule + ' | 门店 |'])(
  'keeps all surrounding syntax for an explicit correction %#',
  (line) => {
    const original = '# 柜台\r\n\r\n' + line + '\r\n';
    const review = file(original, newRule, '柜台');
    expect(plan(review, {}).content).toBeUndefined();
    expect(plan(review, { one: { mode: 'replace' } }).content).toBe(
      original.replace(oldRule, newRule),
    );
  },
);
test('a precise rule replacement leaves other sentences in its paragraph byte-for-byte intact', () => {
  const original = '# 规则\r\n\r\n先登记。' + oldRule + '每月复核。  \r\n保留中文和空格。';
  const review = file(original, newRule, '规则');
  expect(plan(review, { one: { mode: 'replace' } }).content).toBe(
    original.replace(oldRule, newRule),
  );
});
test.each([
  ['切断电源后必须核验编号。', '切断电源后可以免验编号。', true],
  ['装箱前扫描批号。', '装箱后扫描批号。', true],
  ['先封存样品，再核对温度。', '先核对温度，再封存样品。', true],
  ['验收时限为七天。', '验收时限为三天。', true],
  ['凭证保存30天。', '凭证保存60天。', true],
  ['先核对样品和流水。', '样品归还后记录温度。', false],
  ['登机前核对证件。', '登机后收起证件。', false],
  ['甲组不得移动设备。', '乙组可以移动设备。', false],
  ['样品不得拆封。', '样品可以登记。', false],
  ['样品不得拆封。', '包裹拆封。', false],
  ['必须核对编号，不能擅自销毁。', '可以核对编号，随后归档。', false],
  ['样品保存30天。', '样品数量为60件。', false],
])('requires the same action or subject to infer opposition %#', (old, current, blocked) => {
  const review = file('# 细则\n\n' + old, current, '细则');
  const preview = plan(review, {});
  expect(!!preview.edits[0].conflict).toBe(blocked);
  if (blocked) {
    expect(preview.content).toBeUndefined();
    expect(plan(review, { one: { mode: 'replace' } }).content).toBe('# 细则\n\n' + current);
  } else expect(preview.content).toContain(current);
});
test('a previous conclusion remains explicitly replaceable without a polarity word', () => {
  const old = '物料送往东库。';
  const review = file('# 物料\n\n' + old, '物料送往西库。', '物料');
  review.members[0].item.previous = { text: old, version: '1' };
  expect(plan(review, {}).edits[0].conflict?.text).toBe(old);
  expect(plan(review, { one: { mode: 'replace' } }).content).toBe('# 物料\n\n物料送往西库。');
});
test('unheaded multi-paragraph text waits for a user-selected position', () => {
  const original = '第一段\n\n第二段\n\n第三段';
  const review = file(original, '新内容');
  expect(plan(review, {}).content).toBeUndefined();
  const chosen = plan(review, { one: { position: 0, paragraph: original.indexOf('第二段') } });
  expect(chosen.content).toBe(original.replace('第三段', '新内容\n\n第三段'));
});
test.each(['\r\n', '\n', '\r'])(
  'retains original byte sequences, trailing spaces, final newline and fences %#',
  (eol) => {
    const before = [
      '\ufeff# 清单',
      '',
      '~~~md',
      '## 不定位',
      '~~~',
      '',
      '## 退款条件',
      '',
      '| 1 | 2 |',
      '| - | - |',
      '',
      '## 附注',
      '不变  ',
      '',
    ].join(eol);
    const review = file(before, refund, '退款条件');
    expect(review.sections.map((s) => s.label)).toEqual(['清单', '退款条件', '附注']);
    expect(plan(review, {}).content).toBe(
      before.replace('## 附注', refund + eol + eol + '## 附注'),
    );
  },
);
test('no blind append when a location is ambiguous or unsafe', () => {
  const review = file('# 资料\n\n## 例外\n\n甲\n\n## 例外\n\n乙', refund, '例外');
  expect(plan(review, {}).content).toBeUndefined();
  const exact = plan(review, { one: { position: review.sections[1].start } });
  expect(exact.content).toContain('甲\n\n' + refund + '\n\n## 例外');
  expect(plan(file('# 示例\n~~~\n## 伪造标题', refund), {}).content).toBeUndefined();
  expect(plan(file('---\nkey: value', refund), {}).content).toBeUndefined();
});
test('does not trust stale section metadata or replay existing content', () => {
  const stale = file(source, '核对金额。', '退款条件');
  stale.members[0].item.targets[0].revision = 'stale';
  expect(plan(stale, {}).content).toBeUndefined();
  expect(plan(file(refund, refund), {}).content).toBeUndefined();
});
test('renders model HTML and links as plain text, including in Markdown', () => {
  const text = '![图片](https://example.invalid/a) <img src=x> [[标题]]';
  const review = file('', text);
  const result = plan(review, {});
  expect(result.content).not.toContain('![图片]');
  expect(result.content).not.toContain('[[标题]]');
  expect(result.content).toContain('\\<img');
  const markup = renderToStaticMarkup(<ReviewCard {...cardProps} file={result} />);
  expect(markup).not.toContain('<img src=x>');
  expect(markup).toContain('&lt;img');
});
test('full preview groups repeated sections as complete blocks, preserves tables and never drops descendants', () => {
  const before =
    '# 手册\r\n\r\n## 核验\r\n\r\n| 甲 | 乙 |\r\n\r\n## 留存\r\n\r\n留存七日。\r\n\r\n## 核验\r\n\r\n### 例外\r\n\r\n纸质件。';
  const { labels, order, content } = regroup(before);
  expect(labels).toEqual(['核验', '留存', '核验']);
  expect(order).toEqual([0, 2, 1]);
  expect(content.match(/## 核验/g)).toHaveLength(1);
  expect(content).toContain('| 甲 | 乙 |\r\n\r\n### 例外');
  expect(content).toContain('纸质件。\r\n## 留存');
  expect(content).toContain('留存七日。');
  expect(() => regroup(before, [0, 0, 1])).toThrow();
  expect(regroup(before, [0, 1, 2]).content).toBe(before);
});
test('missing or empty edits cannot turn an update into a blank document', () => {
  const before = '保留正文。';
  const edit = describe(
    item('  '),
    { vaultId: 'store', noteId: 'rules', path: '规则.md' },
    before,
    '1',
    scanSections(before),
  );
  expect(() => patch(before, [edit])).toThrow();
  expect(() => patch(before, [])).toThrow();
});
test.each(['', '..', '../杂项', 'a/b', '\\路径', 'con.md', 'NUL', 'a:', '名字.', '.md'])(
  'blocks unsafe new Markdown names %#',
  (name) => {
    expect(validName(name)).toBe(false);
  },
);
const cardProps = {
  vaults: [{ id: 'store', name: '商店', root: 'virtual' }],
  catalogs: {},
  openSettings: vi.fn(),
  openNote: vi.fn(),
  single: false,
  full: false,
  blocked: false,
  checked: false,
  onToggle: vi.fn(),
  onChoose: vi.fn(),
  onDecide: vi.fn(),
  onOrder: vi.fn(),
};
test('shows the exact target and separate disclosure; a conflicted file has no selectable checkbox', () => {
  const normal = renderToStaticMarkup(
    <ReviewCard {...cardProps} file={plan(file(source, refund, '退款条件'), {})} />,
  );
  expect(normal).toContain('type="checkbox"');
  expect(normal).not.toContain('checked=""');
  expect(normal).toContain('查看原文');
  expect(normal).toContain('表格下方');
  const blocked = renderToStaticMarkup(
    <ReviewCard {...cardProps} file={plan(file(conflict, newRule, '自提凭证'), {})} />,
  );
  expect(blocked).not.toContain('type="checkbox"');
  for (const label of [oldRule, newRule, '保留原文', '替换旧规则', '补充适用条件'])
    expect(blocked).toContain(label);
});
test('adjusting a destination and adding another remain distinct operations', () => {
  const review = file(source, refund, '退款条件');
  const markup = renderToStaticMarkup(
    <TargetAdjustments {...cardProps} item={review.members[0].item} index={0} />,
  );
  expect(markup.match(/更换目标/g)).toHaveLength(1);
  expect(markup.match(/添加目标/g)).toHaveLength(1);
  expect(markup.match(/移除目标/g)).toHaveLength(1);
  expect(markup).toContain('再写入一篇笔记');
  expect(markup).toContain('aria-label="新笔记名称"');
});
test('the normal preview keeps controls folded, displays a zero count and preserves full mode', () => {
  const result = plan(file(source, refund, '退款条件'), {});
  const normal = renderToStaticMarkup(<ReviewCard {...cardProps} file={result} />);
  expect(normal).toContain('调整写入');
  expect(normal).toContain('aria-label="选择写入');
  expect(normal).not.toContain('<select');
  expect(normal).not.toContain('<textarea');
  expect(normal).not.toContain('核对原句');
  expect(normal).not.toContain('当前笔记原文');
  const full = renderToStaticMarkup(<ReviewCard {...cardProps} full single file={result} />);
  expect(full).toContain('当前笔记原文');
  expect(full).toContain('全文重整预览');
  const { ctx } = setup();
  const view = renderToStaticMarkup(
    <ReviewPanel
      {...ctx}
      {...cardProps}
      data={{ memory: memory(), warning: '', full: false }}
      onClose={vi.fn()}
      onBack={vi.fn()}
      onFull={vi.fn()}
      setBusy={vi.fn()}
      onReference={vi.fn()}
      onNotice={vi.fn()}
      refresh={vi.fn()}
      updated={vi.fn()}
    />,
  );
  expect(view).toContain('role="region"');
  expect(view).toMatch(/<button disabled=""[^>]*>确认写入 0 篇/);
});
test('an ambiguous preview exposes only the necessary position choice before adjustments', () => {
  const review = file('开篇\n\n另一段', refund);
  const markup = renderToStaticMarkup(<ReviewCard {...cardProps} file={plan(review, {})} />);
  expect(markup.match(/<select/g)).toHaveLength(1);
  expect(markup).toContain('未能可靠定位');
  expect(markup).toContain('段落后');
  expect(markup).toContain('aria-label="写入位置');
  expect(markup).toMatch(/type="checkbox"[^>]*disabled/);
});
test('the original excerpt follows the chosen block, skipping later paragraphs and fenced content', () => {
  const before = '# 审核\n\n第一段。\n\n第二段。\n\n~~~txt\n不相关的示例\n~~~\n\n尾句。';
  const review = file(before, '新增审核步骤。', '审核');
  const positioned = plan(review, { one: { position: 0, paragraph: before.indexOf('第二段') } });
  expect(originalExcerpt(positioned.edits[0])).toBe('第二段。');
  const table = plan(file(source, refund, '退款条件'), {});
  expect(originalExcerpt(table.edits[0])).toContain('阶段');
  expect(originalExcerpt(table.edits[0])).toContain('待付款');
  expect(originalExcerpt(table.edits[0])).not.toContain('尾行');
});
test('memory cards show distinct first sentences and retain their conversation source', () => {
  const first = item('周三送达。登记后分拣。', 'a');
  const next = item('周四返还。', 'b');
  const m = memory([first, next]);
  expect(memoryLabel(m, first)).toEqual({
    title: '周三送达。',
    body: '登记后分拣。',
    source: m.title,
  });
  expect(memoryLabel(m, next)).toEqual({ title: '周四返还。', body: '', source: m.title });
  const repeated = item('周三送达。另一批次。', 'c');
  m.items.push(repeated);
  expect(memoryLabel(m, repeated).title).not.toBe(memoryLabel(m, first).title);
  expect(memoryLabel(memory([next]), next).title).toBe(m.title);
});
test('single-note conversations cannot open the cross-conversation library', () => {
  const { ctx, api, a } = setup();
  const scope = {
    ...ctx.scope,
    docId: a.info.id,
    vaultIds: [a.info.vaultId],
    vaultId: a.info.vaultId,
  };
  const markup = renderToStaticMarkup(
    <OrganizePanel
      {...ctx}
      {...cardProps}
      action={{ id: 'x', mode: 'library' }}
      scope={scope}
      note={a}
      onReference={vi.fn()}
      onNotice={vi.fn()}
      onClose={vi.fn()}
      refresh={vi.fn()}
      updated={vi.fn()}
    />,
  );
  expect(markup).toContain('无法核对');
  expect(markup).not.toContain('搜索本机记忆');
  expect(
    renderToStaticMarkup(<MemoryReferences api={api} references={[]} onChange={vi.fn()} />),
  ).toBe('');
});
