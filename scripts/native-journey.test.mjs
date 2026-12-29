import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sample from '../apps/desktop/tests/native-journey/fixture.json' with { type: 'json' };
import {
  mode,
  validate,
  verifyChatFiles,
  verifyDisk,
  verifyLedger,
  verifySchedule,
} from './native-journey.mjs';

const write = {
  phase: 'write',
  passed: [
    'home',
    'chat-return',
    'search',
    'rich',
    'source',
    'split',
    'tabs',
    'project',
    'guard',
    'plan',
    'calendar-guard',
    'calendar',
    'note-return',
    'retain',
  ],
  timing: 'layout',
  visibility: 'hidden',
  times: Array(100).fill(9),
};
const restart = {
  phase: 'restart',
  passed: ['conversation', 'markdown', 'schedule', 'calendar-restart', 'recover'],
  timing: 'layout',
  visibility: 'hidden',
  times: [],
};

test('no vault paths, browser profiles or local foreground mode', () => {
  const hosted = { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' };
  assert.equal(mode([], {}), false);
  assert.equal(mode(['--chat'], {}), false);
  assert.equal(mode(['--frames'], hosted), true);
  for (const env of [
    {},
    { ...hosted, GITHUB_ACTIONS: 'false' },
    { ...hosted, RUNNER_ENVIRONMENT: 'self-hosted' },
  ]) {
    assert.throws(() => mode(['--frames'], env), /hosted/);
  }
  for (const args of [
    ['outside'],
    ['--profile', 'other'],
    ['--frames', 'extra'],
    ['--chat', '--frames'],
    ['--chat', 'outside'],
  ]) {
    assert.throws(() => mode(args, hosted), /Usage/);
  }
});

test('the first search must complete after confirmation, with no speed threshold', () => {
  const report = {
    ...restart,
    phase: 'commit',
    passed: ['pending', 'inspect', 'selected', 'indexed'],
    searchMs: 18_000,
  };
  validate(report, 'commit', false, '1');
  for (const searchMs of [undefined, -1, Infinity])
    assert.throws(() => validate({ ...report, searchMs }, 'commit', false, '1'));
  assert.throws(() =>
    validate({ ...report, passed: report.passed.slice(0, -1) }, 'commit', false, '1'),
  );
});

test('chat and deferred review cannot change either note, even by one byte', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'journey-chat-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, sample.vault);
  mkdirSync(dir);
  const first = join(dir, sample.first);
  const second = join(dir, sample.second);
  const addition = '\n' + sample.turns[0].input + '\n';
  writeFileSync(first, sample.morning + '\n');
  writeFileSync(second, sample.evening + '\n');
  verifyChatFiles(home, 'chat');
  verifyChatFiles(home, 'review');
  assert.throws(() => verifyChatFiles(home, 'commit'));
  writeFileSync(first, sample.morning + '\n' + addition);
  verifyChatFiles(home, 'commit');
  verifyChatFiles(home, 'resume');
  for (const phase of ['chat', 'review']) assert.throws(() => verifyChatFiles(home, phase));
  writeFileSync(second, sample.evening + '\r\n');
  assert.throws(() => verifyChatFiles(home, 'resume'), /Unselected/);
  writeFileSync(second, sample.evening + '\n');
  writeFileSync(first, sample.morning + '\n' + addition + addition);
  assert.throws(() => verifyChatFiles(home, 'resume'));
});

test('a single completed receipt must belong to the chosen conclusion and file', () => {
  const conclusions = sample.turns.map(({ input }, i) => ({
    id: String(i),
    version: 'v',
    text: input,
    kind: 'fact',
    targets: [{ path: i ? sample.second : sample.first, noteId: 'n' + i }],
  }));
  const entry = { id: 'e', sourceVersion: 's', owners: [{ itemId: '0', version: 'v' }] };
  const memory = {
    conversationId: 'c',
    items: conclusions,
    attempts: [{ operationId: 'op', entries: [entry] }],
  };
  const ledger = {
    memories: [memory],
    batches: [{ id: 'b', operation_id: 'op', status: 'completed' }],
    items: [{ id: 'e', path: sample.first, noteId: 'n0', status: 'completed' }],
    applied: [{ batch_id: 'b', note_id: 'n0', source_version: 's' }],
  };
  const check = (overrides) => verifyLedger('resume', { ...ledger, ...overrides }, 'c');
  check({});
  assert.throws(() => verifyLedger('review', ledger, 'c'));
  assert.throws(() => check({ memories: [{ ...memory, items: conclusions.slice(0, 1) }] }));
  assert.throws(() => check({ batches: [...ledger.batches, ...ledger.batches] }));
  assert.throws(() => check({ items: [{ ...ledger.items[0], path: sample.second }] }));
  assert.throws(() => check({ applied: [] }));
  entry.owners[0].itemId = '1';
  assert.throws(() => check({}));
});

test('the two processes must complete the right steps and destroy their windows', () => {
  validate(write, 'write', false, '3');
  validate(restart, 'restart', false, '1');
  assert.throws(() => validate(write, 'restart', false, '1'));
  assert.throws(() => validate(write, 'write', false, '1'));
  assert.throws(() => validate(write, 'write', false, '2'));
  assert.throws(() => validate(restart, 'restart', false, '0'));
  assert.throws(() =>
    validate({ ...write, passed: write.passed.with(-1, 'guard') }, 'write', false, '3'),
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
  assert.equal(validate(report, 'write', true, '3'), 120);
  assert.equal(validate({ ...report, times: report.times.with(0, 8) }, 'write', true, '3'), 8);
  assert.throws(() => validate(write, 'write', true, '3'));
  assert.throws(() => validate({ ...report, visibility: 'hidden' }, 'write', true, '3'));
  for (const times of [
    report.times.slice(1),
    report.times.with(0, null),
    report.times.with(1, -1),
    report.times.with(2, Infinity),
    Array(100).fill(0),
  ]) {
    assert.throws(() => validate({ ...report, times }, 'write', true, '3'));
  }
});

test('the selected day, retained event and unrelated project plan must survive', () => {
  const date = '2026-12-28';
  const projects = [{ id: 'a', title: sample.project }];
  const completedAt = '2026-12-29T00:00:00.000Z';
  const plan = { title: sample.plan, projectId: 'a', date: '', completedAt };
  const event = { title: sample.revised, projectId: null, date, completedAt };
  const check = (...plans) => verifySchedule({ projects, plans }, date);
  check(event, plan);
  assert.throws(() => check(plan, { ...event, date: '2026-12-29' }));
  assert.throws(() => check(plan, { ...event, title: sample.event }));
  assert.throws(() => check(plan, { ...event, completedAt: null }));
  assert.throws(() => check(plan, event, { ...event, title: sample.otherEvent }));
  assert.throws(() => check({ ...plan, completedAt: null }, event));
  assert.throws(() => check({ ...plan, date }, event));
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
