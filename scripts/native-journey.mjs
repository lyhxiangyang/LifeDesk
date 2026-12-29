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

export function mode(args, env) {
  if (!args.length) return false;
  if (args.length !== 1 || args[0] !== '--frames')
    throw new Error('Usage: node scripts/native-journey.mjs [--frames | --check-release]');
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
    write ? '2' : '1',
    'Expected native close requests and window destruction',
  );
  assert.deepEqual(
    report.passed,
    write
      ? ['home', 'search', 'rich', 'source', 'split', 'tabs', 'project', 'guard', 'plan', 'retain']
      : ['conversation', 'markdown', 'schedule', 'recover'],
  );
  assert.equal(report.timing, frames ? 'frame' : 'layout');
  if (frames) assert.equal(report.visibility, 'visible');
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
      sample.draft,
    ]) {
      assert.ok(!bytes.includes(marker), 'Journey fixture found in production: ' + marker);
    }
  }
  console.log('PASS production client and web assets exclude journey test markers');
}

async function run(args) {
  if (args.length === 1 && args[0] === '--check-release') return checkRelease();
  const frames = mode(args, process.env);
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
    for (const phase of ['write', 'restart']) {
      const child = spawn(executable, [phase, ...args], {
        cwd: home,
        env: environment(home, phase, frames),
        windowsHide: !frames,
        stdio: 'inherit',
      });
      await waitForExit(child, process, 120_000);
      const report = JSON.parse(readFileSync(join(home, phase + '.json'), 'utf8'));
      const requests = readFileSync(join(home, phase + '.closed'), 'utf8');
      const p95 = validate(report, phase, frames, requests);
      verifyDisk(home, phase);
      console.log('PASS', phase, ...report.passed, 'closed', 'disk');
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
