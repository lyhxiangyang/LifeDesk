import assert from 'node:assert/strict';
import test from 'node:test';
import { Lines, Session, caret, pasteRange } from '../src/session';
import { imageDestination, localTarget } from '../src/resources';
import { splitMarkdown, sourceUnits } from '../src/markdown';
import { longSample, sample } from './fixture';

test('a 10k+ Chinese note retains every code unit and line ending in three round trips', () => {
  assert.ok(longSample.match(/\p{Script=Han}/gu)!.length > 10_000);
  let text = '\ufeff' + longSample.replace('记录员', '记录员\n') + '\r\n \r\n';
  const original = text;
  for (let pass = 0; pass < 3; pass++) {
    const pieces = splitMarkdown(text);
    const body = pieces.map((part) => part.gap + part.text).join('');
    text = body + text.slice(body.length);
    assert.deepEqual(Buffer.from(text), Buffer.from(original));
    assert.equal(pieces[2]!.text, '<!-- 留在原位，保留  空格 -->');
  }
});

test('source offsets include CRLF and UTF-16 surrogate pairs', () => {
  const lines = new Lines('甲\r\n乙\n🛟\r\n己\r\n');
  const normalized = lines.value.replaceAll('\r\n', '\n');
  for (let i = 0; i <= normalized.length; i++) {
    assert.equal(lines.normalized(lines.raw(i)), i);
    assert.equal(
      lines.value.slice(0, lines.raw(i)).replaceAll('\r\n', '\n'),
      normalized.slice(0, i),
    );
  }
  assert.equal(
    lines.apply([
      { from: 0, to: 1, insert: '新\n甲' },
      { from: 7, to: 8, insert: '庚' },
    ]).value,
    '新\r\n甲\r\n乙\n🛟\r\n庚\r\n',
  );
});

test('untouched mixed line endings survive an insertion in a different paragraph', () => {
  const original = '一\n二\r\n三\r四\n';
  assert.equal(
    new Lines(original).apply([{ from: 3, to: 3, insert: '，' }]).value,
    original.replace('二', '二，'),
  );
});

test('selectors ignore Markdown syntax and link URLs, preserving repeated text in cells', () => {
  const pieces = splitMarkdown(
    '## **海** [海](海.md) 和 `海`\r\n\r\n| 甲 | 甲 |\n|:-|-:|\n| 乙 | 乙 |',
  );
  for (const [i, visible] of ['海 海 和 海', '甲甲乙乙'].entries()) {
    const block = pieces[i]!;
    const units = sourceUnits(block);
    assert.equal(units.map(({ from, to }) => block.text.slice(from, to)).join(''), visible);
    assert.equal(new Set(units.map((u) => u.from)).size, units.length);
  }
});

test('explicit fallback for unknown extensions, unsafe HTML, reference definitions and irregular tables', () => {
  for (const fragment of [
    ':::diagram\n设定\n:::',
    '[[旧语法]]',
    '{{扩展}}',
    '$$a+b$$',
    '<img src=x>',
    '<script>1</script>',
    '[正文][注]\n\n[注]: note.md',
    '[^1]: 脚注',
    '|甲|乙|\n|-|-|\n|甲|乙|丙|',
    '<!-- 注释 --> <div>',
  ]) {
    assert.throws(() => splitMarkdown(longSample + '\r\n' + fragment));
  }
  assert.throws(() => splitMarkdown('---\na: 1\n---\n正文'));
  assert.doesNotThrow(() => splitMarkdown('```md\n<script>\n[[链接]]\n```\n\n' + sample));
});

test('IME candidates hold history until one final edit, then restore both selection ends', () => {
  const session = new Session('甲乙');
  const start = { value: '甲乙', selection: { anchor: 2, head: 1 } };
  assert.equal(session.update(start), false);
  session.beginComposition();
  for (const value of ['甲y', '甲yi', '甲已']) {
    assert.equal(session.update({ value, selection: caret(value.length) }), false);
    assert.equal(session.travel(false), false);
  }
  assert.equal(session.endComposition(), true);
  assert.equal(session.travel(false), true);
  assert.deepEqual(session.current, start);
  assert.equal(session.travel(false), false);
  assert.equal(session.travel(true), true);
  assert.equal(session.current.value, '甲已');
});

test('a canceled composition and selection changes do not consume history', () => {
  const session = new Session('甲');
  session.beginComposition();
  session.update({ value: '甲a', selection: caret(2) });
  session.update({ value: '甲', selection: caret(1) });
  assert.equal(session.endComposition(), false);
  assert.equal(session.canUndo, false);
  session.update({ value: '甲乙', selection: caret(2) });
  session.travel(false);
  session.update({ value: '丙', selection: caret(1) });
  assert.equal(session.canRedo, false);
});

test('resources accept relative note targets and reject browser or disk destinations', () => {
  for (const invalid of [
    '',
    '/private/x.png',
    'C:/tmp/test.png',
    '\\\\server\\a',
    'FILE:///x',
    'https://example.invalid/a',
    'data:image/png,abc',
    '//example.invalid/image',
    '%2fetc/a',
    '%5C%5Cshare/x',
    '%252froot/path',
    'blob:random',
    'javascript:alert(1)',
    'java%0ascript:1',
    ' %2Fnotlocal',
    '\x00',
    'bad%path',
  ])
    assert.equal(localTarget(invalid), null, invalid);
  assert.equal(localTarget('../海湾/颜色%20记录.md#灯塔'), '../海湾/颜色 记录.md#灯塔');
  const path = '../attachments/雾 (2)#%.png';
  assert.equal(localTarget(imageDestination(path)!), path);
  assert.equal(imageDestination('/outside.png'), null);
  assert.equal(imageDestination('https://example.invalid/image'), null);
});

test('async paste follows the original range and refuses overlapping replacement', () => {
  const start = { value: '甲乙丙丁', selection: { anchor: 3, head: 1 } };
  assert.deepEqual(pasteRange(start, '云甲乙丙丁'), { anchor: 4, head: 2 });
  assert.deepEqual(pasteRange(start, '甲乙丙丁云'), start.selection);
  assert.equal(pasteRange(start, '甲晴天丁'), null);
  assert.deepEqual(pasteRange({ ...start, selection: caret(2) }, '甲乙插入丙丁'), caret(2));
});
