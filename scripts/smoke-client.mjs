import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

// A process smoke test only. Window contents and input still need a desktop check.
const executable = process.platform === 'win32' ? 'lifedesk.exe' : 'lifedesk';
const home = mkdtempSync(resolve(tmpdir(), 'lifedesk-smoke-'));
const client = spawn(resolve('target/release', executable), [], {
  cwd: home,
  env: { ...process.env, HOME: home, CFFIXED_USER_HOME: home, LOCALAPPDATA: home, APPDATA: home },
  stdio: 'inherit',
});
const timer = setTimeout(() => client.kill(), 5000);
client.on('error', (error) => {
  console.error(error);
  process.exitCode = 1;
});
client.on('close', (code, signal) => {
  clearTimeout(timer);
  rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  if (!client.killed) {
    throw new Error(`LifeDesk exited during startup (${signal ?? code})`);
  }
  console.log('LifeDesk stayed running for five seconds.');
});
