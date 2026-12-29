import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import { version } from 'node:os';
import { posix, win32 } from 'node:path';
import { promisify } from 'node:util';

function hosted({ env, platform, arch, cwd, fs }) {
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const expected = windows
    ? ['win32', 'x64', 'Windows', 'X64', 'windows-2025']
    : ['darwin', 'arm64', 'macOS', 'ARM64', 'macos-26'];
  assert.deepEqual(
    [platform, arch, env.RUNNER_OS, env.RUNNER_ARCH, env.LIFEDESK_INSTALL_IMAGE],
    expected,
    'Unexpected package host',
  );
  assert(
    env.GITHUB_ACTIONS === 'true' &&
      env.GITHUB_JOB === 'package' &&
      /^\d+$/.test(env.GITHUB_RUN_ID) &&
      /^[a-f0-9]{40}$/.test(env.GITHUB_SHA) &&
      env.RUNNER_ENVIRONMENT === 'github-hosted' &&
      env.LIFEDESK_INSTALL_RUNNER === 'github-hosted',
    'Installation is restricted to the GitHub-hosted package job',
  );
  const temp = env.RUNNER_TEMP;
  assert(
    temp &&
      temp === env.LIFEDESK_INSTALL_TEMP &&
      path.isAbsolute(temp) &&
      (!windows || /^[A-Za-z]:\\/.test(temp)),
    'Invalid runner temporary directory',
  );
  const base = fs.realpathSync.native(temp);
  const repo = fs.realpathSync.native(cwd);
  assert(
    repo === fs.realpathSync.native(env.GITHUB_WORKSPACE) &&
      base !== path.parse(base).root &&
      !path.relative(temp, base) &&
      fs.lstatSync(temp).isDirectory() &&
      !repo.startsWith(base + path.sep) &&
      !base.startsWith(repo + path.sep) &&
      base !== repo,
    'Expected a separate runner temporary directory and checkout',
  );
  return { base, repo, path, windows };
}

function isolatedEnv(env, home, tmp, path) {
  const keep = [
    'PATH',
    'SystemRoot',
    'SystemDrive',
    'windir',
    'ComSpec',
    'ProgramFiles',
    'ProgramFiles(x86)',
    'ProgramW6432',
    'PATHEXT',
    'LANG',
    'RUNNER_TRACKING_ID',
  ];
  const child = Object.fromEntries(keep.filter((key) => env[key]).map((key) => [key, env[key]]));
  return {
    ...child,
    HOME: home,
    CFFIXED_USER_HOME: home,
    USERPROFILE: home,
    APPDATA: home,
    LOCALAPPDATA: home,
    WEBVIEW2_USER_DATA_FOLDER: path.join(home, 'WebView2'),
    TEMP: tmp,
    TMP: tmp,
    TMPDIR: tmp + path.sep,
  };
}

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

function sandbox(host) {
  const { fs, env, signal, log } = host;
  const { base, repo, path, windows } = hosted(host);
  const { join } = path;
  const root = fs.mkdtempSync(join(base, 'lifedesk-install-'));
  const id = fs.lstatSync(root, { bigint: true });
  function guard() {
    const current = fs.lstatSync(root, { bigint: true });
    assert(
      hosted(host).base === base &&
        path.dirname(root) === base &&
        /^lifedesk-install-[a-zA-Z0-9]{6}$/.test(path.basename(root)) &&
        current.isDirectory() &&
        current.dev === id.dev &&
        current.ino === id.ino &&
        fs.realpathSync.native(root) === root,
      'Lost ownership of the temporary install directory',
    );
  }
  guard();
  assert.equal(fs.readdirSync(root).length, 0, 'Install directory was not fresh');
  const home = join(root, '用户');
  const tmp = join(root, 'temp');
  const childEnv = isolatedEnv(env, home, tmp, path);
  const stat = (name) => fs.lstatSync(name, { throwIfNoEntry: false });
  function check(name, type = 'file') {
    const entry = stat(name);
    assert(
      entry &&
        (type === 'file' ? entry.isFile() && entry.size : entry.isDirectory()) &&
        fs.realpathSync.native(name) === name,
      `Missing, empty or redirected ${type}: ${name}`,
    );
    return entry;
  }
  function read(name) {
    check(name);
    return fs.readFileSync(name);
  }
  function ready() {
    guard();
    check(home, 'directory');
    check(tmp, 'directory');
  }
  async function run(file, args, { timeout = 60_000, cleanup = false, nsis = false } = {}) {
    ready();
    if (!cleanup) signal.throwIfAborted();
    const label = [path.basename(file), ...args].join(' ');
    try {
      const { stdout } = await host.execute(file, args, {
        env: childEnv,
        cwd: root,
        timeout,
        killSignal: 'SIGKILL',
        signal: cleanup ? undefined : signal,
        // NSIS consumes the entire unquoted tail, including any spaces, after /D= or _?=.
        windowsVerbatimArguments: nsis,
      });
      return stdout.trim();
    } catch (error) {
      throw new Error(
        `${label} failed (${error.killed ? 'timeout or cancellation' : error.message})`,
        { cause: error },
      );
    }
  }
  function clean() {
    guard();
    const mount = stat(join(root, 'volume'));
    if (mount && (!mount.isDirectory() || mount.dev !== stat(root).dev)) {
      log('Leaving the private directory on the runner because the DMG may still be attached');
      return;
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 });
  }
  return {
    ...host,
    root,
    repo,
    windows,
    join,
    home,
    tmp,
    childEnv,
    stat,
    check,
    read,
    ready,
    run,
    clean,
  };
}

function staged(ctx) {
  const { repo, join, read, log, platform, arch, env } = ctx;
  const artifact = (name) => join(repo, 'artifacts', name);
  const sums = read(artifact('SHA256SUMS')).toString().split(/\r?\n/);
  function verified(name, bundle) {
    const file = artifact(name);
    const bytes = read(file);
    const digest = sha256(bytes);
    assert(sums.includes(`${digest}  ${name}`), `Checksum mismatch: ${name}`);
    if (bundle) {
      assert.equal(
        sha256(read(join(repo, 'target/release/bundle', bundle, name))),
        digest,
        `Staged ${name} differs from the built package`,
      );
    }
    log(`${name}: ${bytes.length} bytes, SHA-256 ${digest}`);
    return file;
  }
  const build = JSON.parse(read(verified('build.json')));
  const version = JSON.parse(read(join(repo, 'package.json'))).version;
  assert(
    /^[\w.+-]+$/.test(version) &&
      build.version === version &&
      build.commit === env.GITHUB_SHA &&
      build.platform === platform &&
      build.arch === arch,
    'Staged build does not match the current checkout and host',
  );
  return { version, verified };
}

// Only the ChildProcess returned by our own spawn receives a signal.
async function launch(ctx, executable, probe) {
  const { ready, check, signal, home, childEnv, spawn, log } = ctx;
  ready();
  check(executable);
  signal.throwIfAborted();
  const child = spawn(executable, [], { env: childEnv, cwd: home, stdio: 'ignore' });
  await once(child, 'spawn');
  try {
    assert(Number.isSafeInteger(child.pid) && child.pid > 0, 'Invalid LifeDesk PID');
    const result = JSON.parse(await probe(child.pid));
    assert(
      child.exitCode === null && child.signalCode === null,
      `LifeDesk exited during startup (${child.exitCode ?? child.signalCode})`,
    );
    assert(
      result.pid === child.pid && result.samples >= 3,
      'No native window evidence for this PID',
    );
    if (ctx.windows) {
      assert.equal(result.responding, true, 'Unresponsive main window');
      log(`LifeDesk PID ${child.pid}: installed main window responded on ${result.samples} probes`);
    } else {
      assert(result.width >= 100 && result.height >= 100, 'Invalid on-screen window size');
      log(
        `LifeDesk PID ${child.pid}: on-screen ${result.width}x${result.height} window on ${result.samples} probes`,
      );
    }
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit', { signal: AbortSignal.timeout(10_000) });
      const force = setTimeout(() => child.kill('SIGKILL'), 5_000);
      try {
        child.kill();
        await exited;
      } finally {
        clearTimeout(force);
      }
    }
  }
}

function peMachine(bytes) {
  assert(bytes.length >= 64 && bytes.readUInt16LE() === 0x5a4d, 'Invalid DOS header');
  const offset = bytes.readUInt32LE(0x3c);
  assert(
    offset >= 64 && offset + 6 <= bytes.length && bytes.readUInt32LE(offset) === 0x4550,
    'Invalid PE header',
  );
  return bytes.readUInt16LE(offset + 4);
}

function verifyNsis(ctx, setup, version) {
  const { read, join, repo, log } = ctx;
  const script = read(join(repo, 'target/release/nsis/x64/installer.nsi'))
    .toString()
    .trim()
    .split(/\r?\n/);
  // The default x86 Unicode NSIS stub carries an x64 payload.
  const machine = peMachine(read(setup));
  assert(
    (machine === 0x14c && script.includes('Target x86-unicode')) ||
      (machine === 0x8664 && script.includes('Target amd64-unicode')),
    'Unexpected NSIS wrapper',
  );
  for (const [key, value] of Object.entries({
    ARCH: 'x64',
    PRODUCTNAME: 'LifeDesk',
    MANUFACTURER: 'lifedesk',
    BUNDLEID: 'app.lifedesk.desktop',
    VERSION: version,
    MAINBINARYNAME: 'lifedesk',
    INSTALLMODE: 'currentUser',
    INSTALLWEBVIEW2MODE: 'downloadBootstrapper',
    MINIMUMWEBVIEW2VERSION: '',
  })) {
    assert(script.includes(`!define ${key} "${value}"`), `Unexpected NSIS ${key}`);
  }
  const source = join(repo, 'target/release/lifedesk.exe');
  const definitions = script.filter((line) => /^\s*!define\s+MAINBINARYSRCPATH\b/i.test(line));
  const input = definitions[0]?.match(/^!define MAINBINARYSRCPATH "([^"]+)"$/)?.[1];
  assert(
    definitions.length === 1 &&
      [source, win32.toNamespacedPath(source)].some(
        (path) => path.toLowerCase() === input?.toLowerCase(),
      ) &&
      script.filter((line) => line.trim() === 'File "${MAINBINARYSRCPATH}"').length === 1,
    'Unexpected NSIS main binary input',
  );
  log(`NSIS ${machine === 0x14c ? 'x86' : 'x64'} Unicode, current user, x64 payload expected`);
  return source;
}

// Tauri CLI 2.13.1, tauri-bundler/src/bundle.rs: patch_binary writes the package
// token before makensis reads the file, then bundle_project restores the original.
export function expectedNsisPayload(built) {
  assert.equal(peMachine(built), 0x8664, 'Expected an x64 LifeDesk executable');
  const marker = '__TAURI_BUNDLE_TYPE_VAR_UNK';
  const offset = built.indexOf(marker);
  assert(
    offset >= 0 && built.lastIndexOf(marker) === offset,
    'Expected one original Tauri UNK marker',
  );
  const expected = Buffer.from(built);
  expected.write('NSS', offset + marker.length - 3, 'ascii');
  return { expected, offset };
}

async function windowsInstall(ctx, { version, verified }) {
  const { fs, root, repo, home, join, read, stat, check, run, log } = ctx;
  const name = `LifeDesk_${version}_x64-setup.exe`;
  const stagedInstaller = verified(name, 'nsis');
  const source = verifyNsis(ctx, stagedInstaller, version);
  const installer = join(root, name);
  const built = read(source);
  const originalHash = sha256(built);
  log(`Original x64 build: ${built.length} bytes, SHA-256 ${originalHash}`);
  const { expected, offset } = expectedNsisPayload(built);
  log(
    `Expected NSIS payload (UNK to NSS, marker offset ${offset}): ${expected.length} bytes, SHA-256 ${sha256(expected)}`,
  );
  const target = join(root, '安装 LifeDesk');
  const exe = join(target, 'lifedesk.exe');
  const uninstall = join(target, 'uninstall.exe');
  const note = join(home, '示例笔记.md');
  const content = Buffer.from('# 示例笔记\n\n测试花园有三株月季。\n');
  const ps = (args, cleanup = false) =>
    run(
      'pwsh.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-File',
        join(repo, 'scripts/verify-install-windows.ps1'),
        ...args,
      ],
      { cleanup },
    );
  async function state(cleanup = false, checkAccess = false) {
    const args = checkAccess ? ['State', '-Executable', exe] : ['State'];
    const info = JSON.parse(await ps(args, cleanup));
    assert.equal(
      info.conflict,
      false,
      'Conflicting LifeDesk process, installation or registry entry',
    );
    return info;
  }
  async function owned() {
    ctx.ready();
    check(target, 'directory');
    assert.equal(
      sha256(read(source)),
      originalHash,
      'Original x64 build changed during verification',
    );
    const installed = read(exe);
    log(`Installed x64 image: ${installed.length} bytes, SHA-256 ${sha256(installed)}`);
    if (!installed.equals(expected)) {
      const commonLength = Math.min(expected.length, installed.length);
      let first = 0;
      while (first < commonLength && installed[first] === expected[first]) first++;
      throw new Error(
        `Installed executable differs from the expected NSIS payload at byte ${first}`,
      );
    }
    const info = await state(true, true);
    for (const [key, value] of Object.entries({
      registered: true,
      remembered: true,
      location: target,
      installLocation: `"${target}"`,
      uninstallString: `"${uninstall}"`,
      main: 'lifedesk.exe',
      displayVersion: version,
    })) {
      assert(info[key] === value, `Refusing an unrecognized LifeDesk installation (${key})`);
    }
    const bytes = read(uninstall);
    assert.equal(peMachine(bytes), peMachine(read(installer)), 'Unexpected uninstaller wrapper');
    return sha256(bytes);
  }

  const before = await state();
  log(`WebView2 pv: machine=${before.machine ?? 'absent'}, user=${before.user ?? 'absent'}`);
  assert(
    [before.machine, before.user].some(
      (v) => typeof v === 'string' && /^\d+(\.\d+){3}$/.test(v) && /[1-9]/.test(v),
    ),
    'No registered WebView2 runtime; stopping before the bootstrapper can run',
  );
  assert(
    before.registered === false && before.remembered === false && !stat(target),
    'LifeDesk is already installed or the target is occupied',
  );
  ctx.ready();
  fs.copyFileSync(stagedInstaller, installer, fs.constants.COPYFILE_EXCL);
  assert.equal(sha256(read(installer)), sha256(read(stagedInstaller)), 'Invalid installer copy');
  fs.writeFileSync(note, content, { flag: 'wx' });
  await run(installer, ['/S', '/NS', `/D=${target}`], { timeout: 90_000, nsis: true });
  const fingerprint = await owned();
  log('Installed x64 executable matches the expected NSIS payload byte for byte');
  try {
    await launch(ctx, exe, (pid) => ps(['Window', String(pid), exe]));
  } finally {
    assert.equal(await owned(), fingerprint, 'Uninstaller changed after launch');
    // Run a private copy synchronously so the original can remove itself.
    const copy = join(root, 'uninstall.exe');
    ctx.ready();
    fs.copyFileSync(uninstall, copy, fs.constants.COPYFILE_EXCL);
    assert.equal(sha256(read(copy)), fingerprint, 'Invalid uninstaller copy');
    await run(copy, ['/S', `_?=${target}`], { cleanup: true, timeout: 90_000, nsis: true });
    assert(!stat(target), 'NSIS left the install directory behind');
    assert((await state(true)).registered === false, 'NSIS left the uninstall registration behind');
    assert(read(note).equals(content), 'The synthetic note changed during uninstall');
    log('Uninstalled the temporary copy and verified the separate synthetic note byte for byte');
  }
}

function tree(ctx, dir) {
  const { check, stat, fs, join, read } = ctx;
  check(dir, 'directory');
  return fs
    .readdirSync(dir)
    .sort()
    .map((name) => {
      const file = join(dir, name);
      return [name, stat(file).isDirectory() ? tree(ctx, file) : sha256(read(file))];
    });
}

async function macInstall(ctx, { version, verified }) {
  const { fs, root, repo, join, stat, check, run, log } = ctx;
  const dmg = verified(`LifeDesk_${version}_aarch64.dmg`, 'dmg');
  const zip = verified(`LifeDesk_${version}_aarch64.app.zip`);
  const mount = join(root, 'volume');
  const app = join(root, 'LifeDesk.app');
  const restored = join(root, 'restored', 'LifeDesk.app');
  const binary = (dir) => join(dir, 'Contents/MacOS/lifedesk');
  const mounted = () => {
    const volume = stat(mount);
    return volume && volume.dev !== stat(root).dev;
  };
  log(`macOS ${await run('/usr/bin/sw_vers', ['-productVersion'])} arm64`);
  fs.mkdirSync(mount);
  try {
    await run('/usr/bin/hdiutil', [
      'attach',
      '-readonly',
      '-nobrowse',
      '-noautoopen',
      '-mountpoint',
      mount,
      dmg,
    ]);
    assert(mounted(), 'DMG was not mounted at the private mount point');
    const source = join(mount, 'LifeDesk.app');
    check(source, 'directory');
    await run('/usr/bin/ditto', [source, app]);
    await run('/usr/bin/ditto', ['-x', '-k', zip, join(root, 'restored')]);
    for (const dir of [app, restored]) {
      const size = check(binary(dir)).size;
      fs.accessSync(binary(dir), fs.constants.X_OK);
      await run('/usr/bin/lipo', [binary(dir), '-verify_arch', 'arm64']);
      await run('/usr/bin/codesign', ['--verify', '--strict', dir]);
      log(`Verified arm64 and code signature (${size} bytes, ${dir === app ? 'DMG' : 'ZIP'})`);
    }
    assert.deepEqual(tree(ctx, app), tree(ctx, restored), 'DMG and restored ZIP content differ');
    await launch(ctx, binary(app), (pid) =>
      run(
        '/usr/bin/swift',
        [
          '-module-cache-path',
          join(root, 'modules'),
          join(repo, 'scripts/verify-install-window.swift'),
          String(pid),
        ],
        { timeout: 90_000 },
      ),
    );
  } finally {
    if (mounted()) {
      check(mount, 'directory');
      await run('/usr/bin/hdiutil', ['detach', mount], { cleanup: true });
      assert(!mounted(), 'DMG is still attached');
      log('Detached the private DMG mount');
    }
  }
}

export async function verifyInstall(host) {
  const ctx = sandbox(host);
  try {
    ctx.fs.mkdirSync(ctx.home);
    ctx.fs.mkdirSync(ctx.tmp);
    const assets = staged(ctx);
    await (ctx.windows ? windowsInstall : macInstall)(ctx, assets);
    ctx.signal.throwIfAborted();
  } finally {
    ctx.clean();
  }
  ctx.log('Packaged installation and native window checks passed');
}

if (import.meta.main) {
  const controller = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.once(signal, () => controller.abort(new Error(`Cancelled by ${signal}`)));
  }
  console.log(`${version()} ${process.arch}`);
  await verifyInstall({
    env: process.env,
    platform: process.platform,
    arch: process.arch,
    cwd: process.cwd(),
    signal: controller.signal,
    fs,
    execute: promisify(execFile),
    spawn,
    log: console.log,
  });
}
