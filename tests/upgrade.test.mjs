import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  UPGRADE_MIN_FREE_BYTES, freeBytes, isManaged, lowDisk, managedToolDir, omnigentDrift, pendingUpgrade, toolInUse,
} from '../src/upgrade.mjs';

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-upgrade-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const managed = (state, version) => ({ available: true, path: path.join(state, 'bin', 'omnigent'), ...(version ? { version } : {}) });

test('only an Omnigent under the plugin state directory is the plugin\'s to replace', () => {
  const state = '/data/omnigent-plugin';
  assert.equal(isManaged(managed(state), state), true);
  assert.equal(isManaged({ path: '/usr/local/bin/omnigent' }, state), false);
  assert.equal(isManaged({ path: '/data/omnigent-plugin-evil/bin/omnigent' }, state), false);
  assert.equal(isManaged({ path: '/data/omnigent-plugin/../x/omnigent' }, state), false);
  assert.equal(isManaged({ path: state }, state), false);
  assert.equal(isManaged(null, state), false);
  assert.equal(isManaged({}, state), false);
  assert.equal(managedToolDir(state), '/data/omnigent-plugin/uv/tools/omnigent');
});

test('drift is a different MAJOR.MINOR.PATCH of the managed Omnigent; the direction is reported', () => {
  const state = '/data/omnigent-plugin';
  assert.deepEqual(omnigentDrift(managed(state, '0.16.0'), state, '0.23.0'), { from: '0.16.0', to: '0.23.0', newer: false });
  assert.deepEqual(omnigentDrift(managed(state, '0.26.1'), state, '0.23.0'), { from: '0.26.1', to: '0.23.0', newer: true });
  assert.deepEqual(omnigentDrift(managed(state, '0.23.1'), state, '0.23.0'), { from: '0.23.1', to: '0.23.0', newer: true });
  assert.deepEqual(omnigentDrift(managed(state, '0.9.0'), state, '0.23.0'), { from: '0.9.0', to: '0.23.0', newer: false }, 'numeric, not text, order');
  assert.equal(omnigentDrift(managed(state, '0.23.0'), state, '0.23.0'), null);
  assert.equal(omnigentDrift(managed(state, '0.23.0'), state, '0.23.0-rc.1'), null, 'a pre-release suffix is not compared');
  assert.equal(omnigentDrift(managed(state), state, '0.23.0'), null, 'an unreadable version is not a reason to reinstall');
  assert.equal(omnigentDrift(managed(state, 'garbage'), state, '0.23.0'), null);
  assert.equal(omnigentDrift({ available: false, path: null }, state, '0.23.0'), null);
  assert.equal(omnigentDrift({ available: true, path: '/usr/local/bin/omnigent', version: '0.16.0' }, state, '0.23.0'), null);
});

test('status and doctor get a notice only for the same drift the installer acts on', () => {
  const state = '/data/omnigent-plugin';
  assert.deepEqual(pendingUpgrade({ omnigent: managed(state, '0.16.0') }, state, '0.23.0'),
    { from: '0.16.0', to: '0.23.0', newer: false, code: 'OMNIGENT_UPGRADE_PENDING' });
  assert.equal(pendingUpgrade({ omnigent: managed(state, '0.23.0') }, state, '0.23.0'), null);
  assert.equal(pendingUpgrade({}, state, '0.23.0'), null);
  assert.equal(pendingUpgrade(undefined, state, '0.23.0'), null);
});

test('free space is read for an unprivileged writer from the nearest existing directory', t => {
  const root = scratch(t);
  const seen = [];
  const statfs = directory => {
    seen.push(directory);
    if (directory !== root) { const error = new Error('missing'); error.code = 'ENOENT'; throw error; }
    return { bavail: 3n, bsize: 4096n };
  };
  assert.equal(freeBytes(path.join(root, 'a', 'b'), statfs), 3 * 4096);
  assert.deepEqual(seen, [path.join(root, 'a', 'b'), path.join(root, 'a'), root]);
  assert.equal(freeBytes(root, () => { const error = new Error('denied'); error.code = 'EACCES'; throw error; }), null);
  assert.equal(freeBytes('/', () => { const error = new Error('missing'); error.code = 'ENOENT'; throw error; }), null, 'stops at the root');
  assert.ok(freeBytes(root) > 0, 'the real file system answers');
});

test('only a known shortage counts as low disk', t => {
  const root = scratch(t);
  const info = bytes => () => ({ bavail: bytes, bsize: 1 });
  assert.equal(lowDisk(root, { statfs: info(UPGRADE_MIN_FREE_BYTES - 1) }), true);
  assert.equal(lowDisk(root, { statfs: info(UPGRADE_MIN_FREE_BYTES) }), false);
  assert.equal(lowDisk(root, { statfs: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } }), false, 'unknown free space does not block');
  assert.equal(lowDisk(root, { minimum: 10, statfs: info(9) }), true);
});

function fakeProc(root, entries) {
  const proc = path.join(root, 'proc');
  fs.mkdirSync(proc);
  for (const [pid, argv] of Object.entries(entries)) {
    fs.mkdirSync(path.join(proc, pid));
    fs.writeFileSync(path.join(proc, pid, 'cmdline'), argv.length ? `${argv.join('\0')}\0` : '');
  }
  fs.mkdirSync(path.join(proc, 'self'));
  fs.writeFileSync(path.join(proc, 'cpuinfo'), 'x');
  return proc;
}

test('a host, a runner or a user command that runs from the tool directory holds it in use', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const python = path.join(tool, 'bin', 'python');
  for (const argv of [
    [python, '-I', '-B', path.join(tool, 'bin', 'omnigent'), 'host', '--no-open'],
    [python, '-m', 'omnigent.native.claude_runner'],
    [path.join(tool, 'bin', 'omnigent'), 'sessions'],
  ]) {
    const procRoot = fakeProc(fs.mkdtempSync(path.join(root, 'p-')), { 1: ['/sbin/init'], 77: argv, 78: [] });
    assert.deepEqual(await toolInUse(tool, { procRoot }), { inUse: true, known: true }, argv.join(' '));
  }
});

test('other processes, kernel threads, look-alike paths and the caller itself do not hold it', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const procRoot = fakeProc(root, {
    1: ['/sbin/init'], 2: [],
    100: ['/usr/bin/python3', path.join(tool, 'bin', 'omnigent')],
    101: [path.join(root, 'state', 'uv', 'tools', 'omnigent-other', 'bin', 'python'), 'x'],
    102: [path.join(root, 'state', 'uv', 'tools', 'omnigent') + 'x'],
    ...{ [process.pid]: [path.join(tool, 'bin', 'python'), 'this process is skipped'] },
  });
  assert.deepEqual(await toolInUse(tool, { procRoot }), { inUse: false, known: true });
  assert.deepEqual(await toolInUse(path.join(root, 'nothing-installed'), { procRoot }), { inUse: false, known: true });
});

test('the plugin\'s own short helpers do not block a replacement, a host started by one does', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const python = path.join(tool, 'bin', 'python');
  const helpers = fakeProc(fs.mkdtempSync(path.join(root, 'p-')), {
    5: [python, '-I', '-B', '/pkg/pi-omnigent-plugin/src/omnigent.py'],
    6: [python, '-I', '-B', '/pkg/pi-omnigent-plugin/src/maintenance_preservation.py', '--apply'],
  });
  assert.deepEqual(await toolInUse(tool, { procRoot: helpers }), { inUse: false, known: true });
  const host = fakeProc(fs.mkdtempSync(path.join(root, 'p-')), {
    5: [python, '-I', '-B', '/pkg/pi-omnigent-plugin/src/omnigent.py'],
    9: [python, '-I', '-B', path.join(tool, 'bin', 'omnigent'), 'host'],
  });
  assert.deepEqual(await toolInUse(tool, { procRoot: host }), { inUse: true, known: true });
});

test('a process started through the real path of a linked state directory is found too', async t => {
  const root = scratch(t), real = path.join(root, 'real');
  fs.mkdirSync(path.join(real, 'uv', 'tools', 'omnigent'), { recursive: true });
  fs.symlinkSync(real, path.join(root, 'link'));
  const viaLink = path.join(root, 'link', 'uv', 'tools', 'omnigent');
  const procRoot = fakeProc(root, { 40: [path.join(real, 'uv', 'tools', 'omnigent', 'bin', 'python'), 'host'] });
  assert.deepEqual(await toolInUse(viaLink, { procRoot }), { inUse: true, known: true });
});

test('without /proc it asks pgrep and ps, and an answer it cannot get counts as in use', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const none = path.join(root, 'no-proc');
  const python = path.join(tool, 'bin', 'python');
  const calls = [];
  const answers = table => async (command, args) => { calls.push([command, ...args]); return table[command] ?? { code: 127 }; };

  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: answers({ pgrep: { code: 1, stdout: '' } }) }), { inUse: false, known: true });
  assert.equal(calls[0][0], 'pgrep');
  assert.equal(calls[0][1], '-f');
  assert.ok(new RegExp(calls[0][3]).test(`${python} -I host`), 'the pattern anchors on the tool directory');
  assert.ok(!new RegExp(calls[0][3]).test(`/usr/bin/python3 ${tool}/bin/omnigent`), 'a tool path later in the line does not match');

  const running = answers({ pgrep: { code: 0, stdout: '300\n' }, ps: { code: 0, stdout: `  300 ${python} -I -B ${tool}/bin/omnigent host\n` } });
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: running }), { inUse: true, known: true });
  const helperOnly = answers({ pgrep: { code: 0, stdout: '301\n' }, ps: { code: 0, stdout: `  301 ${python} -I -B /pkg/src/omnigent.py\n` } });
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: helperOnly }), { inUse: false, known: true });

  assert.deepEqual(await toolInUse(tool, { procRoot: none }), { inUse: true, known: false }, 'no /proc and no way to ask');
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: answers({}) }), { inUse: true, known: false }, 'pgrep missing');
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: async () => { throw new Error('boom'); } }), { inUse: true, known: false });
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: answers({ pgrep: { code: 0, stdout: '300' }, ps: { code: 1 } }) }), { inUse: true, known: false });
});

test('the real process table of this machine is readable and shows no process from a fresh directory', async t => {
  const root = scratch(t);
  assert.deepEqual(await toolInUse(path.join(root, 'uv', 'tools', 'omnigent')), { inUse: false, known: true });
});
