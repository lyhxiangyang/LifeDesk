import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { posix, win32 } from 'node:path';
import { test } from 'node:test';
import { expectedNsisPayload, verifyInstall } from './verify-install.mjs';

function pe(machine) {
  const bytes = Buffer.alloc(128);
  bytes.write('MZ');
  bytes.writeUInt32LE(64, 0x3c);
  bytes.write('PE', 64);
  bytes.writeUInt16LE(machine, 68);
  return bytes;
}

function clientImage(type) {
  return Buffer.concat([
    pe(0x8664),
    Buffer.from(`__TAURI_BUNDLE_TYPE_VAR_${type}`),
    Buffer.from([0, 0x80, 0xff]),
  ]);
}

// Everything, including disk, processes, registry, mount devices and cancellation, is simulated.
function fixture(windows = true) {
  const path = windows ? win32 : posix;
  const { join, dirname, basename } = path;
  const drive = windows ? 'D:\\' : '/';
  const cwd = join(drive, 'checkout');
  const temp = join(drive, 'runner temp');
  const root = join(temp, 'lifedesk-install-abc123');
  const target = join(root, '安装 LifeDesk');
  const exe = join(target, 'lifedesk.exe');
  const uninstaller = join(target, 'uninstall.exe');
  const mount = join(root, 'volume');
  const note = join(root, '用户', '示例笔记.md');
  const nsi = join(cwd, 'target/release/nsis/x64/installer.nsi');
  const source = join(cwd, 'target/release/lifedesk.exe');
  const version = '1.2.3';
  const platform = windows ? 'win32' : 'darwin';
  const arch = windows ? 'x64' : 'arm64';
  const commit = 'a'.repeat(40);
  const env = {
    GITHUB_JOB: 'package',
    GITHUB_RUN_ID: '123',
    GITHUB_ACTIONS: 'true',
    GITHUB_SHA: commit,
    GITHUB_WORKSPACE: cwd,
    RUNNER_ENVIRONMENT: 'github-hosted',
    RUNNER_OS: windows ? 'Windows' : 'macOS',
    RUNNER_ARCH: arch.toUpperCase(),
    LIFEDESK_INSTALL_IMAGE: windows ? 'windows-2025' : 'macos-26',
    RUNNER_TEMP: temp,
    LIFEDESK_INSTALL_TEMP: temp,
    LIFEDESK_INSTALL_RUNNER: 'github-hosted',
    UNRELATED: 'not forwarded',
  };

  const files = new Map();
  const directories = new Set([temp]);
  const calls = [];
  const messages = [];
  const abort = new AbortController();
  const client = Object.assign(new EventEmitter(), { pid: 57, exitCode: null, signalCode: null });
  function put(file, data) {
    for (let parent = dirname(file); parent !== drive; parent = dirname(parent)) {
      directories.add(parent);
    }
    files.set(file, Buffer.from(data));
  }
  let sums = '';
  function stage(name, data, folder) {
    put(join(cwd, 'artifacts', name), data);
    if (folder) put(join(cwd, 'target/release/bundle', folder, name), data);
    sums += `${createHash('sha256').update(data).digest('hex')}  ${name}\n`;
  }
  put(join(cwd, 'package.json'), JSON.stringify({ version }));
  stage('build.json', JSON.stringify({ version, platform, arch, commit }));
  if (windows) {
    stage('LifeDesk_1.2.3_x64-setup.exe', pe(0x14c), 'nsis');
    put(source, clientImage('UNK'));
    put(
      nsi,
      [
        '\uFEFFTarget x86-unicode',
        '!define ARCH "x64"',
        '!define PRODUCTNAME "LifeDesk"',
        '!define MANUFACTURER "lifedesk"',
        '!define BUNDLEID "app.lifedesk.desktop"',
        `!define VERSION "${version}"`,
        '!define MAINBINARYNAME "lifedesk"',
        `!define MAINBINARYSRCPATH "${source}"`,
        '  File "${MAINBINARYSRCPATH}"',
        '!define INSTALLMODE "currentUser"',
        '!define INSTALLWEBVIEW2MODE "downloadBootstrapper"',
        '!define MINIMUMWEBVIEW2VERSION ""',
      ].join('\r\n'),
    );
  } else {
    stage('LifeDesk_1.2.3_aarch64.dmg', 'dmg', 'dmg');
    stage('LifeDesk_1.2.3_aarch64.app.zip', 'zip');
  }
  put(join(cwd, 'artifacts/SHA256SUMS'), sums);
  const state = { registered: false, remembered: false, conflict: false, machine: '151.0.1.3' };
  const result = { pid: client.pid, samples: 3, responding: true, width: 1440, height: 900 };
  const mock = {
    state,
    result,
    env,
    client,
    files,
    directories,
    calls,
    messages,
    abort,
    platform,
    arch,
    cwd,
    root,
    target,
    exe,
    uninstaller,
    mount,
    note,
    nsi,
    source,
    join,
    attached: false,
    signal: abort.signal,
    log: (message) => messages.push(message),
    fs: {
      constants: { X_OK: 1, COPYFILE_EXCL: 1 },
      realpathSync: { native: (name) => name },
      mkdtempSync(prefix) {
        assert.equal(`${prefix}abc123`, root);
        directories.add(root);
        return root;
      },
      mkdirSync: (dir) => directories.add(dir),
      lstatSync(file) {
        if (!files.has(file) && !directories.has(file)) return undefined;
        return {
          dev: file === mount && mock.attached ? 2 : 1,
          ino: 42,
          isDirectory: () => directories.has(file),
          isFile: () => files.has(file),
          size: files.get(file)?.length,
        };
      },
      readFileSync: (file) => files.get(file),
      readdirSync: (dir) =>
        [...directories, ...files.keys()].filter((n) => dirname(n) === dir).map((n) => basename(n)),
      writeFileSync(file, bytes, opts) {
        assert.equal(file, note);
        assert.equal(opts.flag, 'wx');
        put(file, bytes);
      },
      copyFileSync(source, to, flag) {
        const name = basename(to);
        assert.equal(source, name === 'uninstall.exe' ? uninstaller : join(cwd, 'artifacts', name));
        assert.equal(dirname(to), root);
        assert.equal(flag, 1);
        put(to, files.get(source));
      },
      accessSync(file, mode) {
        assert(files.has(file));
        assert.equal(mode, 1);
      },
      rmSync(dir) {
        assert.equal(dir, root);
        assert(!mock.attached);
        calls.push('clean');
      },
    },
    spawn(file, args, opts) {
      assert.equal(file, windows ? exe : join(root, 'LifeDesk.app/Contents/MacOS/lifedesk'));
      assert.deepEqual(args, []);
      assert.equal(opts.cwd, join(root, '用户'));
      assert.equal(opts.env.HOME, opts.cwd);
      assert.equal(opts.env.CFFIXED_USER_HOME, opts.cwd);
      assert.equal(opts.env.APPDATA, opts.cwd);
      assert.equal(opts.env.UNRELATED, undefined);
      assert(opts.env.WEBVIEW2_USER_DATA_FOLDER.startsWith(opts.cwd + path.sep));
      calls.push('spawn');
      queueMicrotask(() => client.emit('spawn'));
      return client;
    },
    async execute(file, args, opts) {
      assert.equal(opts.cwd, root);
      assert(opts.timeout > 0 && opts.timeout <= 90_000);
      assert.equal(opts.env.UNRELATED, undefined);
      assert(!opts.shell);
      const name = basename(file);
      let command = name;
      if (name === 'pwsh.exe') command = args[5];
      if (name === 'hdiutil') command = args[0];
      if (name.endsWith('-setup.exe')) command = 'install';
      calls.push(command);
      mock.before?.(command, opts);
      let stdout = '';
      switch (command) {
        case 'State':
          if (state.registered && directories.has(target))
            assert.deepEqual(args.slice(-2), ['-Executable', exe]);
          stdout = JSON.stringify(state);
          break;
        case 'install':
          assert.equal(dirname(file), root);
          assert.deepEqual(args, ['/S', '/NS', `/D=${target}`]);
          assert(opts.windowsVerbatimArguments);
          assert(files.has(note));
          put(exe, clientImage('NSS'));
          put(uninstaller, pe(0x14c));
          Object.assign(state, {
            registered: true,
            remembered: true,
            location: target,
            installLocation: `"${target}"`,
            uninstallString: `"${uninstaller}"`,
            main: 'lifedesk.exe',
            displayVersion: version,
          });
          break;
        case 'Window':
          assert.deepEqual(args.slice(-2), [String(client.pid), exe]);
          stdout = JSON.stringify(result);
          break;
        case 'uninstall.exe':
          assert(opts.windowsVerbatimArguments);
          assert.equal(file, join(root, 'uninstall.exe'));
          assert.deepEqual(args, ['/S', `_?=${target}`]);
          assert.equal(opts.signal, undefined);
          directories.delete(target);
          files.delete(exe);
          files.delete(uninstaller);
          state.registered = false;
          break;
        case 'sw_vers':
          stdout = '26.6';
          break;
        case 'attach':
          assert.deepEqual(args.slice(0, -1), [
            'attach',
            '-readonly',
            '-nobrowse',
            '-noautoopen',
            '-mountpoint',
            mount,
          ]);
          assert(args.at(-1).endsWith('.dmg'));
          mock.attached = true;
          directories.add(join(mount, 'LifeDesk.app'));
          break;
        case 'ditto': {
          const extract = args[0] === '-x';
          if (extract) assert(args[2].endsWith('.app.zip'));
          else assert.equal(args[0], join(mount, 'LifeDesk.app'));
          const app = extract ? join(args.at(-1), 'LifeDesk.app') : args.at(-1);
          put(join(app, 'Contents/MacOS/lifedesk'), 'binary');
          put(join(app, 'Contents/Resources/icon.icns'), 'icon');
          break;
        }
        case 'codesign':
          assert.deepEqual(args.slice(0, 2), ['--verify', '--strict']);
          break;
        case 'lipo':
          assert(files.has(args[0]));
          assert.deepEqual(args.slice(1), ['-verify_arch', 'arm64']);
          break;
        case 'swift':
          assert.equal(args.at(-1), String(client.pid));
          stdout = JSON.stringify(result);
          break;
        case 'detach':
          assert.equal(opts.signal, undefined);
          assert.deepEqual(args, ['detach', mount]);
          mock.attached = false;
          break;
        default:
          assert.fail(`Unexpected system command ${command}`);
      }
      mock.after?.(command);
      return { stdout };
    },
  };
  client.kill = (signal = 'SIGTERM') => {
    calls.push('stop');
    client.signalCode = signal;
    client.emit('exit', null, signal);
    return true;
  };
  return mock;
}

test('requires matching Actions context, hosted runner, image, architecture and temporary directory', async () => {
  for (const override of [
    { GITHUB_ACTIONS: 'false' },
    { GITHUB_JOB: 'desktop' },
    { GITHUB_SHA: '' },
    { GITHUB_RUN_ID: '' },
    { RUNNER_ENVIRONMENT: 'self-hosted' },
    { LIFEDESK_INSTALL_RUNNER: '' },
    { LIFEDESK_INSTALL_IMAGE: 'macos-26' },
    { RUNNER_ARCH: 'ARM64' },
    { RUNNER_OS: 'Linux' },
    { RUNNER_TEMP: 'D:\\elsewhere' },
    { RUNNER_TEMP: 'relative', LIFEDESK_INSTALL_TEMP: 'relative' },
    { RUNNER_TEMP: 'D:\\', LIFEDESK_INSTALL_TEMP: 'D:\\' },
    { GITHUB_WORKSPACE: 'D:\\other' },
  ]) {
    const f = fixture();
    Object.assign(f.env, override);
    await assert.rejects(verifyInstall(f), /host|runner|checkout/);
    assert.deepEqual(f.calls, []);
    assert(!f.directories.has(f.root));
  }
});

test('rejects reused, redirected or replaced temporary roots without deleting them', async () => {
  for (const when of ['fresh', 'create', 'after']) {
    const f = fixture();
    const redirect = () => {
      f.fs.realpathSync.native = (p) => (p === f.root ? f.cwd : p);
    };
    if (when === 'fresh') f.files.set(f.join(f.root, 'existing'), Buffer.from('unexpected'));
    if (when === 'create') redirect();
    if (when === 'after') f.after = redirect;
    await assert.rejects(verifyInstall(f), /ownership|fresh/);
    assert(!f.calls.includes('install') && !f.calls.includes('clean'));
  }
});

test('rejects stale, missing, corrupted or unrelated staged artifacts before system commands', async () => {
  for (const change of [
    (f) => (f.env.GITHUB_SHA = 'b'.repeat(40)),
    (f) => f.files.delete(f.join(f.cwd, 'artifacts/build.json')),
    (f) => f.files.set(f.join(f.cwd, 'artifacts/SHA256SUMS'), Buffer.from('stale')),
    (f) =>
      f.files.set(
        f.join(f.cwd, 'target/release/bundle/nsis/LifeDesk_1.2.3_x64-setup.exe'),
        pe(0x8664),
      ),
  ]) {
    const f = fixture();
    change(f);
    await assert.rejects(verifyInstall(f), /Staged|Missing|Checksum/);
    assert.deepEqual(f.calls, ['clean']);
  }
});

test('Windows installs the x86 wrapper, verifies and probes x64, stops, uninstalls, then checks the note', async () => {
  for (const runtime of [{}, { machine: null, user: '150.0.1.3' }]) {
    const f = fixture();
    Object.assign(f.state, runtime);
    await verifyInstall(f);
    assert.deepEqual(f.calls, [
      'State',
      'install',
      'State',
      'spawn',
      'Window',
      'stop',
      'State',
      'uninstall.exe',
      'State',
      'clean',
    ]);
    assert(f.messages.some((s) => s.includes('synthetic note')));
    const original = createHash('sha256').update(clientImage('UNK')).digest('hex');
    const payload = createHash('sha256').update(clientImage('NSS')).digest('hex');
    assert.equal(f.messages.filter((line) => line.includes(original)).length, 1);
    assert.equal(f.messages.filter((line) => line.includes(payload)).length, 3);
    assert.deepEqual(f.files.get(f.source), clientImage('UNK'));
  }
});

test('the single Tauri bundle marker is updated in an independent buffer', () => {
  const source = clientImage('UNK');
  const { expected, offset } = expectedNsisPayload(source);
  assert.equal(offset, 128);
  assert.deepEqual(expected, clientImage('NSS'));
  assert.deepEqual(source, clientImage('UNK'));
});

test('Windows requires the NSIS recipe to use this build as its only main binary input', async () => {
  const namespaced = fixture();
  const { files, source, nsi } = namespaced;
  files.set(
    nsi,
    Buffer.from(files.get(nsi).toString().replace(source, win32.toNamespacedPath(source))),
  );
  await verifyInstall(namespaced);

  for (const problem of ['missing', 'other', 'duplicate', 'unused', 'repeated', 'version']) {
    const f = fixture();
    let script = f.files.get(f.nsi).toString();
    if (problem === 'missing') script = script.replace('!define MAINBINARYSRCPATH', '; missing');
    if (problem === 'other') script = script.replace(f.source, f.join(f.cwd, 'other/lifedesk.exe'));
    if (problem === 'duplicate') script += `\r\n!define MAINBINARYSRCPATH "${f.source}"`;
    if (problem === 'unused')
      script = script.replace('File "${MAINBINARYSRCPATH}"', 'File "other.exe"');
    if (problem === 'repeated') script += '\r\nFile "${MAINBINARYSRCPATH}"';
    if (problem === 'version') script = script.replace('1.2.3', '1.2.4');
    f.files.set(f.nsi, Buffer.from(script));
    await assert.rejects(verifyInstall(f), /NSIS main binary input|NSIS VERSION/);
    assert.deepEqual(f.calls, ['clean']);
  }
});

test('missing, already patched and ambiguous build markers fail before installation', async () => {
  for (const image of [
    pe(0x8664),
    clientImage('NSS'),
    Buffer.concat([clientImage('UNK'), clientImage('UNK')]),
  ]) {
    const f = fixture();
    f.files.set(f.source, image);
    await assert.rejects(verifyInstall(f), /one original Tauri UNK marker/);
    assert.deepEqual(f.calls, ['clean']);
  }
});

test('both checks reject any other byte or length difference and a changed source', async () => {
  const exact = clientImage('NSS');
  for (const when of ['install', 'Window']) {
    for (const [image, error] of [
      [clientImage('UNK'), /differs .*byte 152/],
      [clientImage('MSI'), /differs .*byte 152/],
      [Buffer.concat([exact, Buffer.of(0)]), /differs .*byte 158/],
      [exact.subarray(0, -1), /differs .*byte 157/],
      [Buffer.concat([exact.subarray(0, -1), Buffer.of(1)]), /differs .*byte 157/],
      [null, /Original x64 build changed/],
    ]) {
      const f = fixture();
      f.after = (step) => {
        if (step !== when) return;
        if (image) f.files.set(f.exe, image);
        else f.files.get(f.source)[123]++;
      };
      await assert.rejects(verifyInstall(f), error);
      assert.equal(f.calls.includes('spawn'), when === 'Window');
      assert(!f.calls.includes('uninstall.exe'));
    }
  }
});

test('post-install registry errors identify the field and a wrong uninstaller machine is rejected', async () => {
  for (const field of [
    'registered',
    'remembered',
    'location',
    'installLocation',
    'uninstallString',
    'main',
    'displayVersion',
    'wrapper',
  ]) {
    const f = fixture();
    f.after = (step) => {
      if (step !== 'install') return;
      if (field === 'wrapper') f.files.set(f.uninstaller, pe(0x8664));
      else f.state[field] = null;
    };
    await assert.rejects(verifyInstall(f), new RegExp(field));
    assert(!f.calls.includes('spawn') && !f.calls.includes('uninstall.exe'));
  }
});

test('unsafe NSIS modes, invalid PE headers and x86 builds fail before installation', async () => {
  for (const value of [
    'perMachine',
    'both',
    'ansi',
    pe(0x14c),
    Buffer.alloc(17),
    Buffer.alloc(128, 1),
  ]) {
    const f = fixture();
    if (typeof value === 'string') {
      const script = f.files.get(f.nsi).toString();
      f.files.set(
        f.nsi,
        Buffer.from(
          value === 'ansi'
            ? script.replace('unicode', 'ansi')
            : script.replace('currentUser', value),
        ),
      );
    } else f.files.set(f.join(f.cwd, 'target/release/lifedesk.exe'), value);
    await assert.rejects(verifyInstall(f), /NSIS|header|x64/);
    assert.deepEqual(f.calls, ['clean']);
  }
});

test('Windows refuses missing WebView2, existing product state, running apps or an occupied target', async () => {
  for (const existing of [
    { machine: null },
    { machine: '0.0.0.0' },
    { machine: 'bad' },
    { machine: ['151.0.1.3'] },
    { remembered: true },
    { registered: true },
    { conflict: true },
    { occupied: true },
  ]) {
    const f = fixture();
    Object.assign(f.state, existing);
    if (existing.occupied) f.after = () => f.directories.add(f.target);
    await assert.rejects(verifyInstall(f), /WebView2|Conflicting|occupied/);
    assert.deepEqual(f.calls, ['State', 'clean']);
  }
});

test('no launch or uninstall is attempted for a partial, redirected or mismatched installation', async () => {
  for (const problem of ['timeout', 'registry', 'missing', 'digest', 'junction']) {
    const f = fixture();
    f.after = (step) => {
      if (step !== 'install') return;
      if (problem === 'timeout') throw Object.assign(new Error(), { killed: true });
      if (problem === 'registry') f.state.uninstallString = '"other.exe"';
      if (problem === 'missing') f.files.delete(f.uninstaller);
      if (problem === 'digest') f.files.get(f.exe)[123]++;
      if (problem === 'junction') f.fs.realpathSync.native = (p) => (p === f.target ? f.cwd : p);
    };
    await assert.rejects(verifyInstall(f), /timeout|unrecognized|Missing|differs/);
    assert(!f.calls.includes('spawn') && !f.calls.includes('uninstall.exe'));
    assert.equal(f.calls.at(-1), 'clean');
  }
});

test('Windows rechecks ownership, uninstaller and processes after the window probe', async () => {
  for (const problem of ['replaced', 'registry', 'process']) {
    const f = fixture();
    f.after = (step) => {
      if (step !== 'Window') return;
      if (problem === 'replaced') f.files.get(f.uninstaller)[121]++;
      if (problem === 'registry') f.state.location = f.cwd;
      if (problem === 'process') f.state.conflict = true;
    };
    await assert.rejects(verifyInstall(f), /changed|unrecognized|Conflicting/);
    assert(f.calls.includes('stop') && !f.calls.includes('uninstall.exe'));
  }
});

test('Windows detects uninstall residue, missing or modified synthetic notes', async () => {
  for (const problem of ['files', 'key', 'note', 'missing']) {
    const f = fixture();
    f.after = (step) => {
      if (step !== 'uninstall.exe') return;
      if (problem === 'files') f.directories.add(f.target);
      if (problem === 'key') f.state.registered = true;
      if (problem === 'note') f.files.set(f.note, Buffer.from('modified'));
      if (problem === 'missing') f.files.delete(f.note);
    };
    await assert.rejects(verifyInstall(f), /NSIS left|synthetic note|Missing/);
    assert.equal(f.calls.at(-1), 'clean');
  }
});

test('a busy image blocks silent uninstall and an uninstall timeout fails the job', async () => {
  for (const busy of [true, false]) {
    const f = fixture();
    f.before = (step) => {
      if (busy && step === 'State' && f.calls.includes('stop')) throw new Error('image busy');
      if (step === 'uninstall.exe') throw Object.assign(new Error(), { killed: true });
    };
    await assert.rejects(verifyInstall(f), busy ? /image busy/ : /uninstall.exe .*timeout/);
    assert.equal(f.calls.includes('uninstall.exe'), !busy);
    assert.equal(f.calls.at(-1), 'clean');
  }
});

test('macOS reads the actual DMG, checks signatures and arm64 on both copies, launches only the DMG copy', async () => {
  const f = fixture(false);
  await verifyInstall(f);
  assert.deepEqual(f.calls, [
    'sw_vers',
    'attach',
    'ditto',
    'ditto',
    'lipo',
    'codesign',
    'lipo',
    'codesign',
    'spawn',
    'swift',
    'stop',
    'detach',
    'clean',
  ]);
});

test('macOS detaches even on partial attach, invalid signature, architecture or differing resources', async () => {
  for (const problem of ['attach', 'lipo', 'codesign', 'content']) {
    const f = fixture(false);
    f.after = (command) => {
      if (command === problem) throw new Error('simulated tool failure');
      if (command === 'codesign' && problem === 'content') {
        f.files.set(
          f.join(f.root, 'restored/LifeDesk.app/Contents/Resources/icon.icns'),
          Buffer.from('changed'),
        );
      }
    };
    await assert.rejects(verifyInstall(f), /simulated tool failure|content differ/);
    assert(!f.calls.includes('spawn'));
    assert.deepEqual(f.calls.slice(-2), ['detach', 'clean']);
  }
});

test('failed detach leaves the owned runner directory intact', async () => {
  const f = fixture(false);
  f.before = (step) => {
    if (step === 'detach') throw new Error('busy');
  };
  await assert.rejects(verifyInstall(f), /detach .*busy/);
  assert(f.attached);
  assert(!f.calls.includes('clean'));
});

test('an unmounted folder cannot supply an app or become a detach target', async () => {
  const f = fixture(false);
  f.after = (step) => {
    if (step === 'attach') f.attached = false;
  };
  await assert.rejects(verifyInstall(f), /not mounted/);
  assert.deepEqual(f.calls, ['sw_vers', 'attach', 'clean']);
});

for (const windows of [true, false]) {
  test(`${windows ? 'Windows' : 'macOS'} rejects wrong PID, insufficient window evidence or early exit and handles cancellation`, async () => {
    for (const problem of ['pid', 'samples', 'unready', 'early', 'cancel', 'timeout', 'spawn']) {
      const f = fixture(windows);
      if (problem === 'pid') f.result.pid++;
      if (problem === 'samples') f.result.samples = 1;
      if (problem === 'unready') Object.assign(f.result, { width: 0, responding: false });
      if (problem === 'spawn')
        f.spawn = () => {
          throw new Error('spawn failed');
        };
      f.before = (command, opts) => {
        if (!['Window', 'swift'].includes(command)) return;
        if (problem === 'early') f.client.exitCode = 1;
        if (problem === 'cancel') {
          f.abort.abort();
          opts.signal.throwIfAborted();
        }
        if (problem === 'timeout') throw Object.assign(new Error(), { killed: true });
      };
      await assert.rejects(verifyInstall(f), /window|startup|aborted|timeout|spawn failed/);
      assert.equal(f.calls.includes('stop'), !['early', 'spawn'].includes(problem));
      assert(f.calls.includes(windows ? 'uninstall.exe' : 'detach'));
      assert.equal(f.calls.at(-1), 'clean');
    }
  });
}
