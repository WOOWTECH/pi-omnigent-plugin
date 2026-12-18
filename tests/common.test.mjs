import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { locked, saveJSON, runJSON, PROBE_TIMEOUT_MS, probeTimeoutMs, legacyLockAlive, processAlive, processInfo } from '../src/common.mjs';
import { hasProc, identityOf, sleep, startUnreaped, stateOf } from './helpers/unreaped.mjs';

function probeOverride(t, value) {
  const saved = process.env.PI_OMNIGENT_PROBE_TIMEOUT_SECONDS;
  const set = next => { if (next === undefined) delete process.env.PI_OMNIGENT_PROBE_TIMEOUT_SECONDS; else process.env.PI_OMNIGENT_PROBE_TIMEOUT_SECONDS = next; };
  set(value); t.after(() => set(saved));
  return set;
}

test('the probe wait is 30 s unless PI_OMNIGENT_PROBE_TIMEOUT_SECONDS gives whole seconds from 1 to 300', () => {
  assert.equal(PROBE_TIMEOUT_MS, 30_000);
  assert.equal(probeTimeoutMs({}), 30_000);
  for (const [value, expected] of [['1', 1_000], ['90', 90_000], ['300', 300_000]]) {
    assert.equal(probeTimeoutMs({ PI_OMNIGENT_PROBE_TIMEOUT_SECONDS: value }), expected, value);
  }
  for (const value of ['', '0', '301', '5000', '-5', '1.5', '30s', ' 45', '1e2', '0x1e']) {
    assert.equal(probeTimeoutMs({ PI_OMNIGENT_PROBE_TIMEOUT_SECONDS: value }), 30_000, JSON.stringify(value));
  }
});

test('a lock helper that is slow to start, as on a small board right after boot, still gets the lock', async t => {
  const override = probeOverride(t, undefined);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-slow-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Simulated time: the helper answers just before the wait ends (the former limit was 5 s).
  let pending = locked(lock, async () => 'entered');
  t.mock.timers.tick(PROBE_TIMEOUT_MS - 1);
  assert.equal(await pending, 'entered');
  override('90');
  pending = locked(lock, async () => 'entered with the override');
  t.mock.timers.tick(90_000 - 1);
  assert.equal(await pending, 'entered with the override');
});

test('a lock helper is given up once the probe wait has passed, and the lock stays free', async t => {
  probeOverride(t, undefined);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-late-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = locked(lock, async () => 'entered');
  t.mock.timers.tick(PROBE_TIMEOUT_MS);
  await assert.rejects(pending, { code: 'LOCK_UNAVAILABLE' });
  assert.equal(await locked(lock, async () => 'recovered'), 'recovered');
});

test('adapter timeout kills a process that ignores SIGTERM before releasing the operation', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-timeout-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const pidFile = path.join(root, 'pid');
  const code = "require('node:fs').writeFileSync(process.argv[1], String(process.pid)); process.on('SIGTERM',()=>{}); setInterval(()=>{},1000);";
  // The child must have started and written its pid before the timeout ends it: 300 ms was not always enough for a new node process
  // while the other test files of a full run were busy (the pid file was missing and the test read it too early).
  await assert.rejects(runJSON(process.execPath, ['-e', code, pidFile], {}, { timeout: 2000, killGraceMs: 100 }), { code: 'ETIMEDOUT' });
  const pid = Number(fs.readFileSync(pidFile, 'utf8'));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
});

test('lock from an earlier container process recovers even when its PID has been reused', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  saveJSON(path.join(lock, 'owner.json'), { pid: process.pid, processStart: 'not-this-process', bootId: 'previous-boot' });
  assert.equal(await locked(lock, async () => 'recovered'), 'recovered');
});

test('kernel lock permits only one callback across competing processes', async t => {
  const { spawn } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-process-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  const moduleUrl = new URL('../src/common.mjs', import.meta.url).href;
  const code = `import {locked} from ${JSON.stringify(moduleUrl)}; const r=await locked(process.argv[1], async()=>{process.stdout.write('entered\\n');await new Promise(r=>setTimeout(r,250));return 'done'});process.stdout.write(JSON.stringify(r));`;
  const runs = Array.from({ length: 8 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', code, lock]);
    let output = ''; child.stdout.on('data', x => { output += x; }); child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(output) : reject(new Error('Lock child failed')));
  }));
  const results = await Promise.all(runs);
  assert.equal(results.filter(result => result.includes('entered')).length, 1);
  assert.equal(results.filter(result => result.includes('busy')).length, 7);
});

test('kernel lock is released when its parent is killed abruptly', async t => {
  const { spawn } = await import('node:child_process');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-crash-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  const code = `import {locked} from ${JSON.stringify(new URL('../src/common.mjs', import.meta.url).href)}; await locked(process.argv[1], async()=>{process.stdout.write('entered');await new Promise(()=>{})});`;
  const child = spawn(process.execPath, ['--input-type=module', '-e', code, lock]);
  const closed = new Promise(resolve => child.on('close', resolve));
  t.after(() => { if (child.exitCode === null) child.kill('SIGKILL'); });
  await new Promise((resolve, reject) => { child.stdout.once('data', resolve); child.once('error', reject); });
  child.kill('SIGKILL'); await closed;
  // EOF releases the helper; old diagnostic owner is provably dead.
  let result;
  for (let i = 0; i < 20; i++) {
    result = await locked(lock, async () => 'recovered');
    if (!result?.busy) break;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(result, 'recovered');
});

// ---- a lock owner that was killed and not yet collected by its parent (a zombie) holds nothing ----------------------
//
// kill(pid, 0) and the /proc entry go on answering for such a process, for as long as its parent leaves it alone:
// seconds when the parent is busy, for ever when it never calls wait(). The owner is dead; the kernel lock went with it.

// One /proc/<pid>/stat line: pid (command) state ppid pgrp session tty tpgid flags ... and starttime as the 20th field after the command.
const statLine = (pid, comm, state, start = '4242') =>
  `${pid} (${comm}) ${state} 1 ${pid} ${pid} 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 ${start} 1048576 200 18446744073709551615 1 1 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0\n`;
const procFiles = table => file => {
  const found = /^\/proc\/(\d+)\/stat$/.exec(file);
  if (!found || !(found[1] in table)) throw Object.assign(new Error(`ENOENT: ${file}`), { code: 'ENOENT' });
  return table[found[1]];
};

test('processInfo reads the state and the start from /proc/<pid>/stat after the last ")", whatever the command is called', () => {
  for (const state of ['R', 'S', 'D', 'T', 'I', 'Z', 'X']) {
    assert.deepEqual(processInfo(77, { platform: 'linux', readFile: procFiles({ 77: statLine(77, 'node', state) }) }), { state, start: '4242' }, state);
  }
  // The command name may hold spaces and parentheses, even something that looks like the rest of the line.
  for (const comm of ['a b', 'a) Z (b', 'x)', '(', ') S 1 1 1 0', 'tab\tname']) {
    assert.deepEqual(processInfo(77, { platform: 'linux', readFile: procFiles({ 77: statLine(77, comm, 'Z', '99') }) }), { state: 'Z', start: '99' }, comm);
  }
  // Half of an answer is still an answer; nothing readable is none.
  assert.deepEqual(processInfo(77, { platform: 'linux', readFile: procFiles({ 77: '77 (node) Z' }) }), { state: 'Z' });
  assert.deepEqual(processInfo(77, { platform: 'linux', readFile: procFiles({ 77: '77 (node) 5 1 1 1 0 -1 4194560 100 0 0 0 1 2 0 0 20 0 1 0 31 1 1' }) }), { start: '31' }, 'a digit is no state');
  for (const text of ['', '77 node S 1 1', 'nothing like it', '77 (node)']) {
    assert.equal(processInfo(77, { platform: 'linux', readFile: procFiles({ 77: text }) }), null, JSON.stringify(text));
  }
  assert.equal(processInfo(78, { platform: 'linux', readFile: procFiles({ 77: statLine(77, 'node', 'S') }) }), null, 'no such process');
  assert.equal(processInfo(77, { platform: 'linux', readFile: () => { throw Object.assign(new Error('EACCES'), { code: 'EACCES' }); } }), null, 'unreadable');
  const never = () => assert.fail('an unusable pid is not looked up');
  for (const pid of [0, -1, 1.5, NaN, Infinity, '77', null, undefined, 2 ** 60]) {
    assert.equal(processInfo(pid, { platform: 'linux', readFile: never, ps: never }), null, String(pid));
  }
});

test('without /proc, processInfo asks ps for the state and the start, in a fixed time zone and language', () => {
  const calls = [];
  const ps = answer => (command, args, options) => { calls.push({ command, args, options }); return answer; };
  assert.deepEqual(processInfo(321, { platform: 'darwin', ps: ps({ status: 0, stdout: ' Ss   Thu Dec 18 10:00:00 2026\n' }) }), { state: 'S', start: 'Thu Dec 18 10:00:00 2026' });
  assert.equal(calls[0].command, 'ps');
  assert.deepEqual(calls[0].args, ['-o', 'stat=,lstart=', '-p', '321']);
  assert.equal(calls[0].options.env.TZ, 'UTC');
  assert.equal(calls[0].options.env.LC_ALL, 'C');
  assert.ok(calls[0].options.timeout >= 1_000, 'ps is not waited for for ever');
  // A zombie, and a day of one digit: the padding is not part of the start.
  assert.deepEqual(processInfo(5, { platform: 'darwin', ps: ps({ status: 0, stdout: 'Z+   Thu Dec  4 09:05:01 2026\n' }) }), { state: 'Z', start: 'Thu Dec 4 09:05:01 2026' });
  assert.deepEqual(processInfo(5, { platform: 'freebsd', ps: ps({ status: 0, stdout: 'S Thu Dec 18 10:00:00 2026' }) }), { state: 'S', start: 'Thu Dec 18 10:00:00 2026' });
  // No such process, no ps, ps stopped by its time limit, an answer that is no answer: nothing is known.
  for (const answer of [{ status: 1, stdout: '' }, { status: null, error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    { status: null, signal: 'SIGTERM', stdout: '' }, { status: 0, stdout: '' }, { status: 0, stdout: '???\n' }, undefined]) {
    assert.equal(processInfo(5, { platform: 'darwin', ps: ps(answer) }), null, JSON.stringify(answer));
  }
  assert.equal(processInfo(5, { platform: 'darwin', ps: () => { throw new Error('boom'); } }), null);
});

test('a process is alive when it exists and is not a zombie; whatever cannot be told counts as alive', () => {
  const kill = code => (pid, signal) => { assert.equal(signal, 0, 'kill only asks'); if (code) throw Object.assign(new Error(code), { code }); };
  const info = state => () => (state === null ? null : state === 'start-only' ? { start: '1' } : { state });
  assert.equal(processAlive(10, { kill: kill('ESRCH'), info: () => assert.fail('a process that does not exist has no state to read') }), false);
  for (const [state, alive] of [['R', true], ['S', true], ['D', true], ['T', true], ['I', true], ['Z', false], ['X', false]]) {
    assert.equal(processAlive(10, { kill: kill(null), info: info(state) }), alive, `one's own, ${state}`);
    assert.equal(processAlive(10, { kill: kill('EPERM'), info: info(state) }), alive, `another user's, ${state}`);
  }
  // The state cannot be read: it fails closed, nothing is taken from a process that may still hold it.
  for (const code of [null, 'EPERM']) {
    assert.equal(processAlive(10, { kill: kill(code), info: info(null) }), true, `${code}, no information`);
    assert.equal(processAlive(10, { kill: kill(code), info: info('start-only') }), true, `${code}, no state`);
  }
  for (const pid of [0, -1, 1.5, NaN, '10', null, undefined]) {
    assert.equal(processAlive(pid, { kill: () => assert.fail('not asked'), info: () => assert.fail('not asked') }), false, String(pid));
  }
});

test('a lock owner counts as alive unless it is gone, a zombie, or another process that was given its pid', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-owner-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  const mark = owner => { fs.rmSync(lock, { recursive: true, force: true }); saveJSON(path.join(lock, 'owner.json'), owner); };
  const asked = [];
  const options = ({ identity = { processStart: '1000', bootId: 'boot-a' }, alive = true, now } = {}) => ({
    identity: pid => { asked.push(['identity', pid]); return identity; },
    alive: pid => { asked.push(['alive', pid]); return alive; },
    ...(now ? { now } : {}),
  });
  assert.equal(legacyLockAlive(lock, options()), false, 'no lock directory');

  mark({ pid: 4321, processStart: '1000', bootId: 'boot-a' });
  assert.equal(legacyLockAlive(lock, options()), true, 'the process it names is running');
  assert.deepEqual(asked.at(-1), ['alive', 4321]);
  assert.equal(legacyLockAlive(lock, options({ alive: false })), false, 'gone, or a zombie');
  asked.length = 0;
  assert.equal(legacyLockAlive(lock, options({ identity: { processStart: '1000', bootId: 'boot-b' } })), false, 'after another boot the pid belongs to something else');
  assert.equal(legacyLockAlive(lock, options({ identity: { processStart: '2000', bootId: 'boot-a' } })), false, 'another process with the same pid');
  assert.ok(!asked.some(([what]) => what === 'alive'), 'a pid that was given to another process is not asked about again');
  assert.equal(legacyLockAlive(lock, options({ identity: {} })), true, 'no identity to compare: the process decides');
  assert.equal(legacyLockAlive(lock, options({ identity: {}, alive: false })), false);
  mark({ pid: 4321 });
  assert.equal(legacyLockAlive(lock, options({ identity: { processStart: '2000', bootId: 'boot-b' } })), true, 'a marker with no start (an earlier release): nothing to compare');
  assert.equal(legacyLockAlive(lock, options({ alive: false })), false);

  // No usable owner: the lock directory itself is the only sign of life, for a minute after it was last touched.
  const later = () => Date.now() + 61_000;
  for (const owner of [{}, { pid: 1 }, { pid: 0 }, { pid: '12' }, { pid: 1.5 }]) {
    mark(owner);
    assert.equal(legacyLockAlive(lock, options()), true, `${JSON.stringify(owner)} just now`);
    assert.equal(legacyLockAlive(lock, options({ now: later })), false, `${JSON.stringify(owner)} a minute later`);
  }
  fs.writeFileSync(path.join(lock, 'owner.json'), '{not json');
  assert.equal(legacyLockAlive(lock, options()), true, 'an unreadable marker just now');
  assert.equal(legacyLockAlive(lock, options({ now: later })), false, 'an unreadable marker a minute later');
});

const OWNER_CODE = `import {locked} from ${JSON.stringify(new URL('../src/common.mjs', import.meta.url).href)};
await locked(process.argv[1], async () => { process.stdout.write('entered ' + process.pid + '\\n'); await new Promise(() => {}); });`;

test('a lock owner killed with SIGKILL no longer holds the lock while its parent has not collected it yet', { skip: !hasProc && 'needs /proc' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-zombie-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  const owner = await startUnreaped(t, process.execPath, ['--input-type=module', '-e', OWNER_CODE, lock]);
  await owner.waitFor(/entered \d+/);
  assert.deepEqual(await locked(lock, async () => assert.fail('the owner is running')), { busy: true }, 'control: a running owner holds the lock');
  assert.equal(JSON.parse(fs.readFileSync(path.join(lock, 'owner.json'), 'utf8')).pid, owner.pid);

  await owner.kill9();
  assert.equal(stateOf(owner.pid), 'Z');
  // The kernel lock goes with the process, a moment after the kill. The marker still names the pid, which is still listed.
  let result;
  for (const end = Date.now() + 8_000; Date.now() < end;) {
    result = await locked(lock, async () => 'recovered');
    if (!result?.busy) break;
    await sleep(25);
  }
  assert.equal(result, 'recovered', 'a zombie holds nothing: this answered BUSY for as long as the parent left it');
  assert.equal(stateOf(owner.pid), 'Z', 'and the lock was taken while the owner was still listed');
});

test('a marker of an earlier release is stale once its process is a zombie, and a running process keeps it', { skip: !hasProc && 'needs /proc' }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-lock-marker-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const lock = path.join(root, 'operation.lock');
  const process_ = await startUnreaped(t, process.execPath, ['-e', "console.log('up'); setInterval(() => {}, 1000);"]);
  await process_.waitFor(/up/);
  saveJSON(path.join(lock, 'owner.json'), { pid: process_.pid, ...identityOf(process_.pid) });
  assert.equal(legacyLockAlive(lock), true, 'running');
  assert.deepEqual(await locked(lock, async () => assert.fail('the marker names a running process')), { busy: true });
  saveJSON(path.join(lock, 'owner.json'), { pid: process_.pid });
  assert.equal(legacyLockAlive(lock), true, 'running, and no start recorded to compare');
  saveJSON(path.join(lock, 'owner.json'), { pid: process_.pid, processStart: 'another-process', bootId: identityOf(process_.pid).bootId });
  assert.equal(legacyLockAlive(lock), false, 'running, but not the process that took the lock: the pid was reused');

  await process_.kill9();
  for (const marker of [{ pid: process_.pid, ...identityOf(process_.pid) }, { pid: process_.pid }]) {
    saveJSON(path.join(lock, 'owner.json'), marker);
    assert.equal(legacyLockAlive(lock), false, `a zombie holds no lock (${Object.keys(marker).join(', ')})`);
  }
  assert.equal(await locked(lock, async () => 'recovered'), 'recovered');
  assert.equal(stateOf(process_.pid), 'Z', 'it was taken over while the owner was still listed');
});

test('where /proc is not available, ps tells a running process from a zombie (the macOS way, run here against this machine\'s ps)', { skip: !hasProc && 'needs /proc' }, async t => {
  const probe = spawnSync('ps', ['-o', 'stat=,lstart=', '-p', String(process.pid)], { encoding: 'utf8', env: { ...process.env, LC_ALL: 'C' } });
  if (probe.error || probe.status !== 0 || !String(probe.stdout).trim()) { t.skip('this ps cannot print stat and lstart'); return; }
  const process_ = await startUnreaped(t, process.execPath, ['-e', "console.log('up'); setInterval(() => {}, 1000);"]);
  await process_.waitFor(/up/);
  const viaPs = pid => processInfo(pid, { platform: 'darwin' });
  const running = viaPs(process_.pid);
  assert.match(running.state, /^[RSDI]$/);
  assert.match(running.start, /^[A-Z][a-z]{2} [A-Z][a-z]{2} \d{1,2} \d\d:\d\d:\d\d \d{4}$/);
  assert.equal(processAlive(process_.pid, { info: viaPs }), true);
  assert.equal(viaPs(process_.pid).start, running.start, 'one process always gives one start');
  assert.notEqual(viaPs(process.pid).start, undefined);
  assert.equal(viaPs(2 ** 22 + 54321), null, 'no such process');
  await process_.kill9();
  assert.equal(viaPs(process_.pid).state, 'Z');
  assert.equal(viaPs(process_.pid).start, running.start, 'a zombie still has its start');
  assert.equal(processAlive(process_.pid, { info: viaPs }), false, 'a zombie is not alive');
});
