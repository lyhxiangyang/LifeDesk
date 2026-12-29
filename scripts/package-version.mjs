import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

function readVersion(path) {
  return JSON.parse(readFileSync(path, 'utf8')).version;
}

export function manifestVersions() {
  const metadata = execFileSync(
    'cargo',
    ['metadata', '--locked', '--no-deps', '--format-version', '1'],
    { encoding: 'utf8' },
  );
  const desktop = JSON.parse(metadata).packages.find((pkg) => pkg.name === 'lifedesk');
  return {
    workspace: readVersion('package.json'),
    desktop: readVersion('apps/desktop/package.json'),
    tauri: readVersion('apps/desktop/src-tauri/tauri.conf.json'),
    cargo: desktop?.version,
  };
}

export function isReleaseTag(tag) {
  return /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.0$/.test(tag) && tag !== 'v0.0.0';
}

export function isMajorRef(ref) {
  return /^refs\/tags\/v[1-9]\d*\.0\.0$/.test(ref);
}

export function packageVersion({ workspace, desktop, tauri, cargo }, event, ref, tag) {
  // Cargo has already parsed the native manifest's version as SemVer.
  if (!cargo || workspace !== cargo || desktop !== cargo || tauri !== cargo) {
    throw new Error('Workspace, desktop, Tauri and Cargo versions must match');
  }

  if (event === 'workflow_dispatch') return cargo;
  if (event === 'push' && ref === 'refs/heads/master') {
    if (!isReleaseTag(tag)) throw new Error('Master packages require a planned release vX.Y.0');
    if (tag !== `v${cargo}`) throw new Error('Release notes do not match manifest version');
    return cargo;
  }
  if (event !== 'push' || !isMajorRef(ref)) {
    throw new Error('Automatic packages require a tag vN.0.0 with a positive major version');
  }
  if (ref !== `refs/tags/v${cargo}` || (tag !== undefined && tag !== `v${cargo}`)) {
    throw new Error(`Tag does not match manifest version ${cargo}`);
  }
  return cargo;
}

export function currentPackageVersion() {
  const { GITHUB_EVENT_NAME, GITHUB_REF, RELEASE_TAG } = process.env;
  return packageVersion(manifestVersions(), GITHUB_EVENT_NAME, GITHUB_REF, RELEASE_TAG);
}

if (import.meta.main) console.log('Packaging LifeDesk', currentPackageVersion());
