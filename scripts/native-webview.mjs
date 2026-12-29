import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { arch, platform, release, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import sample from '../apps/desktop/tests/native-webview/fixture.json' with { type: 'json' };
import { waitForExit } from './editor-webview.mjs';

const root = resolve(import.meta.dirname, '..');
const desktop = join(root, 'apps/desktop');
const app = createRequire(join(desktop, 'package.json'));
const page = join(desktop, 'tests/native-webview');
const target = resolve(root, process.env.CARGO_TARGET_DIR ?? 'target');
const ext = platform() === 'win32' ? '.exe' : '';
const common = ['startup', 'assistant', 'read'];

export function validate(report, phase, previous) {
  assert.equal(report.phase, phase, 'Wrong WebView phase');
  assert.equal(
    report.error,
    null,
    'IPC failure after [' + report.passed + ']: ' + JSON.stringify(report.error),
  );
  const edits = phase === 'write' ? ['binary', 'save', 'recovery', 'preflight', 'selection'] : [];
  assert.deepEqual(report.passed, [...common, ...edits, 'persistence'], 'Incomplete WebView run');
  for (const key of ['first', 'second', 'note', 'other', 'blocked', 'completed']) {
    assert.match(report.state[key], /^[a-f0-9]{32}$/, 'Missing ID: ' + key);
  }
  assert.match(report.state.version, /^[a-f0-9]{64}$/);
  assert.match(report.state.attachment, /^\.\.\/attachments\/[a-f0-9]{32}\.gif$/);
  if (phase === 'restart') assert.deepEqual(report.state, previous, 'State changed across restart');
  return report.state;
}

function inventory(directory, expected) {
  const entries = readdirSync(directory, { withFileTypes: true });
  const names = entries.map((entry) => {
    assert.ok(entry.isFile() || entry.isDirectory(), 'Unexpected link in fixture');
    return entry.name + (entry.isDirectory() ? '/' : '');
  });
  assert.deepEqual(names.sort(), expected.sort(), 'Unexpected vault contents');
}

// Read the physical files only after the process owning the vault has exited.
// The browser's reported attachment is never used as a filesystem path.
export function verifyDisk(home, state) {
  const first = join(home, sample.first);
  const second = join(home, sample.second);
  const images = join(first, 'attachments');
  inventory(first, [sample.directory + '/', 'attachments/']);
  inventory(second, [sample.directory + '/']);
  inventory(join(first, sample.directory), [sample.file, sample.image]);
  inventory(join(second, sample.directory), [sample.file]);
  const files = readdirSync(images, { withFileTypes: true });
  assert.equal(files.length, 1, 'Expected one new image');
  assert.ok(files[0].isFile(), 'Expected a regular attachment');
  const file = files[0].name;
  assert.match(file, /^[a-f0-9]{32}\.gif$/);
  const attachment = '../attachments/' + file;
  assert.equal(attachment, state.attachment);
  const bytes = Buffer.from(sample.bytes);
  assert.deepEqual(readFileSync(join(images, file)), bytes, 'Pasted bytes changed');
  assert.deepEqual(
    readFileSync(join(first, sample.directory, sample.image)),
    bytes,
    'Source image changed',
  );
  const text = sample.before + sample.edit + '\n![叶片](' + attachment + ')\n' + sample.addition;
  assert.deepEqual(
    readFileSync(join(first, sample.directory, sample.file)),
    Buffer.from(text),
    'Selected Markdown changed',
  );
  assert.deepEqual(
    readFileSync(join(second, sample.directory, sample.file)),
    Buffer.from(sample.other),
    'Unselected Markdown changed',
  );
}

function environment(home, phase) {
  // Do not inherit provider configuration, proxies or WebView2 overrides.
  const { PATH, SystemRoot, WINDIR } = process.env;
  return {
    PATH,
    SystemRoot,
    WINDIR,
    TEMP: dirname(home),
    TMP: dirname(home),
    TMPDIR: dirname(home),
    HOME: home,
    CFFIXED_USER_HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: home,
    APPDATA: home,
    WEBVIEW2_USER_DATA_FOLDER: join(home, 'browser-' + phase),
  };
}

function checkRelease() {
  const dist = join(desktop, 'dist');
  const assets = readdirSync(dist, { recursive: true }).filter((name) => /\.(html|js)$/.test(name));
  assert.ok(
    assets.includes('index.html') && assets.some((name) => name.endsWith('.js')),
    'Missing production assets',
  );
  const release = join(target, 'release', 'lifedesk' + ext);
  for (const path of [release, ...assets.map((asset) => join(dist, asset))]) {
    const bytes = readFileSync(path);
    for (const marker of [
      'app.lifedesk.native-test',
      'native:pending',
      'native:complete',
      'Native IPC regression',
    ]) {
      assert.ok(!bytes.includes(marker), 'IPC test found in production: ' + marker);
    }
  }
  console.log('PASS production client and web assets exclude native IPC test markers');
}

async function run() {
  if (process.argv.length === 3 && process.argv[2] === '--check-release') return checkRelease();
  if (process.argv.length !== 2)
    throw new Error('Usage: node scripts/native-webview.mjs [--check-release]');
  if (!['darwin', 'win32'].includes(platform())) throw new Error('Expected macOS or Windows');
  const binary = join(target, 'debug/examples', 'native_webview' + ext);
  const options = { cwd: root, stdio: 'inherit' };
  execFileSync(
    process.execPath,
    [app.resolve('typescript/bin/tsc'), '--noEmit', '-p', page],
    options,
  );
  // Cargo reuses the example built by cargo test --workspace and checks freshness locally.
  execFileSync(
    'cargo',
    ['build', '--workspace', '--example', 'native_webview', '--locked', '--offline'],
    options,
  );
  const home = realpathSync.native(mkdtempSync(join(tmpdir(), 'lifedesk-native-')));
  try {
    const { build } = app('vite');
    await build({
      root: page,
      configFile: false,
      envDir: false,
      logLevel: 'warn',
      publicDir: false,
      build: {
        target: ['safari15', 'chrome105'],
        outDir: join(home, 'page'),
        emptyOutDir: false,
        rolldownOptions: { output: { entryFileNames: 'native.js' } },
      },
    });
    console.log(platform() === 'darwin' ? 'WKWebView' : 'WebView2', platform(), release(), arch());
    let state;
    for (const phase of ['write', 'restart']) {
      const child = spawn(binary, [phase], {
        cwd: home,
        windowsHide: true,
        stdio: 'inherit',
        env: environment(home, phase),
      });
      await waitForExit(child, process, 90_000);
      const report = JSON.parse(readFileSync(join(home, phase + '.json'), 'utf8'));
      state = validate(report, phase, state);
      verifyDisk(home, state);
      console.log('PASS', phase, ...report.passed, 'disk');
    }
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

if (import.meta.main) await run();
