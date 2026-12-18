import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  ENV_ESTIMATE_BYTES, SETTLE_MS, UPGRADE_MIN_FREE_BYTES, copyVersion, freeBytes, inspectToolDir, isManaged, lowDisk, managedDamage, managedToolDir, omnigentDrift,
  pendingUpgrade, readReceipt, replacementDisk, replacementShortage, sameRelease, settleToolIdle, survivesHostStop, toolInUse,
} from '../src/upgrade.mjs';
import { runCommand } from '../src/installer.mjs';
import { NEW, OLD, installEnv, toolDir } from './helpers/fake-world.mjs';
import { hasProc, startUnreaped, stateOf, until } from './helpers/unreaped.mjs';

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

test('the floor is 1 GiB, spelled out, and the boundary is exact', t => {
  // A number that is changed by accident (a shifted exponent, another unit) must fail here, not on a user's disk.
  assert.equal(UPGRADE_MIN_FREE_BYTES, 1024 ** 3);
  assert.equal(UPGRADE_MIN_FREE_BYTES, 1_073_741_824);
  const root = scratch(t), info = bytes => () => ({ bavail: bytes, bsize: 1 });
  assert.equal(lowDisk(root, { statfs: info(1_073_741_823) }), true, '1 GiB less 1 byte is low');
  assert.equal(lowDisk(root, { statfs: info(1_073_741_824) }), false, '1 GiB exactly is enough');
  assert.equal(lowDisk(root, { statfs: info(1_073_741_825) }), false);
  // blocks, not bytes: free space is available blocks times the block size
  assert.equal(lowDisk(root, { statfs: () => ({ bavail: 262_143n, bsize: 4096n }) }), true);
  assert.equal(lowDisk(root, { statfs: () => ({ bavail: 262_144n, bsize: 4096n }) }), false);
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
  for (const [argv, expected] of [
    [[python, '-I', '-B', path.join(tool, 'bin', 'omnigent'), 'host', '--no-open'], { pid: 77, program: 'bin/python', host: true }],
    [[python, '-m', 'omnigent.native.claude_runner'], { pid: 77, program: 'bin/python' }],
    [[path.join(tool, 'bin', 'omnigent'), 'sessions'], { pid: 77, program: 'bin/omnigent' }],
  ]) {
    const procRoot = fakeProc(fs.mkdtempSync(path.join(root, 'p-')), { 1: ['/sbin/init'], 77: argv, 78: [] });
    assert.deepEqual(await toolInUse(tool, { procRoot }), { inUse: true, known: true, blockers: [expected], blockerCount: 1 }, argv.join(' '));
  }
});

test('what blocks is named by pid and program only: no arguments, no environment, at most eight, all counted', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const python = path.join(tool, 'bin', 'python');
  const table = { 1: ['/sbin/init'] };
  for (let pid = 200; pid < 212; pid++) table[pid] = [python, '-m', 'omnigent.runner._entry', '--token=hunter2', `--workspace=/home/someone/${pid}`];
  const result = await toolInUse(tool, { procRoot: fakeProc(root, table) });
  assert.equal(result.inUse, true);
  assert.equal(result.blockerCount, 12);
  assert.deepEqual(result.blockers.map(item => item.pid), [200, 201, 202, 203, 204, 205, 206, 207]);
  assert.deepEqual(result.blockers[0], { pid: 200, program: 'bin/python' });
  assert.ok(!JSON.stringify(result).includes('hunter2') && !JSON.stringify(result).includes('someone'), 'the command line never leaves the scan');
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
  assert.deepEqual(await toolInUse(tool, { procRoot: host }), { inUse: true, known: true, blockers: [{ pid: 9, program: 'bin/python', host: true }], blockerCount: 1 });
});

test('a process started through the real path of a linked state directory is found too', async t => {
  const root = scratch(t), real = path.join(root, 'real');
  fs.mkdirSync(path.join(real, 'uv', 'tools', 'omnigent'), { recursive: true });
  fs.symlinkSync(real, path.join(root, 'link'));
  const viaLink = path.join(root, 'link', 'uv', 'tools', 'omnigent');
  const procRoot = fakeProc(root, { 40: [path.join(real, 'uv', 'tools', 'omnigent', 'bin', 'python'), 'host'] });
  assert.deepEqual(await toolInUse(viaLink, { procRoot }), { inUse: true, known: true, blockers: [{ pid: 40, program: 'bin/python' }], blockerCount: 1 });
});

// ---- no /proc (macOS): the process list is read from ps and compared on the whole command line --------------

const PS = ['-axww', '-o', 'pid=,command='];
// A `ps` that answers the way the real one does, one "<pid> <command>" line per process, and records how it was asked.
function psListing(table, asked = []) {
  return async (command, args, options) => {
    asked.push({ command, args, options });
    assert.equal(command, 'ps', 'the process list is the only thing asked for: no pgrep, no pattern');
    assert.deepEqual(args, PS);
    return { code: 0, stdout: table.map(([pid, line]) => `${String(pid).padStart(5)} ${line}\n`).join('') };
  };
}

test('without /proc the process list comes from ps, and a command counts when its whole line starts with the tool directory', async t => {
  const root = scratch(t), none = path.join(root, 'no-proc');
  // A directory that a pattern would read (spaces, brackets, parentheses, plus signs, dots) and that has spaces in it.
  const state = path.join(root, 'My State (x+y) [1].2');
  const tool = path.join(state, 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const asked = [];
  const table = [
    [1, '/sbin/launchd'],
    [300, `${python} -I -B ${tool}/bin/omnigent host --no-open --server http://127.0.0.1:1 --token=hunter2`],
    [301, `${python} -m omnigent.native.claude_runner --workspace=/Users/someone/work`],
    [302, `${tool}/bin/omnigent sessions list`],
    [303, `${python} -I -B /Users/First Last/Library/pi-agent/src/omnigent.py`],   // the plugin's helper, from a path with a space
    [304, `/usr/bin/python3 ${tool}/bin/omnigent host`],                        // argv[0] is not under the tool, but this Python runs the tool's own script: a user of it (a framework build on macOS shows itself so)
    [308, `/usr/bin/python3 /somewhere/else.py ${tool}/bin/omnigent host`],     // the tool's path only as a later argument: not the program
    [305, `${tool}2/bin/python x`],                                              // a sibling that starts with the same text
    [306, `/usr/bin/grep -r ${tool}/bin/python .`],                              // names the tool, does not run from it
    [307, `${path.join(state, 'uv', 'tools', 'omnigent-other')}/bin/python`],
    [process.pid, `${python} the checking process is skipped`],
  ];
  const result = await toolInUse(tool, { procRoot: none, run: psListing(table, asked) });
  assert.deepEqual(result, { inUse: true, known: true, blockers: [
    { pid: 300, program: 'bin/python', host: true }, { pid: 301, program: 'bin/python' }, { pid: 302, program: 'bin/omnigent' },
    { pid: 304, program: 'bin/omnigent', host: true }], blockerCount: 4 });
  assert.ok(!JSON.stringify(result).includes('hunter2') && !JSON.stringify(result).includes('someone'), 'the command line never leaves the scan');
  assert.equal(asked.length, 1, 'one listing, not one question per process');
  assert.ok(asked[0].options.maxOutputChars >= 1024 ** 2, 'the whole table is asked for, not the 64 KiB a command is normally kept to');

  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: psListing(table.filter(([pid]) => pid >= 305 && pid !== process.pid)) }), { inUse: false, known: true });
  assert.deepEqual(await toolInUse(path.join(root, 'nothing-installed'), { procRoot: none, run: psListing(table) }), { inUse: false, known: true });
});

test('without /proc a process started through the real path of a linked state directory is found, and the host is told by its own script', async t => {
  const root = scratch(t), real = path.join(root, 'real dir');
  fs.mkdirSync(path.join(real, 'uv', 'tools', 'omnigent'), { recursive: true });
  fs.symlinkSync(real, path.join(root, 'link dir'));
  const viaLink = path.join(root, 'link dir', 'uv', 'tools', 'omnigent'), realTool = path.join(real, 'uv', 'tools', 'omnigent');
  const table = [[1, '/sbin/launchd'], [40, `${realTool}/bin/python -I -B ${viaLink}/bin/omnigent host`], [41, `${viaLink}/bin/python -c pass`]];
  assert.deepEqual(await toolInUse(viaLink, { procRoot: path.join(root, 'no-proc'), run: psListing(table) }), { inUse: true, known: true, blockers: [
    { pid: 40, program: 'bin/python', host: true }, { pid: 41, program: 'bin/python' }], blockerCount: 2 });
});

// The interpreters a Mac runs the plugin's host with are not the tool's own Python: a framework build (python.org, Homebrew, the
// Xcode tools) starts again as Python.app/Contents/MacOS/Python, so the first word of the ps line is outside the tool directory
// and the script that is run is the second. None of these lines was read on a real Mac: they are the spellings the Python
// documentation and the kit's own host start produce (`<python> -I -B <console script> host ...`).
const FRAMEWORK = '/Library/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python';
const HOMEBREW = '/opt/homebrew/Cellar/python@3.12/3.12.7_1/Frameworks/Python.framework/Versions/3.12/Resources/Python.app/Contents/MacOS/Python';
const XCODE = '/Library/Developer/CommandLineTools/Library/Frameworks/Python3.framework/Versions/3.9/Resources/Python.app/Contents/MacOS/Python';

test('without /proc a Python that is not the tool\'s own counts when the script it runs is under the tool directory: framework, Homebrew and uv-managed interpreters', async t => {
  const root = scratch(t), none = path.join(root, 'no-proc'), state = path.join(root, 'state');
  const tool = path.join(state, 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent');
  const managed = path.join(state, 'python', 'cpython-3.12.7-macos-aarch64-none', 'bin', 'python3.12');
  const table = [
    [1, '/sbin/launchd'],
    // how the plugin starts its host: the console script, with the interpreter's options in front of it
    [400, `${FRAMEWORK} -I -B ${launcher} host --server http://127.0.0.1:1 --non-interactive --no-open`],
    [401, `${HOMEBREW} -I -B ${launcher} host --no-open --token=hunter2`],
    [402, `${XCODE} ${launcher} sessions list`],
    [403, `${managed} -I -B ${launcher} host`],
    [404, `/usr/local/bin/python3.12 -W ignore -X dev -Wd ${launcher} host`],  // options that take the next word as their value
    [405, `${FRAMEWORK} -u -- ${launcher} host`],                              // the end of the options
    [406, `/opt/homebrew/bin/python3 ${path.join(tool, 'lib', 'python3.12', 'site-packages', 'omnigent', 'runner.py')} --workspace=/Users/someone/work`],
  ];
  const result = await toolInUse(tool, { procRoot: none, run: psListing(table) });
  assert.deepEqual(result, { inUse: true, known: true, blockers: [
    { pid: 400, program: 'bin/omnigent', host: true }, { pid: 401, program: 'bin/omnigent', host: true }, { pid: 402, program: 'bin/omnigent' },
    { pid: 403, program: 'bin/omnigent', host: true }, { pid: 404, program: 'bin/omnigent', host: true }, { pid: 405, program: 'bin/omnigent', host: true },
    { pid: 406, program: 'lib/python3.12/site-packages/omnigent/runner.py' }], blockerCount: 7 });
  assert.ok(!JSON.stringify(result).includes('hunter2') && !JSON.stringify(result).includes('someone'), 'the command line never leaves the scan');
  // The tool's own interpreter keeps being told by argv[0], as before: the program is the interpreter, not the script.
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: psListing([[1, '/sbin/launchd'], [500, `${path.join(tool, 'bin', 'python')} -I -B ${launcher} host`]]) }),
    { inUse: true, known: true, blockers: [{ pid: 500, program: 'bin/python', host: true }], blockerCount: 1 });
});

test('without /proc a tool path that is only an argument, or a line that is not a Python running a script of the tool, does not count', async t => {
  const root = scratch(t), none = path.join(root, 'no-proc'), state = path.join(root, 'state');
  const tool = path.join(state, 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent');
  const table = [
    [1, '/sbin/launchd'],
    [600, `${FRAMEWORK} /elsewhere/script.py ${launcher} host`],              // the script is another one: the tool's path is an argument
    [601, `${FRAMEWORK} -m pip install -r ${tool}/requirements.txt`],         // a module, not a script
    [602, `${FRAMEWORK} -c print(1) ${launcher}`],                            // a command
    [603, `${FRAMEWORK} -Ic print(1) ${launcher}`],                           // a command behind a group of flags
    [604, `${FRAMEWORK} - ${launcher}`],                                      // standard input
    [605, `${FRAMEWORK} -W ${launcher}`],                                     // the value of -W, nothing after it
    [606, `${FRAMEWORK}`],                                                    // no program at all
    [607, `${FRAMEWORK} bin/omnigent host`],                                  // a relative path cannot be placed
    [608, `${FRAMEWORK} ${tool}2/bin/omnigent host`],                         // a sibling that starts with the same text
    [609, `${FRAMEWORK} -I -B /pkg/pi-omnigent-plugin/src/omnigent.py`],      // the plugin's own helper, run by a Python outside the tool
    [610, `/usr/bin/vim ${launcher}`],
    [611, `/usr/bin/grep -r ${tool}/bin/python .`],
    [612, `/usr/bin/pythonista ${launcher} host`],                            // not a Python interpreter's name
    [613, `/Applications/Python Tools/Python ${launcher} host`],              // a path with spaces outside the state directory: cannot be told, and says nothing about the tool
  ];
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: psListing(table) }), { inUse: false, known: true });
});

test('without /proc a Python that runs the launcher through a link of the state directory counts, and a link that leads elsewhere does not', async t => {
  const root = scratch(t), none = path.join(root, 'no-proc'), state = path.join(root, 'state');
  const tool = path.join(state, 'uv', 'tools', 'omnigent');
  fs.mkdirSync(path.join(tool, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(state, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(tool, 'bin', 'omnigent'), '#!/bin/sh\n');
  fs.symlinkSync(path.join(tool, 'bin', 'omnigent'), path.join(state, 'bin', 'omnigent'));
  fs.symlinkSync('/usr/bin/true', path.join(state, 'bin', 'elsewhere'));
  // `omnigent chat` typed in a terminal: the shell passes the path the launcher was found at, and the shebang names the interpreter
  const table = [[1, '/sbin/launchd'], [700, `${FRAMEWORK} ${state}/bin/omnigent chat`], [701, `${FRAMEWORK} ${state}/bin/elsewhere chat`], [702, `${FRAMEWORK} ${state}/bin/missing chat`]];
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: psListing(table) }), { inUse: true, known: true, blockers: [{ pid: 700, program: 'bin/omnigent' }], blockerCount: 1 });
});

test('without /proc a state directory with a space in it does not hide a Python that lives in it, or the launcher links', async t => {
  const root = scratch(t), none = path.join(root, 'no-proc'), state = path.join(root, 'Mary Ann', 'state');
  const tool = path.join(state, 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent');
  const managed = path.join(state, 'python', 'cpython-3.12.7-macos-aarch64-none', 'bin', 'python3.12');
  fs.mkdirSync(path.join(tool, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(state, 'bin'), { recursive: true });
  fs.writeFileSync(launcher, '#!/bin/sh\n');
  fs.symlinkSync(launcher, path.join(state, 'bin', 'omnigent'));
  const table = [[1, '/sbin/launchd'], [800, `${managed} -I -B ${launcher} host --no-open`], [801, `${FRAMEWORK} ${state}/bin/omnigent chat`], [802, `${FRAMEWORK} -I -B ${state}/bin/other chat`]];
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: psListing(table) }), { inUse: true, known: true, blockers: [
    { pid: 800, program: 'bin/omnigent', host: true }, { pid: 801, program: 'bin/omnigent' }], blockerCount: 2 });
});

test('the /proc scan is as it was: it reads the first word of the command line only, so a Python outside the tool that runs its script is not counted there', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const procRoot = fakeProc(root, { 1: ['/sbin/init'], 100: [FRAMEWORK, '-I', '-B', path.join(tool, 'bin', 'omnigent'), 'host'] });
  assert.deepEqual(await toolInUse(tool, { procRoot }), { inUse: false, known: true });
});

test('stopping a host that a framework Python runs ends its runners; a person\'s own command, run by the same kind of Python, stays', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const commands = [[1, '/sbin/launchd'], [100, `${FRAMEWORK} -I -B ${launcher} host --no-open`], [101, `${python} -m omnigent.runner._entry`],
    [200, `${FRAMEWORK} ${launcher} sessions list`]];
  const run = async (command, args, options) => {
    if (args.join(' ') === PS.join(' ')) return psListing(commands)(command, args, options);
    return { code: 0, stdout: '  100     1\n  101   100\n  200    77\n' };
  };
  assert.deepEqual(await survivesHostStop(tool, { procRoot: path.join(root, 'no-proc'), run, hostPids: [100] }),
    { inUse: true, known: true, blockers: [{ pid: 200, program: 'bin/omnigent' }], blockerCount: 1 });
  assert.deepEqual(await survivesHostStop(tool, { procRoot: path.join(root, 'no-proc'), run: async (command, args, options) => args.join(' ') === PS.join(' ')
    ? psListing(commands.slice(0, 3))(command, args, options) : run(command, args, options), hostPids: [100] }), { inUse: false, known: true });
});

test('without /proc a process list that cannot be trusted counts as in use', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), none = path.join(root, 'no-proc');
  const answer = value => async () => value;
  const one = '    1 /sbin/launchd\n';
  const wide = `    1 ${'x'.repeat(65_536 - 7)}\n`;
  assert.equal(wide.length, 65_536);
  for (const [what, run] of [
    ['no way to ask', undefined],
    ['ps is not installed', answer({ code: null, error: 'ENOENT', stdout: '', stderr: '' })],
    ['ps throws', async () => { throw new Error('boom'); }],
    ['ps fails', answer({ code: 1, stdout: one })],
    ['ps was ended by a signal', answer({ code: null, signal: 'SIGTERM', stdout: one })],
    ['ps timed out', answer({ code: null, error: 'TIMEOUT', stdout: one })],
    ['the output was cut short', answer({ code: 0, truncated: true, stdout: one })],
    ['a wrapper kept only what a command\'s output is kept to by default', answer({ code: 0, stdout: wide })],
    ['an empty list', answer({ code: 0, stdout: '' })],
    ['a list without one process line', answer({ code: 0, stdout: 'usage: ps [-AaCcEefhjlMmrSTvwXx]\n' })],
    ['an answer that is not text', answer(null)],
  ]) assert.deepEqual(await toolInUse(tool, { procRoot: none, run }), { inUse: true, known: false }, what);
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: answer({ code: 0, stdout: one }) }), { inUse: false, known: true }, 'control: a plain list is an answer');
});

test('the pgrep of this machine rejects the pattern the earlier scan built, which is why the scan reads ps itself', t => {
  const pattern = `^(?:${['/a/uv/tools/omnigent/', '/b/uv/tools/omnigent/'].join('|')})`;
  const pgrep = spawnSync('pgrep', ['-f', '--', pattern], { encoding: 'utf8' });
  if (pgrep.error) return t.skip('no pgrep here');
  const grep = spawnSync('grep', ['-E', '--', pattern], { input: '/a/uv/tools/omnigent/bin/python\n', encoding: 'utf8' });
  t.diagnostic(`pgrep exit ${pgrep.status}, grep -E exit ${grep.status ?? 'none'}: ${String(pgrep.stderr).trim().slice(0, 120)}`);
  if (pgrep.status !== 2) return t.skip(`this pgrep takes the pattern (exit ${pgrep.status})`);
  assert.equal(pgrep.stdout, '', 'an error, not an empty answer: the old scan could only ever end in "cannot tell"');
});

const hasBash = fs.existsSync('/bin/bash') && !spawnSync('ps', ['-p', String(process.pid), '-o', 'pid='], { stdio: 'ignore' }).error;
test('with the real ps a process that runs from a tool directory with spaces is found, though the list is far longer than a command\'s default output', { skip: !hasBash && 'needs bash and ps' }, async t => {
  const root = scratch(t), none = path.join(root, 'no-proc');
  const tool = path.join(root, 'A State (x+y)', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const started = [];
  t.after(() => { for (const child of started) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } } });
  const real = (args = PS) => runCommand('ps', args, { maxOutputChars: 16 * 1024 ** 2 });
  const listed = async pid => (await runCommand('ps', ['-o', 'pid=', '-p', String(pid)])).code === 0;
  // A command line that alone fills more than 64 KiB, started first so that the table lists it before the tool's user.
  const wide = spawn('/bin/bash', ['-c', `exec -a "$(head -c 70000 /dev/zero | tr '\\0' x)" sleep 100`], { stdio: 'ignore' });
  started.push(wide);
  await until(() => listed(wide.pid), 'the long command line to be listed');
  const user = spawn('/bin/bash', ['-c', `echo up; exec -a '${python} -I -B ${tool}/bin/omnigent host' sleep 100`], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(user);
  await until(async () => (await real()).stdout.includes(`${python} -I -B ${tool}/bin/omnigent host`), 'the user of the tool to be listed');
  if (user.pid < wide.pid) return t.skip('process numbers wrapped around between the two starts');
  assert.ok((await real()).stdout.length > 65_536, 'control: the table is longer than what a command\'s output is normally kept to');
  assert.equal((await runCommand('ps', PS)).truncated, true, 'control: with the default limit the same answer is cut off before the tool\'s user');
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: runCommand }), { inUse: true, known: true, blockers: [{ pid: user.pid, program: 'bin/python', host: true }], blockerCount: 1 });
  user.kill('SIGKILL');
  await new Promise(resolve => user.once('exit', resolve));
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: runCommand }), { inUse: false, known: true }, 'a process that ended is not in the list');
});

test('with the real ps a framework-style Python that runs the launcher of the tool holds it in use, and one that runs something else does not', { skip: !hasBash && 'needs bash and ps' }, async t => {
  const root = scratch(t), none = path.join(root, 'no-proc');
  const tool = path.join(root, 'A State', 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent');
  const framework = path.join(root, 'Library', 'Frameworks', 'Python.framework', 'Versions', '3.12', 'Resources', 'Python.app', 'Contents', 'MacOS', 'Python');
  const started = [];
  t.after(() => { for (const child of started) { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } } });
  const real = () => runCommand('ps', PS, { maxOutputChars: 16 * 1024 ** 2 });
  // what ps shows for a framework build on a Mac: the interpreter outside the tool first, then its options, then the console script of the tool
  const line = `${framework} -I -B ${launcher} host --no-open`;
  const host = spawn('/bin/bash', ['-c', `echo up; exec -a '${line}' sleep 100`], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(host);
  // and one that is only about the tool: another script, the tool's path as an argument
  const other = spawn('/bin/bash', ['-c', `echo up; exec -a '${framework} /elsewhere/script.py ${launcher} host' sleep 100`], { stdio: ['ignore', 'pipe', 'ignore'] });
  started.push(other);
  await until(async () => { const table = (await real()).stdout; return table.includes(`${line} 100`) && table.includes('/elsewhere/script.py'); }, 'both lines to be listed');
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: runCommand }), { inUse: true, known: true, blockers: [{ pid: host.pid, program: 'bin/omnigent', host: true }], blockerCount: 1 });
  host.kill('SIGKILL');
  await new Promise(resolve => host.once('exit', resolve));
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: runCommand }), { inUse: false, known: true }, 'the one that is about the tool only is no user of it, and the one that ended is gone');
});

test('with the real ps a real process of a Python-named program that runs the tool\'s script holds it in use', { skip: !hasBash && 'needs bash and ps' }, async t => {
  const root = scratch(t), none = path.join(root, 'no-proc');
  const tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), launcher = path.join(tool, 'bin', 'omnigent');
  const interpreter = path.join(root, 'Python.app', 'Contents', 'MacOS', 'Python');
  fs.mkdirSync(path.dirname(launcher), { recursive: true });
  fs.mkdirSync(path.dirname(interpreter), { recursive: true });
  // Node stands in for the interpreter: a program that is not in the tool folder and is called Python, given the tool's launcher as the script it runs.
  fs.symlinkSync(process.execPath, interpreter);
  fs.writeFileSync(launcher, 'process.stdout.write("up\\n"); setTimeout(() => {}, 100000);\n');
  const child = spawn(interpreter, [launcher, 'host', '--no-open'], { stdio: ['ignore', 'pipe', 'ignore'] });
  t.after(() => { try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise(resolve => child.stdout.once('data', resolve));
  const found = await until(async () => { const answer = await toolInUse(tool, { procRoot: none, run: runCommand }); return answer.inUse ? answer : null; }, 'the process table to show the user of the tool');
  assert.deepEqual(found, { inUse: true, known: true, blockers: [{ pid: child.pid, program: 'bin/omnigent', host: true }], blockerCount: 1 });
  child.kill('SIGKILL');
  await new Promise(resolve => child.once('exit', resolve));
  assert.deepEqual(await toolInUse(tool, { procRoot: none, run: runCommand }), { inUse: false, known: true });
});

test('the real process table of this machine is readable and shows no process from a fresh directory', async t => {
  const root = scratch(t);
  assert.deepEqual(await toolInUse(path.join(root, 'uv', 'tools', 'omnigent')), { inUse: false, known: true });
});

test('a real process that runs from the tool directory holds it in use, and stops holding it once it is killed, though it stays listed until collected', { skip: !(hasProc && fs.existsSync('/bin/bash')) && 'needs /proc and bash' }, async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  const python = path.join(tool, 'bin', 'python');
  fs.mkdirSync(path.dirname(python), { recursive: true });
  // bash starts sleep under the name of the tool's python, so that the process table shows it as a user of the tool.
  const user = await startUnreaped(t, '/bin/bash', ['-c', `echo up; exec -a '${python}' sleep 100`]);
  await user.waitFor(/up/);
  const running = await until(async () => { const found = await toolInUse(tool); return found.inUse ? found : null; }, 'the process table to show the user of the tool');
  assert.deepEqual(running, { inUse: true, known: true, blockers: [{ pid: user.pid, program: 'bin/python' }], blockerCount: 1 });
  await user.kill9();
  assert.equal(stateOf(user.pid), 'Z');
  assert.deepEqual(await toolInUse(tool), { inUse: false, known: true }, 'a killed process that is not yet collected runs nothing from the tool');
});

// ---- the disk a replacement needs: old copy + new copy + the 1 GiB floor ---------------------------

const MIB = 1024 ** 2;
const du = kilobytes => async (command, args) => {
  assert.equal(command, 'du');
  assert.deepEqual(args.slice(0, 1), ['-sk']);
  return kilobytes === null ? { code: 1, stdout: '' } : { code: 0, stdout: `${kilobytes}\t${args[1]}\n` };
};

test('a replacement needs the old copy, a new copy as large, and the 1 GiB floor on top', async t => {
  const root = scratch(t), state = path.join(root, 'state');
  fs.mkdirSync(managedToolDir(state), { recursive: true });
  const old = 565 * MIB;
  assert.equal(ENV_ESTIMATE_BYTES, 600 * MIB);
  const needed = old + 600 * MIB + UPGRADE_MIN_FREE_BYTES;
  const measured = await replacementDisk(state, { run: du(565 * 1024), statfs: () => ({ bavail: needed, bsize: 1 }) });
  assert.deepEqual(measured, { free: needed, needed, envBytes: old, floor: UPGRADE_MIN_FREE_BYTES, short: false });
  assert.equal(measured.needed, 565 * MIB + 600 * MIB + 1024 * MIB, 'the new copy counts for at least the 600 MiB estimate');
});

test('the shortage is reported only below the need, to the byte, with the numbers', async t => {
  const root = scratch(t), state = path.join(root, 'state');
  fs.mkdirSync(managedToolDir(state), { recursive: true });
  const need = 565 * MIB + 600 * MIB + UPGRADE_MIN_FREE_BYTES;
  const at = bytes => ({ run: du(565 * 1024), statfs: () => ({ bavail: bytes, bsize: 1 }) });
  assert.deepEqual(await replacementShortage(state, at(need - 1)), { free: need - 1, needed: need, envBytes: 565 * MIB, floor: UPGRADE_MIN_FREE_BYTES, short: true });
  assert.equal(await replacementShortage(state, at(need)), false);
  assert.equal(await replacementShortage(state, at(need + 1)), false);
  assert.equal((await replacementShortage(state, at(UPGRADE_MIN_FREE_BYTES - 1))).short, true, 'below the floor alone is always short');
  assert.equal(await replacementShortage(state, { run: du(565 * 1024), statfs: () => { throw Object.assign(new Error('x'), { code: 'EIO' }); } }), false, 'unknown free space does not block');
});

test('an old copy that cannot be measured is taken as 600 MiB; a bigger one counts for its own size twice', async t => {
  const root = scratch(t), state = path.join(root, 'state');
  fs.mkdirSync(managedToolDir(state), { recursive: true });
  const statfs = () => ({ bavail: 100 * 1024 ** 3, bsize: 1 });
  assert.equal((await replacementDisk(state, { run: du(null), statfs })).needed, 600 * MIB * 2 + UPGRADE_MIN_FREE_BYTES);
  assert.equal((await replacementDisk(state, { statfs })).needed, 600 * MIB * 2 + UPGRADE_MIN_FREE_BYTES, 'no way to ask');
  assert.equal((await replacementDisk(state, { run: async () => { throw new Error('boom'); }, statfs })).needed, 600 * MIB * 2 + UPGRADE_MIN_FREE_BYTES);
  assert.equal((await replacementDisk(state, { run: du(900 * 1024), statfs })).needed, 900 * MIB * 2 + UPGRADE_MIN_FREE_BYTES);
});

test('an earlier copy that is still kept is on the disk too until the new one takes its place, and counts', async t => {
  const root = scratch(t), state = path.join(root, 'state');
  fs.mkdirSync(managedToolDir(state), { recursive: true });
  fs.mkdirSync(path.join(state, 'uv', 'tools', 'omnigent.previous'), { recursive: true });
  const sizes = { 'omnigent': 565 * 1024, 'omnigent.previous': 420 * 1024 };
  const run = async (command, args) => ({ code: 0, stdout: `${sizes[path.basename(args[1])]}\t${args[1]}\n` });
  const statfs = () => ({ bavail: 100 * 1024 ** 3, bsize: 1 });
  const disk = await replacementDisk(state, { run, statfs });
  assert.equal(disk.keptBytes, 420 * MIB);
  assert.equal(disk.needed, 565 * MIB + 600 * MIB + 420 * MIB + UPGRADE_MIN_FREE_BYTES);
  // a kept copy that cannot be measured is taken as 600 MiB, like the live one; none kept adds nothing and says nothing
  assert.equal((await replacementDisk(state, { run: du(null), statfs })).keptBytes, 600 * MIB);
  fs.rmSync(path.join(state, 'uv', 'tools', 'omnigent.previous'), { recursive: true });
  const none = await replacementDisk(state, { run, statfs });
  assert.equal('keptBytes' in none, false);
  assert.equal(none.needed, 565 * MIB + 600 * MIB + UPGRADE_MIN_FREE_BYTES);
});

// ---- what stopping the host does not end ---------------------------------------------------------------------

// What stat says about the parents: /proc/<pid>/stat, "<pid> (<name>) S <ppid> ...".
function withParents(proc, parents) {
  for (const [pid, parent] of Object.entries(parents)) fs.writeFileSync(path.join(proc, pid, 'stat'), `${pid} (a (b) c) S ${parent} ${pid} 1 0 -1 4194560 0 0\n`);
  return proc;
}
const hostArgs = (tool, python = path.join(tool, 'bin', 'python')) => [python, '-I', '-B', path.join(tool, 'bin', 'omnigent'), 'host', '--no-open'];

test('stopping the host ends its runners and bridges, not a person\'s own command or a bridge that lives in a scope of its own', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const proc = fakeProc(root, {
    1: ['/sbin/init'],
    100: hostArgs(tool), 101: [python, '-m', 'omnigent.runner._entry'], 102: [python, '-m', 'omnigent.native.claude_runner'], 103: [python, '-m', 'omnigent.hooks'],
    200: [path.join(tool, 'bin', 'omnigent'), 'sessions', 'list'],            // typed by a person
    300: [python, '-m', 'omnigent.mcp_bridge'],                                  // a native terminal's bridge, in a tmux scope of its own
  });
  withParents(proc, { 100: 1, 101: 100, 102: 101, 103: 102, 200: 5000, 300: 1 });
  assert.deepEqual(await survivesHostStop(tool, { procRoot: proc }), { inUse: true, known: true,
    blockers: [{ pid: 200, program: 'bin/omnigent' }, { pid: 300, program: 'bin/python' }], blockerCount: 2 });
  // Only the host and what is below it: with nothing else, the copy is free once the host is stopped.
  const alone = fakeProc(fs.mkdtempSync(path.join(root, 'p-')), { 1: ['/sbin/init'], 100: hostArgs(tool), 101: [python, '-m', 'omnigent.runner._entry'] });
  withParents(alone, { 100: 1, 101: 100 });
  assert.deepEqual(await survivesHostStop(tool, { procRoot: alone }), { inUse: false, known: true });
  // and with nothing running at all
  assert.deepEqual(await survivesHostStop(path.join(root, 'nothing'), { procRoot: alone }), { inUse: false, known: true });
});

test('only the hosts the plugin names are stopped by it: another host, and what runs below it, stays and is named', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const proc = fakeProc(root, { 1: ['/sbin/init'], 100: hostArgs(tool), 101: [python, '-m', 'omnigent.runner._entry'],
    150: hostArgs(tool), 151: [python, '-m', 'omnigent.runner._entry'] });
  withParents(proc, { 100: 1, 101: 100, 150: 1, 151: 150 });
  assert.deepEqual(await survivesHostStop(tool, { procRoot: proc, hostPids: [100] }), { inUse: true, known: true,
    blockers: [{ pid: 150, program: 'bin/python', host: true }, { pid: 151, program: 'bin/python' }], blockerCount: 2 });
  assert.deepEqual(await survivesHostStop(tool, { procRoot: proc, hostPids: [100, 150] }), { inUse: false, known: true });
  assert.equal((await survivesHostStop(tool, { procRoot: proc, hostPids: [] })).blockerCount, 4, 'a receipt that names no host stops none');
  assert.deepEqual(await survivesHostStop(tool, { procRoot: proc }), { inUse: false, known: true }, 'without the receipt every host counts as the one to be stopped');
});

test('a process whose parents cannot be followed stays, and so does one whose chain does not end at the host', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const proc = fakeProc(root, { 1: ['/sbin/init'], 100: hostArgs(tool), 101: [python, 'a'], 102: [python, 'b'], 103: [python, 'c'], 104: [python, 'd'] });
  // 101: below the host. 102: no stat at all. 103: a loop that never reaches it. 104: reaches init first.
  withParents(proc, { 100: 1, 101: 100, 103: 103, 104: 1 });
  const found = await survivesHostStop(tool, { procRoot: proc, hostPids: [100] });
  assert.deepEqual(found.blockers.map(item => item.pid), [102, 103, 104]);
});

test('a long list below the host does not hide what stays: the scan is not cut at eight', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const table = { 1: ['/sbin/init'], 100: hostArgs(tool) }, parents = { 100: 1 };
  for (let pid = 101; pid <= 130; pid++) { table[pid] = [python, '-m', 'omnigent.runner._entry']; parents[pid] = 100; }
  table[900] = [path.join(tool, 'bin', 'omnigent'), 'sessions']; parents[900] = 4000;
  const proc = withParents(fakeProc(root, table), parents);
  assert.deepEqual((await toolInUse(tool, { procRoot: proc })).blockers.map(item => item.pid), [100, 101, 102, 103, 104, 105, 106, 107], 'control: the plain scan lists eight');
  assert.deepEqual(await survivesHostStop(tool, { procRoot: proc, hostPids: [100] }), { inUse: true, known: true, blockers: [{ pid: 900, program: 'bin/omnigent' }], blockerCount: 1 });
});

test('"cannot tell" is kept as it is, and the scan is the caller\'s to replace', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent');
  assert.deepEqual(await survivesHostStop(tool, { procRoot: path.join(root, 'no-proc') }), { inUse: true, known: false });
  const seen = [];
  const scan = async (directory, options) => { seen.push([directory, options.limit, options.pid]); return { inUse: false, known: true }; };
  assert.deepEqual(await survivesHostStop(tool, { scan, pid: 5 }), { inUse: false, known: true });
  assert.deepEqual(seen, [[tool, Infinity, 5]]);
});

test('without /proc the parents come from one ps table, and a host below init is told by its own script', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const commands = [[1, '/sbin/launchd'], [100, hostArgs(tool).join(' ')], [101, `${python} -m omnigent.runner._entry`], [200, `${tool}/bin/omnigent sessions list`], [300, `${python} -m omnigent.mcp_bridge`]];
  const parents = { 100: 1, 101: 100, 200: 7, 300: 1 };
  const asked = [];
  const run = async (command, args, options) => {
    asked.push(args.join(' '));
    if (args.join(' ') === PS.join(' ')) return psListing(commands)(command, args, options);
    assert.deepEqual(args, ['-axww', '-o', 'pid=,ppid=']);
    return { code: 0, stdout: Object.entries(parents).map(([pid, parent]) => `${String(pid).padStart(5)} ${String(parent).padStart(5)}\n`).join('') };
  };
  const found = await survivesHostStop(tool, { procRoot: path.join(root, 'no-proc'), run, hostPids: [100] });
  assert.deepEqual(found, { inUse: true, known: true, blockers: [{ pid: 200, program: 'bin/omnigent' }, { pid: 300, program: 'bin/python' }], blockerCount: 2 });
  assert.deepEqual(asked, [PS.join(' '), '-axww -o pid=,ppid=']);
  // a parent table that cannot be read places nothing: everything that runs, stays
  const blind = await survivesHostStop(tool, { procRoot: path.join(root, 'no-proc'), hostPids: [100],
    run: async (command, args, options) => args.includes('pid=,ppid=') ? { code: 1, stdout: '' } : psListing(commands)(command, args, options) });
  assert.deepEqual(blind.blockers.map(item => item.pid), [101, 200, 300], 'the host itself is still the host, what is below it cannot be placed and stays');
});

// ---- what the plugin's own copy looks like on disk ---------------------------------------------

test('a uv receipt that names omnigent makes a copy the plugin\'s own, and its launchers are read from it', t => {
  const state = path.join(scratch(t), 'state');
  installEnv(state, OLD);
  const receipt = readReceipt(toolDir(state));
  assert.equal(receipt.omnigent, true);
  assert.deepEqual(receipt.entrypoints.map(item => item.name).sort(), ['omni', 'omnigent']);
  assert.ok(receipt.entrypoints.every(item => item.installPath.startsWith(path.join(state, 'bin'))));
  assert.equal(readReceipt(path.join(state, 'nothing')), null);
  fs.writeFileSync(path.join(toolDir(state), 'uv-receipt.toml'), '[tool]\nrequirements = [{ name = "something-else" }]\n');
  assert.equal(readReceipt(toolDir(state)).omnigent, false);
  fs.writeFileSync(path.join(toolDir(state), 'uv-receipt.toml'), 'x'.repeat(70_000));
  assert.equal(readReceipt(toolDir(state)), null, 'an oversized receipt is not read');
});

test('damage is a missing or unreadable core distribution of the plugin\'s own copy, judged as the maintenance guard reads it', t => {
  const cases = [
    [null, { present: true, managed: true, damage: null }],
    ['missing-core-distribution', { present: true, managed: true, damage: 'missing-core-distribution' }],
    ['no-metadata', { present: true, managed: true, damage: 'missing-core-distribution' }],
    ['unreadable-distribution', { present: true, managed: true, damage: 'unreadable-distribution' }],
  ];
  for (const [damaged, expected] of cases) {
    const state = path.join(scratch(t), 'state');
    installEnv(state, NEW, { damaged });
    assert.deepEqual(inspectToolDir(toolDir(state)), expected, String(damaged));
    assert.equal(managedDamage({ available: true, path: path.join(state, 'bin', 'omnigent') }, state), expected.damage, String(damaged));
  }
  const bare = path.join(scratch(t), 'state');
  assert.deepEqual(inspectToolDir(toolDir(bare)), { present: false, managed: false, damage: null });
  assert.equal(managedDamage({ available: true, path: path.join(bare, 'bin', 'omnigent') }, bare), null, 'nothing to inspect');
});

test('a copy without the plugin\'s receipt is never called damaged, and neither is one outside the state directory', t => {
  const state = path.join(scratch(t), 'state');
  installEnv(state, NEW, { damaged: 'missing-core-distribution', receipt: false });
  assert.deepEqual(inspectToolDir(toolDir(state)), { present: true, managed: false, damage: null });
  assert.equal(managedDamage({ available: true, path: path.join(state, 'bin', 'omnigent') }, state), null);
  const own = path.join(scratch(t), 'own');
  installEnv(own, NEW, { damaged: 'missing-core-distribution' });
  assert.equal(managedDamage({ available: true, path: '/usr/local/bin/omnigent' }, own), null);
  assert.equal(managedDamage({ available: false, path: null }, own), null);
  // a lib folder with no python at all is a copy without a core distribution too
  const empty = path.join(scratch(t), 'empty');
  fs.mkdirSync(toolDir(empty), { recursive: true });
  fs.writeFileSync(path.join(toolDir(empty), 'uv-receipt.toml'), '[tool]\nrequirements = [{ name = "omnigent", specifier = "==0.23.0" }]\n');
  assert.equal(inspectToolDir(toolDir(empty)).damage, 'missing-core-distribution');
});

test('a damaged copy is a pending upgrade of the same version, with the damage named', t => {
  const state = path.join(scratch(t), 'state');
  installEnv(state, NEW, { damaged: 'missing-core-distribution' });
  const entry = { available: true, path: path.join(state, 'bin', 'omnigent'), version: NEW };
  assert.deepEqual(pendingUpgrade({ omnigent: entry }, state, NEW), { from: NEW, to: NEW, newer: false, damage: 'missing-core-distribution', code: 'OMNIGENT_UPGRADE_PENDING' });
  const healthy = path.join(scratch(t), 'state');
  installEnv(healthy, NEW);
  assert.equal(pendingUpgrade({ omnigent: { available: true, path: path.join(healthy, 'bin', 'omnigent'), version: NEW } }, healthy, NEW), null);
});

// ---- waiting for what is on its way out --------------------------------------------------------

// A clock that only the sleeps move, and a table of answers one per scan.
function stage(answers) {
  let time = 0, taken = 0;
  const events = [];
  return {
    events,
    now: () => time,
    sleep: async ms => { events.push(['sleep', ms]); time += ms; },
    scan: async () => { events.push(['scan', time]); return answers[Math.min(taken++, answers.length - 1)]; },
  };
}
const blocked = (...pids) => ({ inUse: true, known: true, blockers: pids.map(pid => ({ pid, program: 'bin/python' })), blockerCount: pids.length });
const IDLE = { inUse: false, known: true };

test('leftovers of a host that was just stopped are waited for, and the copy is free as soon as they are gone', async () => {
  const world = stage([blocked(5, 6, 7), blocked(6), IDLE]);
  const result = await settleToolIdle('/tool', { scan: world.scan, now: world.now, sleep: world.sleep });
  assert.deepEqual(result, { inUse: false, known: true, waitedMs: 2000 });
  assert.deepEqual(world.events, [['scan', 0], ['sleep', 1000], ['scan', 1000], ['sleep', 1000], ['scan', 2000]]);
});

test('what does not leave within the time is named, and the wait is bounded at 30 seconds', async () => {
  assert.equal(SETTLE_MS, 30_000);
  const world = stage([blocked(9)]);
  const result = await settleToolIdle('/tool', { scan: world.scan, now: world.now, sleep: world.sleep });
  assert.equal(result.inUse, true);
  assert.deepEqual(result.blockers, [{ pid: 9, program: 'bin/python' }]);
  assert.equal(result.waitedMs, 30_000);
  assert.equal(world.events.filter(event => event[0] === 'scan').length, 31);
  const shorter = stage([blocked(9)]);
  assert.equal((await settleToolIdle('/tool', { scan: shorter.scan, now: shorter.now, sleep: shorter.sleep, timeoutMs: 2500, intervalMs: 1000 })).waitedMs, 2500, 'the last sleep is cut to the time left');
});

test('a host that is running is not waited for (it does not leave by itself), unless this very call stopped it', async () => {
  const host = { inUse: true, known: true, blockers: [{ pid: 3, program: 'bin/python', host: true }, { pid: 4, program: 'bin/python' }], blockerCount: 2 };
  const world = stage([host]);
  const direct = await settleToolIdle('/tool', { scan: world.scan, now: world.now, sleep: world.sleep });
  assert.deepEqual(direct.blockers.map(item => item.pid), [3, 4]);
  assert.equal(direct.waitedMs, 0);
  assert.deepEqual(world.events, [['scan', 0]]);
  const stopped = stage([host, host, blocked(4), IDLE]);
  const after = await settleToolIdle('/tool', { scan: stopped.scan, now: stopped.now, sleep: stopped.sleep, waitForHost: true });
  assert.equal(after.inUse, false, 'the host that was just stopped is given the time to exit');
  assert.equal(after.waitedMs, 3000);
});

test('an answer that cannot be given is not waited for, and a clear tool directory costs one scan', async () => {
  const unknown = stage([{ inUse: true, known: false }]);
  assert.deepEqual(await settleToolIdle('/tool', { scan: unknown.scan, now: unknown.now, sleep: unknown.sleep }), { inUse: true, known: false, waitedMs: 0 });
  assert.deepEqual(unknown.events, [['scan', 0]]);
  const clear = stage([IDLE]);
  assert.deepEqual(await settleToolIdle('/tool', { scan: clear.scan, now: clear.now, sleep: clear.sleep }), { inUse: false, known: true, waitedMs: 0 });
  const none = stage([blocked(1)]);
  assert.equal((await settleToolIdle('/tool', { scan: none.scan, now: none.now, sleep: none.sleep, timeoutMs: 0 })).waitedMs, 0, 'a zero wait is a single scan');
  assert.deepEqual(none.events, [['scan', 0]]);
});

test('the wait reads the real process table: a leftover that exits during the wait stops blocking, a user\'s command does not', async t => {
  const root = scratch(t), tool = path.join(root, 'state', 'uv', 'tools', 'omnigent'), python = path.join(tool, 'bin', 'python');
  const procRoot = fakeProc(root, { 1: ['/sbin/init'], 50: [python, '-m', 'omnigent.runner._entry'], 51: [path.join(tool, 'bin', 'omnigent'), 'sessions', 'list'] });
  let time = 0;
  const sleep = async ms => {
    time += ms;
    if (time === 2000) fs.rmSync(path.join(procRoot, '50'), { recursive: true });   // the runner of the stopped host leaves
  };
  const result = await settleToolIdle(tool, { procRoot, now: () => time, sleep, timeoutMs: 5000 });
  assert.equal(result.inUse, true, 'a person\'s own omnigent command still blocks');
  assert.deepEqual(result.blockers, [{ pid: 51, program: 'bin/omnigent' }]);
  assert.equal(result.waitedMs, 5000);
});
