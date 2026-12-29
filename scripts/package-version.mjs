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

export function packageVersion({ workspace, desktop, tauri, cargo }, event, ref) {
  // Cargo has already parsed the native manifest's version as SemVer.
  if (!cargo || workspace !== cargo || desktop !== cargo || tauri !== cargo) {
    throw new Error('Workspace, desktop, Tauri and Cargo versions must match');
  }

  if (event === 'workflow_dispatch') return cargo;
  if (event !== 'push' || !/^refs\/tags\/v[1-9][0-9]*\.0\.0$/.test(ref)) {
    throw new Error('Automatic packages require a tag vN.0.0 with a positive major version');
  }
  if (ref !== `refs/tags/v${cargo}`) {
    throw new Error(`Tag does not match manifest version ${cargo}`);
  }
  return cargo;
}

if (import.meta.main) {
  const { GITHUB_EVENT_NAME, GITHUB_REF } = process.env;
  console.log(
    'Packaging LifeDesk',
    packageVersion(manifestVersions(), GITHUB_EVENT_NAME, GITHUB_REF),
  );
}
