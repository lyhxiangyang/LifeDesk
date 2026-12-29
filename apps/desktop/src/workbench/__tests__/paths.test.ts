import { expect, test } from 'vitest';
import { createPath, directoryTree, parentOf, titleOf } from '../paths';
import { snapshot } from './fixtures';

test('builds empty and implicit parent folders, preserving counts and identity across a filter', () => {
  const info = snapshot().info;
  const catalog = {
    directories: ['想法/新目录', '归档'],
    skipped: [],
    notes: [info, { ...info, id: 'other', path: '归档/记录.md' }],
  };
  const all = directoryTree(catalog, '');
  expect(all.count).toBe(2);
  expect(all.folders.get('想法')?.folders.get('新目录')?.count).toBe(0);
  const match = directoryTree(catalog, ' 想法/记录.MD ');
  expect(match.count).toBe(1);
  expect(match.folders.get('想法')?.notes).toEqual([info]);
  expect(match.folders.has('归档')).toBe(false);
});

test('targets precisely the chosen parent and adds a single Markdown extension', () => {
  expect(createPath('项目/记录', '今天', false)).toBe('项目/记录/今天.md');
  expect(createPath('', '想法.MD', false)).toBe('想法.MD');
  expect(createPath('项目', '每周回顾', true)).toBe('项目/每周回顾');
  expect(titleOf('项目/回顾.v2.md')).toBe('回顾.v2');
  expect(parentOf('记录.md')).toBe('');
});
test.each(['', '   ', '.', '..', '../越界', 'a/b', 'a\\b', 'C:', 'NUL.md', 'COM1', '文档.', '.md'])(
  'rejects invalid leaf %s',
  (leaf) => {
    expect(createPath('项目', leaf, false)).toBeNull();
  },
);
