import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentRelease, repository } from './release-plan.mjs';
import { packageNames } from './stage-artifacts.mjs';

function asset(name, bytes) {
  assert(bytes.length, `Empty file: ${name}`);
  return { name, bytes, sha256: hash('sha256', bytes) };
}

function checksums(files) {
  return files.map(({ name, sha256 }) => `${sha256}  ${name}\n`).join('');
}

function verifiedAssets(root, { tag, commit }) {
  const version = tag.slice(1);
  const { installer, dmg, zip } = packageNames(version);
  const assets = [];
  for (const [folder, platform, arch, names] of [
    ['windows', 'win32', 'x64', [installer]],
    ['mac', 'darwin', 'arm64', [dmg, zip]],
  ]) {
    const dir = join(root, folder);
    const entries = readdirSync(dir, { withFileTypes: true });
    assert(
      entries.every((file) => file.isFile()),
      'Only regular files are allowed',
    );
    assert.deepEqual(
      entries.map((file) => file.name).sort(),
      [...names, 'build.json', 'SHA256SUMS'].sort(),
    );
    const files = [...names, 'build.json'].map((name) =>
      asset(name, readFileSync(join(dir, name))),
    );
    assert(
      checksums(files) === readFileSync(join(dir, 'SHA256SUMS'), 'utf8'),
      'Bad staged checksums',
    );
    const build = JSON.parse(files.pop().bytes);
    assert.deepEqual(
      [build.version, build.commit, build.platform, build.arch],
      [version, commit, platform, arch],
      'Unexpected build metadata',
    );
    assets.push(...files);
  }
  assets.push(asset('SHA256SUMS', Buffer.from(checksums(assets))));
  return assets;
}

function draftFields({ tag, commit, notes }) {
  const { installer, dmg, zip } = packageNames(tag.slice(1));
  const url = `https://github.com/${repository}/releases/download/${tag}`;
  return {
    tag_name: tag,
    target_commitish: commit,
    name: `知行空间 LifeDesk ${tag}`,
    draft: true,
    prerelease: tag.startsWith('v0.'),
    body: `**[下载 Windows x64 安装程序](${url}/${installer})** · **[下载 Apple 芯片 Mac 安装镜像](${url}/${dmg})**

${notes.replaceAll('\r\n', '\n') || '知行空间桌面大版本发布。'}

## 下载与安装

- Windows x64 请运行当前用户安装程序 \`${installer}\`。若缺少 WebView2，首次安装需要联网。
- Apple 芯片 Mac 可打开 \`${dmg}\`，也可以下载并解压 [应用 ZIP](${url}/${zip})。
- 下载后请对照 [SHA256SUMS](${url}/SHA256SUMS) 核验所选文件的 SHA-256。

Windows 安装程序未使用发布证书签名。macOS 应用仅有临时签名，未做开发者身份签名或公证。系统可能提示来源未经验证。

构建提交 \`${commit}\`
<!-- lifedesk-desktop-release ${tag} ${commit} -->`,
  };
}

async function checkTarget(api, { tag, commit }, requireTag) {
  const comparison = await api(`compare/${commit}...master?per_page=1`);
  assert(comparison.merge_base_commit.sha === commit, 'Commit is not on master');
  const ref = await api(`git/ref/tags/${tag}`);
  if (!ref) {
    assert(!requireTag, 'Release tag disappeared');
    return false;
  }
  let object = ref.object;
  if (object.type === 'tag') object = (await api(`git/tags/${object.sha}`)).object;
  assert(object.type === 'commit' && object.sha === commit, 'Tag points to another commit');
  return true;
}

// The by-tag endpoint skips drafts. Look through every page before deciding to create one.
async function findRelease(api, tag) {
  const matches = [];
  for (let page = 1; ; page++) {
    const releases = await api(`releases?per_page=100&page=${page}`);
    matches.push(...releases.filter((release) => release.tag_name === tag));
    assert(matches.length <= 1, 'Multiple releases for this tag');
    if (releases.length < 100) return matches[0];
  }
}

function missingAssets(draft, fields, assets) {
  const current = { ...draft, body: draft.body?.replaceAll('\r\n', '\n') };
  assert(
    draft.author.login === 'github-actions[bot]' &&
      Object.entries(fields).every(([key, value]) => current[key] === value),
    'Refusing to change a foreign or modified draft',
  );
  const missing = new Map(assets.map((file) => [file.name, file]));
  for (const remote of draft.assets) {
    const file = missing.get(remote.name);
    assert(
      file &&
        remote.state === 'uploaded' &&
        remote.size === file.bytes.length &&
        remote.digest === `sha256:${file.sha256}`,
      'Unexpected or damaged draft asset',
    );
    missing.delete(remote.name);
  }
  return [...missing.values()];
}

export async function publishRelease(plan, root, api) {
  const assets = verifiedAssets(root, plan);
  const fields = draftFields(plan);
  const existing = await findRelease(api, plan.tag);
  const hasTag = await checkTarget(api, plan, plan.fromTag || existing?.draft === false);
  if (existing?.draft === false) return 'Already published';

  const draft = existing ?? (await api('releases', 'POST', fields));
  const path = `releases/${draft.id}`;
  for (const { name, bytes } of missingAssets(draft, fields, assets)) {
    await api(`${path}/assets?name=${encodeURIComponent(name)}`, 'POST', bytes);
  }

  // Re-read GitHub's digests and refs immediately before making anything public.
  const ready = await findRelease(api, plan.tag);
  assert(ready?.id === draft.id, 'Draft changed while uploading');
  assert(!missingAssets(ready, fields, assets).length, 'Incomplete draft');
  await checkTarget(api, plan, hasTag);
  const published = await api(path, 'PATCH', {
    draft: false,
    target_commitish: plan.commit,
    prerelease: fields.prerelease,
  });
  assert(
    published.draft === false &&
      published.tag_name === plan.tag &&
      published.prerelease === fields.prerelease,
    'GitHub did not confirm publication of the expected release',
  );
  return 'Published';
}

export function github(token, request) {
  return async (path, method = 'GET', data) => {
    const upload = Buffer.isBuffer(data);
    const host = upload ? 'uploads.github.com' : 'api.github.com';
    const response = await request(`https://${host}/repos/${repository}/${path}`, {
      method,
      redirect: 'error',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': upload ? 'application/octet-stream' : 'application/json',
        'x-github-api-version': '2026-03-10',
      },
      body: upload ? data : JSON.stringify(data),
    });
    if (response.status === 404 && path.startsWith('git/ref/tags/')) return null;
    if (!response.ok) {
      throw new Error(`GitHub ${method} ${path} failed with HTTP ${response.status}`);
    }
    return response.json();
  };
}

if (import.meta.main) {
  const { GITHUB_ACTIONS, GITHUB_JOB, GITHUB_TOKEN, RELEASE_TAG, RUNNER_TEMP } = process.env;
  delete process.env.GITHUB_TOKEN;
  assert(
    GITHUB_ACTIONS === 'true' && GITHUB_JOB === 'publish' && GITHUB_TOKEN,
    'Expected the publish job',
  );
  const plan = currentRelease();
  assert(plan && plan.tag === RELEASE_TAG, 'Release plan changed');
  console.log(
    await publishRelease(plan, join(RUNNER_TEMP, 'packages'), github(GITHUB_TOKEN, fetch)),
    plan.tag,
  );
}
