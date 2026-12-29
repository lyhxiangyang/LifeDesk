import { expect, it } from 'vitest';
import { answerParts, excerpt, sectionOf, sourceGroups } from './sourceData';
import type { Source } from './types';

const source: Source = {
  vaultId: 'garden',
  docId: 'mint',
  path: '香草/薄荷.md',
  revision: 'one',
  start: 0,
  end: 6,
  section: '薄荷',
};

it('groups only identical vault/document pairs without renumbering or losing repeated sections', () => {
  const used = [
    source,
    { ...source, vaultId: 'other' },
    { ...source, docId: 'different' },
    { ...source, start: 7, end: 13 },
  ];
  const local = [{ ...source, docId: 'not-sent' }];
  const groups = sourceGroups({ used, local });
  expect(groups.map((g) => g.fragments.map((f) => f.number))).toEqual([[1, 4], [2], [3], [null]]);
  expect(groups[0].fragments[1].source).toEqual(used[3]);
  expect(sectionOf(source)).toBe('');
  expect(sectionOf({ ...source, section: '  薄荷  ' })).toBe('');
  expect(sectionOf({ ...source, section: '修剪' })).toBe('修剪');
  expect(
    answerParts('甲[4]乙【3】[2]？[5][0][999]', used).filter((p) => typeof p !== 'string'),
  ).toEqual([
    { source: used[3], number: 4 },
    { source: used[2], number: 3 },
    { source: used[1], number: 2 },
  ]);
  expect(
    answerParts('[1，2][3-4][1-9999999]', used).flatMap((p) =>
      typeof p === 'string' ? [] : [p.number],
    ),
  ).toEqual([1, 2, 3, 4]);
});

it('decodes only a full UTF-8 range on the matching saved revision', () => {
  const snapshot = {
    info: {
      vaultId: source.vaultId,
      id: source.docId,
      version: 'one',
      path: source.path,
      readOnly: false,
    },
    content: '薄荷\r\n🌿叶片\n浇水',
  };
  const second = { ...source, start: 8, end: 18 };
  expect(excerpt(snapshot, second)).toEqual({ text: '🌿叶片', line: 2 });
  for (const change of [
    { revision: 'two' },
    { vaultId: 'other' },
    { docId: 'other' },
    { start: 10 },
    { start: -1 },
    { end: 17 },
    { end: 8 },
    { end: 400 },
    { end: 8.5 },
  ])
    expect(excerpt(snapshot, { ...second, ...change })).toBeNull();
});
