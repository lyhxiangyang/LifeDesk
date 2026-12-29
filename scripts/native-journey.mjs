import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sample from '../apps/desktop/tests/native-journey/fixture.json' with { type: 'json' };
import { waitForExit } from './editor-webview.mjs';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'apps/desktop');
const app = createRequire(join(desktop, 'package.json'));
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
const ext = platform() === 'win32' ? '.exe' : '';
const steps = {
  write: [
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
  restart: ['conversation', 'markdown', 'schedule', 'calendar-restart', 'recover'],
  chat: ['answer1', 'thread-return', 'answer2'],
  review: ['history', 'inspect', 'defer'],
  commit: ['pending', 'inspect', 'selected', 'indexed'],
  resume: ['pending', 'inspect', 'readback'],
};

export function mode(args, env) {
  if (!args.length || (args.length === 1 && args[0] === '--chat')) return false;
  if (args.length !== 1 || args[0] !== '--frames')
    throw new Error('Usage: node scripts/native-journey.mjs [--frames | --chat | --check-release]');
  if (env.GITHUB_ACTIONS !== 'true' || env.RUNNER_ENVIRONMENT !== 'github-hosted') {
    throw new Error('Visible frames require a GitHub-hosted runner');
  }
  return true;
}

export function validate(report, phase, frames, requests) {
  assert.equal(report.phase, phase);
  const write = phase === 'write';
  assert.equal(
    requests,
    write ? '3' : '1',
    'Expected native close requests and window destruction',
  );
  assert.ok(Object.hasOwn(steps, phase));
  assert.deepEqual(report.passed, steps[phase]);
  assert.equal(report.timing, frames ? 'frame' : 'layout');
  if (frames) assert.equal(report.visibility, 'visible');
  if (phase === 'commit') {
    assert.ok(Number.isFinite(report.searchMs) && report.searchMs >= 0, 'Invalid search time');
  }
  const times = report.times;
  assert.ok(
    Array.isArray(times) &&
      times.length === (write ? 100 : 0) &&
      times.every((ms) => Number.isFinite(ms) && ms >= 0),
    'Invalid tab timings',
  );
  if (write) {
    const p95 = [...times].sort((a, b) => a - b)[94];
    if (frames) assert.ok(p95 > 0, 'Invalid frame measurement');
    return p95;
  }
}

export function verifyDisk(home, phase) {
  const read = (file) => readFileSync(join(home, sample.vault, file), 'utf8');
  assert.equal(
    read(sample.first),
    sample.morning + sample.rich + '**' + sample.source + '**\n',
    'Expected both editor changes on disk',
  );
  assert.equal(
    read(sample.second),
    sample.evening + (phase === 'restart' ? sample.draft : '') + '\n',
    'Only explicit recovery may publish the second edit',
  );
}

// Inspect only the closed process's isolated files. No path is taken from the page.
export function verifyChatFiles(home, phase) {
  const written = phase === 'commit' || phase === 'resume';
  const dir = join(home, sample.vault);
  const { first, second, morning, evening, turns } = sample;
  assert.deepEqual(readdirSync(dir).sort(), [first, second].sort());
  assert.deepEqual(
    readFileSync(join(dir, first)),
    Buffer.from(morning + (written ? '\n\n' + turns[0].input : '') + '\n'),
    'Expected one addition only after confirmation',
  );
  assert.deepEqual(
    readFileSync(join(dir, second)),
    Buffer.from(evening + '\n'),
    'Unselected bytes changed',
  );
}

export function verifyLedger(phase, { memories, batches, items, applied }, conversationId) {
  const count = Number(phase === 'commit' || phase === 'resume');
  assert.equal(batches.length, count);
  assert.equal(items.length, count);
  assert.equal(applied.length, count);
  assert.equal(memories.length, Number(phase !== 'chat'));
  if (phase === 'chat') return;
  const [memory] = memories;
  assert.equal(memory.conversationId, conversationId);
  assert.equal(memory.items.length, 2);
  assert.equal(memory.attempts.length, count);
  const [selected] = sample.turns.map((turn, i) => {
    const item = memory.items.find((it) => it.text === turn.input);
    assert.ok(item, 'Missing conclusion');
    assert.equal(item.kind, 'fact');
    assert.deepEqual(
      item.targets.map((t) => t.path),
      [i ? sample.second : sample.first],
    );
    return item;
  });
  if (!count) return;
  const [attempt] = memory.attempts;
  assert.equal(attempt.entries.length, 1);
  const [entry] = attempt.entries;
  assert.deepEqual(entry.owners, [{ itemId: selected.id, version: selected.version }]);
  assert.equal(batches[0].operation_id, attempt.operationId);
  assert.equal(batches[0].status, 'completed');
  assert.equal(items[0].status, 'completed');
  assert.equal(items[0].path, sample.first);
  assert.equal(items[0].id, entry.id);
  assert.equal(items[0].noteId, selected.targets[0].noteId);
  assert.equal(applied[0].batch_id, batches[0].id);
  assert.equal(applied[0].note_id, items[0].noteId);
  assert.equal(applied[0].source_version, entry.sourceVersion);
}

function readState(home, inspect) {
  const { DatabaseSync } = app('node:sqlite');
  const db = new DatabaseSync(join(home, 'library/state.sqlite3'), { readOnly: true });
  try {
    return inspect(db);
  } finally {
    db.close();
  }
}

export function verifySchedule({ projects, plans }, day) {
  assert.match(day, /^\d{4}-\d{2}-\d{2}$/);
  assert.deepEqual(
    projects.map((p) => p.title),
    [sample.project],
  );
  assert.equal(plans.length, 2, 'Expected one project plan and one retained event');
  const plan = plans.find((p) => p.title === sample.plan);
  const event = plans.find((p) => p.title === sample.revised);
  assert.ok(
    plan?.completedAt && plan.projectId === projects[0].id && plan.date === '',
    'Project plan changed',
  );
  assert.ok(event?.completedAt && event.projectId === null, 'Missing completed standalone event');
  assert.equal(event.date, day, 'Event saved on the wrong day');
}

function verifyCalendar(home, report, previous) {
  return readState(home, (db) => {
    const row = db
      .prepare('SELECT value FROM local_state WHERE area=? AND key=?')
      .get('schedule', 'agenda');
    assert.ok(row, 'Missing schedule in local storage');
    const data = JSON.parse(row.value);
    verifySchedule(data, report.eventDay);
    if (report.phase === 'restart')
      assert.deepEqual(data, previous, 'Restart changed the schedule');
    return data;
  });
}

function verifyChat(home, phase, previous) {
  verifyChatFiles(home, phase);
  return readState(home, (db) => {
    const entries = (area) =>
      db
        .prepare('SELECT value FROM local_state WHERE area=?')
        .all(area)
        .map((row) => JSON.parse(row.value));
    const conversations = entries('conversations');
    assert.equal(conversations.length, 1);
    const [thread] = conversations;
    assert.deepEqual(
      thread.turns.map((t) => ({ input: t.question.text, answer: t.answer.text })),
      sample.turns,
    );
    for (const [i, t] of thread.turns.entries()) {
      assert.equal(t.state, 'complete');
      assert.ok(
        t.used.some((n) => n.path === (i ? sample.second : sample.first)),
        'Missing retrieved note',
      );
    }
    assert.equal(db.prepare('SELECT count(*) AS total FROM drafts').get().total, 0);
    const ledger = {
      memories: entries('memories'),
      batches: db.prepare('SELECT id, status, operation_id FROM batches').all(),
      items: db
        .prepare('SELECT result FROM items')
        .all()
        .map((row) => JSON.parse(row.result)),
      applied: db.prepare('SELECT * FROM applied').all(),
    };
    verifyLedger(phase, ledger, thread.scope.conversationId);
    if (phase === 'resume') assert.deepEqual(ledger, previous, 'Restart changed the write ledger');
    return ledger;
  });
}

function environment(home, phase, frames) {
  const { PATH, WINDIR, SystemRoot } = process.env;
  return {
    PATH,
    WINDIR,
    SystemRoot,
    TEMP: dirname(home),
    TMP: dirname(home),
    TMPDIR: dirname(home),
    HOME: home,
    CFFIXED_USER_HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    WEBVIEW2_USER_DATA_FOLDER: join(home, 'browser-' + phase),
    ...(frames ? { GITHUB_ACTIONS: 'true', RUNNER_ENVIRONMENT: 'github-hosted' } : {}),
  };
}

function checkRelease() {
  const dist = join(desktop, 'dist');
  const assets = readdirSync(dist, { recursive: true }).filter((name) =>
    /\.(html|js|css)$/.test(name),
  );
  assert.ok(assets.includes('index.html') && assets.some((name) => name.endsWith('.js')));
  const release = join(target, 'release', 'lifedesk' + ext);
  for (const path of [release, ...assets.map((asset) => join(dist, asset))]) {
    const bytes = readFileSync(path);
    for (const marker of [
      'app.lifedesk.journey-test',
      'journey:report',
      'journey:recorded',
      'journey-chat.invalid',
      sample.turns[0].input,
      sample.draft,
      sample.revised,
    ]) {
      assert.ok(!bytes.includes(marker), 'Journey fixture found in production: ' + marker);
    }
  }
  console.log('PASS production client and web assets exclude journey test markers');
}

async function run(args) {
  if (args.length === 1 && args[0] === '--check-release') return checkRelease();
  const frames = mode(args, process.env);
  const chat = args[0] === '--chat';
  if (!['darwin', 'win32'].includes(platform())) throw new Error('Expected macOS or Windows');
  const executable = join(target, 'debug/examples/native_journey' + ext);
  const options = { cwd: root, stdio: 'inherit' };
  execFileSync(
    'cargo',
    ['build', '--workspace', '--example', 'native_journey', '--locked', '--offline'],
    options,
  );
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'lifedesk-journey-')));
  try {
    // Compile the DOM driver separately. No test import enters the application build.
    execFileSync(
      process.execPath,
      [
        app.resolve('typescript/bin/tsc'),
        '-p',
        join(desktop, 'tests/native-journey'),
        '--noEmit',
        'false',
        '--outDir',
        home,
      ],
      options,
    );
    // Match the working directory of the desktop package's Vite build, including chunk hashes.
    process.chdir(desktop);
    await app('vite').build({
      root: desktop,
      configFile: join(desktop, 'vite.config.ts'),
      envDir: false,
      logLevel: 'warn',
      build: { outDir: join(home, 'page'), emptyOutDir: false },
    });
    console.log(
      platform() === 'darwin' ? 'WKWebView' : 'WebView2',
      platform(),
      release(),
      arch(),
      frames ? 'visible' : 'hidden',
    );
    const phases = chat ? ['chat', 'review', 'commit', 'resume'] : ['write', 'restart'];
    let ledger;
    for (const phase of phases) {
      const child = spawn(executable, [phase, ...(frames ? ['--frames'] : [])], {
        cwd: home,
        env: environment(home, phase, frames),
        windowsHide: !frames,
        stdio: 'inherit',
      });
      await waitForExit(child, process, 120_000);
      const report = JSON.parse(readFileSync(join(home, phase + '.json'), 'utf8'));
      const requests = readFileSync(join(home, phase + '.closed'), 'utf8');
      const p95 = validate(report, phase, frames, requests);
      if (chat) ledger = verifyChat(home, phase, ledger);
      else {
        verifyDisk(home, phase);
        ledger = verifyCalendar(home, report, ledger);
      }
      console.log('PASS', phase, ...report.passed, 'closed', 'disk');
      if (phase === 'commit')
        console.log('Confirmation to visible search hit', report.searchMs.toFixed(2), 'ms');
      if (p95 !== undefined)
        console.log(
          '100 tab switches to',
          report.timing,
          'P95',
          p95.toFixed(2),
          'ms',
          JSON.stringify(report.times.map((ms) => Number(ms.toFixed(3)))),
        );
    }
  } finally {
    rmSync(home, { force: true, recursive: true, maxRetries: 10, retryDelay: 150 });
  }
}

if (import.meta.main) await run(process.argv.slice(2));
