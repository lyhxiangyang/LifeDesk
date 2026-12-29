import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync,
  constants,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { release, tmpdir } from 'node:os';
import { join } from 'node:path';
import { manifestVersions, packageVersion } from './package-version.mjs';

function sha256(path) {
  const file = statSync(path);
  if (!file.isFile() || file.size === 0) throw new Error(`Missing or empty file: ${path}`);
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function archiveApp(source, zip) {
  const temp = mkdtempSync(join(tmpdir(), 'lifedesk-restore-'));
  try {
    execFileSync('ditto', ['-c', '-k', '--sequesterRsrc', '--keepParent', source, zip]);
    execFileSync('ditto', ['-x', '-k', zip, temp]);
    const restored = join(temp, 'LifeDesk.app');
    const binary = 'Contents/MacOS/lifedesk';
    accessSync(join(restored, binary), constants.X_OK);
    execFileSync('lipo', [join(restored, binary), '-verify_arch', 'arm64']);
    execFileSync('codesign', ['--verify', '--strict', restored]);
    for (const file of [binary, 'Contents/Info.plist', 'Contents/Resources/icon.icns']) {
      if (sha256(join(source, file)) !== sha256(join(restored, file))) {
        throw new Error(`Restored app differs at ${file}`);
      }
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

export function stageArtifacts(bundle, output, { version, commit, platform, arch }) {
  if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error('Expected a full commit SHA');
  const files = [];
  mkdirSync(output);
  if (platform === 'darwin' && arch === 'arm64') {
    const dmg = `LifeDesk_${version}_aarch64.dmg`;
    const zip = `LifeDesk_${version}_aarch64.app.zip`;
    copyFileSync(join(bundle, 'dmg', dmg), join(output, dmg));
    execFileSync('hdiutil', ['verify', join(output, dmg)]);
    archiveApp(join(bundle, 'macos', 'LifeDesk.app'), join(output, zip));
    files.push(dmg, zip);
  } else if (platform === 'win32' && arch === 'x64') {
    const installer = `LifeDesk_${version}_x64-setup.exe`;
    copyFileSync(join(bundle, 'nsis', installer), join(output, installer));
    files.push(installer);
  } else {
    throw new Error(`Unsupported host ${platform}/${arch}`);
  }

  const build = { version, commit, platform, arch, osRelease: release() };
  writeFileSync(join(output, 'build.json'), JSON.stringify(build, null, 2) + '\n');
  files.push('build.json');
  const sums = files.map((name) => `${sha256(join(output, name))}  ${name}\n`);
  writeFileSync(join(output, 'SHA256SUMS'), sums.join(''));
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_REF, GITHUB_SHA } = process.env;
  stageArtifacts('target/release/bundle', 'artifacts', {
    version: packageVersion(manifestVersions(), GITHUB_EVENT_NAME, GITHUB_REF),
    commit: GITHUB_SHA,
    platform: process.platform,
    arch: process.arch,
  });
}
