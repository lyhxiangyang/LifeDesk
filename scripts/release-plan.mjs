import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { isMajorRef, isReleaseTag } from './package-version.mjs';

export const repository = 'lyhxiangyang/LifeDesk';
const zero = '0'.repeat(40);
const master = 'refs/heads/master';

export function releasePlan(env, push, cwd = '.') {
  const { GITHUB_REF: ref, GITHUB_SHA: commit } = env;
  if (
    env.GITHUB_REPOSITORY !== repository ||
    env.GITHUB_EVENT_NAME !== 'push' ||
    push.ref !== ref ||
    push.deleted !== false ||
    push.forced !== false
  ) {
    return;
  }

  const fromTag = isMajorRef(ref);
  if (fromTag) {
    if (push.created !== true || push.before !== zero) return;
  } else if (ref !== master || push.created !== false || push.before === zero) return;

  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  assert.match(commit, /^[0-9a-f]{40}$/);
  assert.match(push.after, /^[0-9a-f]{40}$/);
  assert.equal(git('rev-parse', `${push.after}^{commit}`).trim(), commit, 'Wrong pushed commit');

  let tag;
  if (fromTag) {
    tag = ref.slice('refs/tags/'.length);
  } else {
    // Compare the complete push, including multi-commit merges. Never infer intent
    // from a file that merely exists on master or was removed and added again.
    assert.match(push.before, /^[0-9a-f]{40}$/);
    git('merge-base', '--is-ancestor', push.before, commit);
    const added = git(
      'diff',
      '--no-renames',
      '--diff-filter=A',
      '--name-only',
      '-z',
      push.before,
      commit,
      '--',
      'releases/',
    )
      .split('\0')
      .filter((file) => /^releases\/v[^/]*\.md$/.test(file));
    if (!added.length) return;
    assert.equal(added.length, 1, 'Add exactly one release note per batch');
    tag = added[0].slice('releases/'.length, -3);
    assert(isReleaseTag(tag), 'Expected releases/vX.Y.0.md with a nonzero version');
    const prior = git('log', '-1', '--full-history', '--format=%H', push.before, '--', added[0]);
    assert(!prior, 'This release note was previously added. Use a new version');
  }

  const version = JSON.parse(git('show', `${commit}:package.json`)).version;
  assert.equal(tag, `v${version}`, 'Release tag does not match the workspace version');
  const path = `releases/${tag}.md`;
  const mode = git('ls-tree', '--format=%(objectmode)', commit, '--', path).trim();
  assert(!mode || mode === '100644' || mode === '100755', 'Expected a regular release note');
  const notes = mode ? git('show', `${commit}:${path}`).trim() : '';
  assert(notes || (fromTag && !mode), 'Release notes must not be empty');
  return { tag, commit, fromTag, notes };
}

export function currentRelease() {
  return releasePlan(process.env, JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8')));
}

if (import.meta.main) {
  const release = currentRelease();
  if (release) appendFileSync(process.env.GITHUB_OUTPUT, `tag=${release.tag}\n`);
  else console.log('No new desktop release requested.');
}
