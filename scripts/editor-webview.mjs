import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { arch, platform, release, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export function validate({ complete, results, times, timing, visibility }, frames) {
  const lines = results.split('\n');
  const passed = lines.filter((line) => line.startsWith('PASS '));
  if (complete !== 'true' || lines.some((line) => line.startsWith('FAIL'))) {
    throw new Error('Editor regression failed');
  }
  if (passed.length !== 16 || new Set(passed).size !== 16) {
    throw new Error('Expected 16 distinct editor scenarios');
  }
  if (timing !== (frames ? 'frame' : 'layout')) {
    throw new Error('Missing or incorrect measurement type');
  }
  if (frames && visibility !== 'visible') throw new Error('Visible frame feedback unavailable');
  if (
    !Array.isArray(times) ||
    times.length !== 100 ||
    !times.every((ms) => Number.isFinite(ms) && ms >= 0)
  ) {
    throw new Error('Expected 100 valid feedback times');
  }
  const p95 = [...times].sort((a, b) => a - b)[94];
  if (frames && p95 === 0) throw new Error('Frame measurements have insufficient resolution');
  if (frames && p95 > 50) throw new Error(`Input to next frame P95 ${p95} ms exceeds 50 ms`);
}

// The watchdog runs outside the native event loop, even if the engine stops scheduling JS.
export async function waitForExit(child, parent = process, timeout = 120_000) {
  let stopped;
  function stop(reason) {
    stopped = reason;
    child.kill('SIGKILL');
  }
  const timer = setTimeout(() => stop('timed out'), timeout);
  parent.once('SIGINT', stop);
  parent.once('SIGTERM', stop);
  try {
    await new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (stopped || code !== 0)
          reject(new Error(`WebView exited (${stopped ?? signal ?? code})`));
        else resolve();
      });
    });
  } finally {
    clearTimeout(timer);
    parent.off('SIGINT', stop);
    parent.off('SIGTERM', stop);
  }
}

async function run(args) {
  const frames = args.length === 1 && args[0] === '--frames';
  if (args.length && !frames) throw new Error('Usage: node scripts/editor-webview.mjs [--frames]');
  if (
    frames &&
    (process.env.GITHUB_ACTIONS !== 'true' || process.env.RUNNER_ENVIRONMENT !== 'github-hosted')
  ) {
    throw new Error('Visible frames require a GitHub-hosted runner');
  }
  if (!['darwin', 'win32'].includes(platform())) throw new Error('Expected macOS or Windows');
  const name = platform() === 'win32' ? 'editor_webview.exe' : 'editor_webview';
  const executable = resolve(process.env.CARGO_TARGET_DIR ?? 'target', 'debug/examples', name);
  const home = mkdtempSync(join(tmpdir(), 'lifedesk-editor-'));
  console.log(
    platform() === 'darwin' ? 'WKWebView' : 'WebView2',
    platform(),
    release(),
    arch(),
    frames ? 'visible frames' : 'hidden DOM + layout only',
  );
  try {
    const child = spawn(executable, args, {
      cwd: home,
      stdio: 'inherit',
      env: {
        ...process.env,
        LD_EDITOR_TEST_DIR: home,
        HOME: home,
        CFFIXED_USER_HOME: home,
        LOCALAPPDATA: home,
        APPDATA: home,
        USERPROFILE: home,
        WEBVIEW2_USER_DATA_FOLDER: join(home, 'webview'),
      },
    });
    await waitForExit(child);
    const path = join(home, 'result.json');
    if (!existsSync(path)) throw new Error('WebView closed without a test report');
    const report = JSON.parse(readFileSync(path, 'utf8'));
    console.log(report.results);
    console.log(
      `Feedback (ms), ${report.timing}, ${report.visibility}`,
      JSON.stringify(report.times),
    );
    validate(report, frames);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 });
  }
}

if (import.meta.main) await run(process.argv.slice(2));
