import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { validate, waitForExit } from './editor-webview.mjs';

function report() {
  return {
    complete: 'true',
    results: Array.from({ length: 16 }, (_, i) => 'PASS scenario ' + i).join('\n'),
    visibility: 'visible',
    timing: 'frame',
    times: Array(100).fill(50),
  };
}

test('only a complete, successful suite with 100 valid samples can pass', () => {
  const valid = report();
  for (const change of [
    { complete: 'false' },
    { results: valid.results + '\nFAIL script error' },
    { results: valid.results.replace('PASS scenario 15', 'PASS scenario 14') },
    { results: valid.results.split('\n').slice(1).join('\n') },
    { times: valid.times.slice(1) },
    { times: valid.times.with(0, null) },
    { times: valid.times.with(0, -1) },
  ]) {
    assert.throws(() => validate({ ...valid, ...change }, true));
  }
});

test('layout is diagnostic only and cannot stand in for a visible frame', () => {
  const hidden = { ...report(), visibility: 'hidden', times: Array(100).fill(1000) };
  assert.throws(() => validate(hidden, true), /unavailable/);
  const layout = { ...hidden, timing: 'layout' };
  assert.throws(() => validate(layout, true), /measurement type/);
  validate(layout, false);
});

test('nearest-rank P95 permits exactly 50 ms and fails on the sixth slower edit', () => {
  const result = report();
  result.times.fill(100, 0, 5);
  validate(result, true);
  result.times[5] = 50.1;
  assert.throws(() => validate(result, true), /exceeds 50 ms/);
});

test('timeout, interruption, and native failure all reject, then the next run can finish', async () => {
  const parent = new EventEmitter();
  for (const reason of ['timed out', 'SIGINT', 'SIGTERM']) {
    const child = new EventEmitter();
    child.kill = (signal) => {
      assert.equal(signal, 'SIGKILL');
      child.emit('close', 0);
    };
    const done = waitForExit(child, parent, 10);
    if (reason !== 'timed out') parent.emit(reason, reason);
    await assert.rejects(done, new RegExp(reason));
    assert.deepEqual(parent.eventNames(), []);
  }
  const failed = new EventEmitter();
  const error = waitForExit(failed, parent);
  failed.emit('close', 1);
  await assert.rejects(error, /exited/);
  const fresh = new EventEmitter();
  const done = waitForExit(fresh, parent);
  fresh.emit('close', 0);
  await done;
  assert.deepEqual(parent.eventNames(), []);
});
