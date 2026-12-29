import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sample from '../apps/desktop/tests/native-journey/fixture.json' with { type: 'json' };
import { mode, validate, verifyDisk } from './native-journey.mjs';

const write = {
  phase: 'write',
  passed: [
    'home',
    'search',
    'rich',
    'source',
    'split',
    'tabs',
    'project',
    'guard',
    'plan',
    'retain',
  ],
  timing: 'layout',
  visibility: 'hidden',
  times: Array(100).fill(9),
};
const restart = {
  phase: 'restart',
  passed: ['conversation', 'markdown', 'schedule', 'recover'],
  timing: 'layout',
  visibility: 'hidden',
  times: [],
};

test('no vault paths, browser profiles or local foreground mode', () => {
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  assert.equal(mode([], {}), false);
  assert.equal(mode(['--frames'], hosted), true);
  for (const env of [
    {},
    { ...hosted, GITHUB_ACTIONS: 'false' },
    { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' },
  ]) {
    assert.throws(() => mode(['--frames'], env), /hosted/);
  }
  for (const args of [['outside'], ['--profile', 'other'], ['--frames', 'extra']]) {
    assert.throws(() => mode(args, hosted), /Usage/);
  }
});

test('the two processes must complete the right steps and destroy their windows', () => {
  validate(write, 'write', false, '2');
  validate(restart, 'restart', false, '1');
  assert.throws(() => validate(write, 'restart', false, '1'));
  assert.throws(() => validate(write, 'write', false, '1'));
  assert.throws(() => validate(restart, 'restart', false, '0'));
  assert.throws(() =>
    validate({ ...write, passed: write.passed.with(-1, 'guard') }, 'write', false, '2'),
  );
  assert.throws(() =>
    validate({ ...restart, passed: restart.passed.slice(0, -1) }, 'restart', false, '1'),
  );
});

test('P95 is diagnostic and needs 100 valid samples in the requested mode', () => {
  const report = {
    ...write,
    timing: 'frame',
    visibility: 'visible',
    times: Array(100).fill(8).fill(120, 0, 6),
  };
  assert.equal(validate(report, 'write', true, '2'), 120);
  assert.equal(validate({ ...report, times: report.times.with(0, 8) }, 'write', true, '2'), 8);
  assert.throws(() => validate(write, 'write', true, '2'));
  assert.throws(() => validate({ ...report, visibility: 'hidden' }, 'write', true, '2'));
  for (const times of [
    report.times.slice(1),
    report.times.with(0, null),
    report.times.with(1, -1),
    report.times.with(2, Infinity),
    Array(100).fill(0),
  ]) {
    assert.throws(() => validate({ ...report, times }, 'write', true, '2'));
  }
});

test('closing keeps the other edit off disk until explicit recovery', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'journey-files-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const vault = join(home, sample.vault);
  mkdirSync(vault);
  const first = join(vault, sample.first);
  const second = join(vault, sample.second);
  writeFileSync(first, sample.morning + sample.rich + '**' + sample.source + '**\n');
  writeFileSync(second, sample.evening + '\n');
  verifyDisk(home, 'write');
  assert.throws(() => verifyDisk(home, 'restart'));
  writeFileSync(second, sample.evening + sample.draft + '\n');
  verifyDisk(home, 'restart');
  assert.throws(() => verifyDisk(home, 'write'));
  writeFileSync(first, sample.morning + sample.rich + sample.source + '\n');
  assert.throws(() => verifyDisk(home, 'restart'));
});
