import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import sample from '../apps/desktop/tests/native-webview/fixture.json' with { type: 'json' };
import { validate, verifyDisk } from './native-webview.mjs';

const file = 'a'.repeat(32) + '.gif';
const state = {
  first: '1'.repeat(32),
  second: '2'.repeat(32),
  note: '3'.repeat(32),
  other: '4'.repeat(32),
  blocked: '5'.repeat(32),
  completed: '6'.repeat(32),
  version: '7'.repeat(64),
  attachment: '../attachments/' + file,
};
const write = {
  phase: 'write',
  error: null,
  state,
  passed: [
    'startup',
    'assistant',
    'read',
    'binary',
    'save',
    'recovery',
    'preflight',
    'selection',
    'persistence',
  ],
};
const restart = {
  phase: 'restart',
  error: null,
  state,
  passed: ['startup', 'assistant', 'read', 'persistence'],
};

test('the runner refuses path arguments before building or launching', () => {
  const result = spawnSync(
    process.execPath,
    [join(import.meta.dirname, 'native-webview.mjs'), '--root', 'outside'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Usage:/);
});

test('a report must be complete, successful and for the expected process', () => {
  const previous = validate(write, 'write');
  validate(restart, 'restart', previous);
  for (const change of [
    { phase: 'restart' },
    { error: 'cancelled' },
    { passed: write.passed.slice(1) },
    { passed: write.passed.with(1, 'startup') },
    { state: { ...state, completed: '' } },
    { state: { ...state, attachment: '../outside.gif' } },
  ]) {
    assert.throws(() => validate({ ...write, ...change }, 'write'));
  }
  for (const key of Object.keys(state)) {
    const value =
      key === 'attachment'
        ? '../attachments/' + 'b'.repeat(32) + '.gif'
        : 'f'.repeat(state[key].length);
    assert.throws(
      () => validate({ ...restart, state: { ...state, [key]: value } }, 'restart', previous),
      /State changed/,
    );
  }
});

test('independent disk check catches partial saves, extra writes and image corruption', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'lifedesk-verifier-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const first = join(home, sample.first, sample.directory);
  const second = join(home, sample.second, sample.directory);
  const images = join(home, sample.first, 'attachments');
  for (const dir of [first, second, images]) mkdirSync(dir, { recursive: true });
  const expected =
    sample.before + sample.edit + '\n![叶片](' + state.attachment + ')\n' + sample.addition;
  const files = [
    [join(first, sample.file), expected],
    [join(second, sample.file), sample.other],
    [join(first, sample.image), Buffer.from(sample.bytes)],
    [join(images, file), Buffer.from(sample.bytes)],
  ];
  for (const [path, bytes] of files) writeFileSync(path, bytes);
  verifyDisk(home, state);
  for (const [path, bytes] of files) {
    writeFileSync(path, bytes.slice(1));
    assert.throws(() => verifyDisk(home, state));
    writeFileSync(path, bytes);
  }
  assert.throws(() => verifyDisk(home, { ...state, attachment: '../outside.gif' }));
  writeFileSync(join(second, 'extra.md'), sample.draft);
  assert.throws(() => verifyDisk(home, state), /Unexpected vault/);
});
