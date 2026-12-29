import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { manifestVersions, packageVersion } from './package-version.mjs';
import { stageArtifacts } from './stage-artifacts.mjs';

function versions(version) {
  return { workspace: version, desktop: version, tauri: version, cargo: version };
}

test('NSIS installs for the current user and selects Chinese or English automatically', () => {
  const { bundle } = JSON.parse(readFileSync('apps/desktop/src-tauri/tauri.conf.json'));
  assert(bundle.targets.includes('nsis'));
  const { installMode, languages, displayLanguageSelector } = bundle.windows.nsis;
  assert.equal(installMode, 'currentUser');
  assert.deepEqual(languages, ['SimpChinese', 'English']);
  assert.equal(displayLanguageSelector, false);
});

test('a manual build uses the current checkout without requiring a tag', () => {
  const current = manifestVersions();
  assert.equal(packageVersion(current, 'workflow_dispatch', 'refs/heads/master'), current.cargo);
  assert.equal(packageVersion(versions('0.1.0'), 'workflow_dispatch'), '0.1.0');
});

test('a tag push accepts only a positive, canonical major tag matching the manifests', () => {
  for (const major of [1, 9, 10, 105]) {
    const version = `${major}.0.0`;
    assert.equal(packageVersion(versions(version), 'push', `refs/tags/v${version}`), version);
  }
  for (const tag of [
    'v0.0.0',
    'v01.0.0',
    'v00.0.0',
    'v-1.0.0',
    'v1.1.0',
    'v1.0.1',
    'v1.0',
    'v1.0.0-beta.1',
    'v1.0.0+local',
    'V1.0.0',
    '1.0.0',
    'v1x0x0',
    'v1.0.0/extra',
    'v1.0.0\n',
    'v1.0.0$(echo test)',
  ]) {
    assert.throws(
      () => packageVersion(versions(tag.slice(1)), 'push', `refs/tags/${tag}`),
      /positive major/,
    );
  }
  const v1 = versions('1.0.0');
  assert.throws(() => packageVersion(v1, 'push', 'refs/heads/v1.0.0'), /positive major/);
  assert.throws(() => packageVersion(v1, 'push', 'refs/tags/v2.0.0'), /does not match/);
  assert.throws(() => packageVersion(v1, 'pull_request', 'refs/tags/v1.0.0'), /positive major/);
});

test('master packaging requires a matching release plan and a canonical nonzero X.Y.0', () => {
  const planned = (version, tag = `v${version}`, ref = 'refs/heads/master') =>
    packageVersion(versions(version), 'push', ref, tag);
  for (const version of ['0.1.0', '0.10.0', '1.0.0', '12.34.0']) {
    assert.equal(planned(version), version);
  }
  for (const version of ['0.0.0', '1.0.1', '00.1.0', '1.01.0', '1.2.0-beta', '1.2.0+1']) {
    assert.throws(() => planned(version));
  }
  assert.throws(() => planned('0.1.0', ''));
  assert.throws(() => planned('0.1.0', 'v0.2.0'), /do not match/);
  assert.throws(() => planned('0.1.0', 'v0.1.0', 'refs/heads/other'));
  assert.throws(() => planned('1.0.0', 'v2.0.0', 'refs/tags/v1.0.0'), /does not match/);
});

test('all triggers reject missing or inconsistent manifest versions', () => {
  for (const event of ['push', 'workflow_dispatch']) {
    for (const file of Object.keys(versions('1.0.0'))) {
      for (const value of ['1.0.1', undefined]) {
        const different = { ...versions('1.0.0'), [file]: value };
        assert.throws(() => packageVersion(different, event, 'refs/tags/v1.0.0'), /must match/);
        assert.throws(
          () => packageVersion(different, event, 'refs/heads/master', 'v1.0.0'),
          /must match/,
        );
      }
    }
  }
});

test('staging rejects missing, empty or wrong-platform packages and records the commit', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'lifedesk-packaging-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const build = { platform: 'win32', arch: 'x64', commit: 'a'.repeat(40), version: '0.1.0' };
  const stage = (folder, options = {}) =>
    stageArtifacts(root, join(root, folder), { ...build, ...options });
  assert.throws(() => stage('wrong-host', { arch: 'arm64' }), /Unsupported/);
  assert.throws(() => stage('missing-commit', { commit: '' }), /commit/);
  assert.throws(() => stage('missing-installer'), /ENOENT/);
  assert.throws(() => stage('missing-dmg', { platform: 'darwin', arch: 'arm64' }), /ENOENT/);

  const installer = 'LifeDesk_0.1.0_x64-setup.exe';
  mkdirSync(join(root, 'nsis'));
  writeFileSync(join(root, 'nsis', installer), '');
  assert.throws(() => stage('empty'), /empty/);
  writeFileSync(join(root, 'nsis', installer), 'abc');
  stage('ok');
  const sums = readFileSync(join(root, 'ok', 'SHA256SUMS'), 'utf8');
  assert.ok(
    sums.includes(
      `ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad  ${installer}\n`,
    ),
  );
  const metadata = JSON.parse(readFileSync(join(root, 'ok', 'build.json'), 'utf8'));
  assert.equal(metadata.commit, build.commit);
});
