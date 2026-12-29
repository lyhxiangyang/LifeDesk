import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { hash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { github, publishRelease } from './publish-release.mjs';
import { releasePlan, repository } from './release-plan.mjs';
import { packageNames, stageArtifacts } from './stage-artifacts.mjs';

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'lifedesk-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const zero = '0'.repeat(40);
const master = 'refs/heads/master';
const marker = 'releases/v0.1.0.md';

function history(t) {
  const root = temp(t);
  const cwd = join(root, 'repo');
  const config = join(root, 'gitconfig');
  mkdirSync(cwd);
  writeFileSync(config, '');
  const git = (...args) =>
    execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        GIT_CONFIG_GLOBAL: config,
        GIT_CONFIG_NOSYSTEM: '1',
      },
    }).trim();
  git('init', '--quiet', '--template=', '--object-format=sha1');
  mkdirSync(join(cwd, 'releases'));
  function commit(files) {
    for (const [name, text] of Object.entries(files)) {
      if (text === null) rmSync(join(cwd, name));
      else writeFileSync(join(cwd, name), text);
    }
    git('add', '.');
    git(
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.invalid',
      'commit',
      '-qm',
      'fixture',
    );
    return git('rev-parse', 'HEAD');
  }
  function plan(before, after, ref = master, changes = {}, env = {}) {
    return releasePlan(
      {
        GITHUB_REPOSITORY: repository,
        GITHUB_EVENT_NAME: 'push',
        GITHUB_REF: ref,
        GITHUB_SHA: after,
        ...env,
      },
      { ref, before, after, created: before === zero, forced: false, deleted: false, ...changes },
      cwd,
    );
  }
  return { commit, plan };
}

test('only the first addition across a master push requests a batch, including on retries', (t) => {
  const { commit, plan } = history(t);
  const start = commit({ 'package.json': '{"version":"0.1.0"}' });
  const ordinary = commit({ 'README.md': 'ordinary change' });
  assert.equal(plan(start, ordinary), undefined);
  commit({ [marker]: '首个试用版\n' });
  const merged = commit({ 'README.md': 'finish batch' });
  const expected = { tag: 'v0.1.0', commit: merged, fromTag: false, notes: '首个试用版' };
  assert.deepEqual(plan(ordinary, merged), expected);
  const edit = commit({ [marker]: 'correction' });
  const removed = commit({ [marker]: null });
  const restored = commit({ [marker]: 'restored' });
  assert.equal(plan(merged, edit), undefined);
  assert.equal(plan(edit, removed), undefined);
  assert.throws(() => plan(removed, restored), /previously added/);
  assert.deepEqual(plan(ordinary, merged), expected);

  for (const env of [
    { GITHUB_EVENT_NAME: 'pull_request' },
    { GITHUB_EVENT_NAME: 'workflow_dispatch' },
    { GITHUB_REPOSITORY: 'other/LifeDesk' },
  ]) {
    assert.equal(plan(ordinary, merged, master, {}, env), undefined);
  }
  assert.equal(plan(ordinary, merged, 'refs/heads/topic'), undefined);
  assert.equal(plan(ordinary, merged, master, { forced: true }), undefined);
  assert.equal(plan(zero, merged), undefined);
  assert.throws(() => plan(ordinary, merged, master, { after: edit }), /Wrong pushed commit/);
});

test('batches reject ambiguous, malformed, mismatched and empty release notes', (t) => {
  const { commit, plan } = history(t);
  const start = commit({ 'package.json': '{"version":"0.1.0"}' });
  const empty = commit({ [marker]: ' \n' });
  const wrong = commit({ 'releases/v0.2.0.md': 'wrong' });
  const malformed = commit({ 'releases/v0.03.0.md': 'invalid' });
  assert.throws(() => plan(start, empty), /must not be empty/);
  assert.throws(() => plan(start, wrong), /exactly one/);
  assert.throws(() => plan(empty, wrong), /does not match/);
  assert.throws(() => plan(wrong, malformed), /nonzero/);
});

test('only creation of a matching major tag qualifies without a batch note', (t) => {
  const { commit, plan } = history(t);
  const head = commit({ 'package.json': '{"version":"10.0.0"}' });
  const ref = 'refs/tags/v10.0.0';
  assert.deepEqual(plan(zero, head, ref), {
    tag: 'v10.0.0',
    commit: head,
    fromTag: true,
    notes: '',
  });
  assert.throws(() => plan(zero, head, 'refs/tags/v1.0.0'), /does not match/);
  for (const tag of ['v0.0.0', 'v01.0.0', 'v10.1.0', 'v10.0.1', 'v10.0.0-rc']) {
    assert.equal(plan(zero, head, `refs/tags/${tag}`), undefined);
  }
  for (const change of [
    { deleted: true },
    { forced: true },
    { created: false },
    { before: head },
  ]) {
    assert.equal(plan(zero, head, ref, change), undefined);
  }
});

const batch = { tag: 'v0.1.0', commit: 'a'.repeat(40), notes: '试用版', fromTag: false };
const other = 'b'.repeat(40);
const major = { ...batch, tag: 'v1.0.0', fromTag: true, notes: '' };

function packages(t, plan = batch, overrides = {}) {
  const root = temp(t);
  const version = plan.tag.slice(1);
  const { installer, dmg, zip } = packageNames(version);
  const build = { version, commit: plan.commit };
  mkdirSync(join(root, 'nsis'));
  writeFileSync(join(root, 'nsis', installer), 'windows');
  stageArtifacts(root, join(root, 'windows'), { ...build, platform: 'win32', arch: 'x64' });
  const mac = join(root, 'mac');
  mkdirSync(mac);
  writeFileSync(join(mac, dmg), 'disk image');
  writeFileSync(join(mac, zip), 'app zip');
  writeFileSync(
    join(mac, 'build.json'),
    JSON.stringify({ ...build, platform: 'darwin', arch: 'arm64', ...overrides }),
  );
  const sums = [dmg, zip, 'build.json'].map(
    (name) => `${hash('sha256', readFileSync(join(mac, name)))}  ${name}\n`,
  );
  writeFileSync(join(mac, 'SHA256SUMS'), sums.join(''));
  return root;
}

test('both staged packages must match before the first API request', async (t) => {
  const api = t.mock.fn();
  for (const overrides of [
    { commit: other },
    { version: '0.2.0' },
    { platform: 'win32' },
    { arch: 'x64' },
  ]) {
    await assert.rejects(publishRelease(batch, packages(t, batch, overrides), api), /metadata/);
  }
  const { installer, dmg, zip } = packageNames('0.1.0');
  for (const [path, content] of [
    ['windows'],
    [`windows/${installer}`],
    ['windows/build.json'],
    ['mac/SHA256SUMS'],
    [`mac/${dmg}`, 'changed'],
    [`mac/${zip}`, ''],
    ['mac/private.log', 'unexpected'],
  ]) {
    const root = packages(t);
    if (content === undefined) rmSync(join(root, path), { recursive: true });
    else writeFileSync(join(root, path), content);
    await assert.rejects(publishRelease(batch, root, api));
  }
  assert.equal(api.mock.callCount(), 0);
});

// Fake only GitHub's HTTP boundary. No network access, tags or real installations.
function server(plan = batch) {
  const state = {
    releases: [],
    uploads: new Map(),
    writes: [],
    masterBase: plan.commit,
    tagTarget: plan.fromTag ? plan.commit : null,
  };
  state.api = github('test-only', async (url, { method, body, headers, redirect }) => {
    const { origin, pathname, searchParams } = new URL(url);
    const route = pathname.slice(`/repos/${repository}/`.length);
    assert.equal(redirect, 'error');
    assert.equal(
      origin,
      Buffer.isBuffer(body) ? 'https://uploads.github.com' : 'https://api.github.com',
    );
    assert.equal(headers.authorization, 'Bearer test-only');
    if (method !== 'GET') state.writes.push(method);
    if (route === `compare/${plan.commit}...master`) {
      return Response.json({ merge_base_commit: { sha: state.masterBase } });
    }
    if (route === `git/ref/tags/${plan.tag}`) {
      if (!state.tagTarget) return new Response(null, { status: 404 });
      return Response.json({
        object: { type: state.annotated ? 'tag' : 'commit', sha: state.tagTarget },
      });
    }
    if (route === `git/tags/${state.tagTarget}`) {
      return Response.json({ object: { type: 'commit', sha: plan.commit } });
    }
    if (route === 'releases' && method === 'GET') {
      const offset = (Number(searchParams.get('page')) - 1) * 100;
      return Response.json(state.releases.slice(offset, offset + 100));
    }
    if (route === 'releases' && method === 'POST') {
      state.draft = {
        ...JSON.parse(body),
        id: 7,
        author: { login: 'github-actions[bot]' },
        assets: [],
      };
      assert.equal(state.draft.draft, true);
      state.releases.push(state.draft);
      return Response.json(state.draft);
    }
    if (route === 'releases/7/assets' && method === 'POST') {
      const name = searchParams.get('name');
      assert.equal(headers['content-type'], 'application/octet-stream');
      assert(!state.uploads.has(name));
      if (state.failOn === name) return new Response('test-only', { status: 502 });
      state.uploads.set(name, body);
      state.draft.assets.push({
        name,
        state: 'uploaded',
        size: body.length,
        digest: `sha256:${hash('sha256', body)}`,
      });
      if (name === 'SHA256SUMS') state.afterUpload?.();
      return Response.json({});
    }
    if (route === 'releases/7' && method === 'PATCH') {
      assert.equal(state.draft.assets.length, 4);
      Object.assign(state.draft, JSON.parse(body));
      state.tagTarget = state.draft.target_commitish;
      return Response.json(state.draft);
    }
    assert.fail(`Unexpected ${method} ${route}`);
  });
  return state;
}

test('publish the three verified files and their checksums once, as a pre-release for 0.x', async (t) => {
  const state = server();
  const root = packages(t);
  await publishRelease(batch, root, state.api);
  assert.equal(state.draft.draft, false);
  assert.equal(state.draft.prerelease, true);
  assert.equal(state.draft.target_commitish, batch.commit);
  assert.match(state.draft.body, /未做开发者身份签名或公证/);
  assert(state.draft.body.includes(batch.notes));
  const names = [
    'LifeDesk_0.1.0_x64-setup.exe',
    'LifeDesk_0.1.0_aarch64.dmg',
    'LifeDesk_0.1.0_aarch64.app.zip',
  ];
  assert.deepEqual([...state.uploads.keys()], [...names, 'SHA256SUMS']);
  for (const name of state.uploads.keys()) {
    assert(
      state.draft.body.includes(
        `https://github.com/${repository}/releases/download/v0.1.0/${name}`,
      ),
    );
  }
  const sums = names.map((name) => `${hash('sha256', state.uploads.get(name))}  ${name}\n`);
  assert.equal(state.uploads.get('SHA256SUMS').toString(), sums.join(''));
  state.writes = [];
  await publishRelease(batch, root, state.api);
  assert.deepEqual(state.writes, []);
});

test('annotated major tag and simultaneous batch request produce one regular release', async (t) => {
  const root = packages(t, major);
  const state = server(major);
  state.annotated = true;
  state.tagTarget = other;
  await publishRelease(major, root, state.api);
  assert.equal(state.draft.prerelease, false);
  assert.equal(state.draft.draft, false);
  state.writes = [];
  await publishRelease({ ...major, fromTag: false, notes: 'batch' }, root, state.api);
  assert.deepEqual(state.writes, []);
});

test('retry resumes only a matching partial draft, even on a later page', async (t) => {
  const root = packages(t);
  const state = server();
  state.releases.push(...Array(100).fill({ tag_name: 'v9.0.0' }));
  state.failOn = 'SHA256SUMS';
  await assert.rejects(publishRelease(batch, root, state.api), { message: /HTTP 502$/ });
  assert.equal(state.draft.draft, true);
  assert.equal(state.uploads.size, 3);
  state.failOn = null;
  state.writes = [];
  state.draft.body = state.draft.body.replaceAll('\n', '\r\n');
  await publishRelease(batch, root, state.api);
  assert.deepEqual(state.writes, ['POST', 'PATCH']);
  assert.equal(state.draft.draft, false);
});

test('foreign, edited, wrong-target, ambiguous and incompatible drafts are never changed', async (t) => {
  const root = packages(t);
  const state = server();
  state.failOn = 'SHA256SUMS';
  await assert.rejects(publishRelease(batch, root, state.api), /HTTP 502/);
  state.writes = [];
  for (const change of [
    { author: { login: 'maintainer' } },
    { target_commitish: other },
    { body: 'not ours' },
    { body: state.draft.body.split('<!--')[0].trim() },
    { prerelease: false },
    { assets: [{ ...state.draft.assets[0], digest: 'sha256:wrong' }] },
  ]) {
    state.releases = [{ ...state.draft, ...change }];
    await assert.rejects(publishRelease(batch, root, state.api), /draft/);
  }
  state.releases = [state.draft, state.draft];
  await assert.rejects(publishRelease(batch, root, state.api), /Multiple/);
  assert.deepEqual(state.writes, []);
});

test('stop before writing for a missing or wrong tag and a commit outside master', async (t) => {
  const root = packages(t, major);
  for (const change of [{ tagTarget: null }, { tagTarget: other }, { masterBase: other }]) {
    const state = Object.assign(server(major), change);
    await assert.rejects(publishRelease(major, root, state.api), /tag|Tag|master/);
    assert.deepEqual(state.writes, []);
  }
});

test('abort before publication if GitHub changes the tag, master, draft or uploaded files', async (t) => {
  const root = packages(t);
  for (const mutate of [
    (state) => (state.tagTarget = other),
    (state) => (state.masterBase = other),
    (state) => (state.draft.body = 'edited'),
    (state) => state.draft.assets.pop(),
    (state) => (state.draft.assets[0].state = 'starter'),
    (state) => (state.draft.assets[1].digest = 'sha256:wrong'),
    (state) => state.draft.assets.push({ name: 'private.log' }),
  ]) {
    const state = server();
    state.afterUpload = () => mutate(state);
    await assert.rejects(publishRelease(batch, root, state.api));
    assert(!state.writes.includes('PATCH'));
    assert.equal(state.draft.draft, true);
  }
});
