import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installDependencies, runCommand } from '../src/installer.mjs';
import {
  RETRY_AFTER_MS, asideDir, clearAttempt, dropAside, putBack, readAttempt, recentFailure, recoverInterrupted, replacementInProgress, setAside,
  startReplacement, summarizeUvError, toolLockHeld, warmCache, warmupMode, writeAttempt,
} from '../src/replace.mjs';
import {
  NEW, OLD, asideOf, discardOf, discoverFrom, guardFrom, installEnv, launcher, markerOf, standInUv, toolDir, worldOptions, working,
} from './helpers/fake-world.mjs';
import { hasProc, startUnreaped, stateOf } from './helpers/unreaped.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-replace-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
// A state directory with the plugin's own Omnigent `version` installed.
function world(t, version = OLD, extra = {}) {
  const state = path.join(scratch(t), 'state');
  installEnv(state, version, extra);
  return state;
}
const dirs = state => fs.readdirSync(path.join(state, 'uv', 'tools')).filter(name => name.startsWith('omnigent')).sort();
const journal = state => JSON.parse(fs.readFileSync(path.join(state, 'replace', 'journal.json'), 'utf8'));
const scratchFolders = state => { try { return fs.readdirSync(path.join(state, 'replace')).filter(name => name.startsWith('warm-')); } catch { return []; } };
// Never none: either release works, and nothing of a replacement is left lying around.
function assertWorking(state, version, why) {
  const now = working(state);
  assert.equal(now.resolves, true, `${why}: the launcher must resolve`);
  assert.equal(now.version, version, `${why}: the working release`);
  assert.equal(working(state).version, markerOf(toolDir(state)));
  for (const name of ['omnigent', 'omni']) assert.equal(fs.readlinkSync(launcher(state, name)), path.join(toolDir(state), 'bin', name), `${why}: ${name} launcher`);
  assert.deepEqual(dirs(state), ['omnigent'], `${why}: no aside or discard copy is left`);
  assert.equal(fs.existsSync(path.join(state, 'replace', 'journal.json')), false, `${why}: no journal is left`);
}

// ---- what uv says ------------------------------------------------------------------------------

test('uv failures are cut down to one line: the first error and the last cause, hosts without paths or credentials', () => {
  assert.equal(summarizeUvError('Resolved 2 packages in 3ms\nerror: Failed to download `omnigent==0.23.0`\n  Caused by: Failed to fetch: `http://127.0.0.1:9/files/omnigent-0.23.0-py3-none-any.whl`\n  Caused by: HTTP status client error (404 Not Found)\n'),
    "Failed to download 'omnigent==0.23.0': HTTP status client error (404 Not Found)");
  // the boxed shape, as uv 0.12.10 prints it: a wrapped last cause is joined, a hint after the error is not read, paths are cut from URLs
  assert.equal(summarizeUvError('Using CPython 3.12.3 interpreter at: /usr/bin/python3.12\nResolved 2 packages in 24ms\n  × Failed to download `omnigent==0.23.0`\n  ├─▶ Failed to fetch:\n  │   `http://127.0.0.1:42365/files/omnigent-0.23.0-py3-none-any.whl`\n  ╰─▶ HTTP status client error (404 Not Found) for url\n      (http://127.0.0.1:42365/files/omnigent-0.23.0-py3-none-any.whl)\n'),
    "Failed to download 'omnigent==0.23.0': HTTP status client error (404 Not Found) for url (http://127.0.0.1:42365)");
  assert.equal(summarizeUvError('  × Failed to download `omnigent==0.23.0`\n  ╰─▶ Hash mismatch for `omnigent==0.23.0`\n\n      Expected:\n        sha256:000\n\n      Computed:\n        sha256:961\n'),
    "Failed to download 'omnigent==0.23.0': Hash mismatch for 'omnigent==0.23.0'");
  assert.equal(summarizeUvError('  × No solution found when resolving dependencies:\n  ╰─▶ Because omnigent was not found in the cache and you require\n      omnigent==0.23.0, we can conclude that your requirements are\n      unsatisfiable.\n\nhint: Packages were unavailable because the network was disabled.\n'),
    'No solution found when resolving dependencies: Because omnigent was not found in the cache and you require omnigent==0.23.0, we can conclude that your requirements are unsatisfiable.');
  assert.equal(summarizeUvError('error: Request failed after 1 retry in 1.2s\n  Caused by: Failed to fetch: `http://127.0.0.1:36925/simple/omnigent/`\n  Caused by: client error (Connect)\n  Caused by: Connection refused (os error 111)\n'),
    'Request failed after 1 retry in 1.2s: Connection refused (os error 111)');
  assert.equal(summarizeUvError('something odd\nand then this'), 'and then this', 'no error marker: the last line');
  const secret = summarizeUvError('error: Failed to fetch: `http://user:secret@127.0.0.1:9/simple/omnigent/?token=abc`\n  Caused by: Connection refused (os error 111)\n');
  assert.equal(secret, "Failed to fetch: 'http://127.0.0.1:9': Connection refused (os error 111)");
  assert.ok(!/secret|token|abc|simple/.test(secret));
  assert.equal(summarizeUvError(''), '');
  assert.equal(summarizeUvError(undefined), '');
  assert.equal(summarizeUvError('\x1b[31merror\x1b[0m: boom\u0007'), 'boom');
  const long = summarizeUvError(`error: ${'x'.repeat(500)}`);
  assert.ok(long.length <= 200 && long.endsWith('…'));
  assert.ok(!summarizeUvError('error: a `b` c').includes('`'), 'backticks never reach the Settings page, which shows plain text');
});

// ---- the warm-up (fetch before destroy) -------------------------------------------------------

test('the kit\'s lock is used with hashes when it pins this release, as constraints when it does not, else not at all', t => {
  const root = scratch(t), hash = 'a'.repeat(64);
  const file = (name, text) => { const target = path.join(root, name); fs.writeFileSync(target, text); return target; };
  assert.equal(warmupMode(undefined, NEW), 'plain');
  assert.equal(warmupMode('', NEW), 'plain');
  assert.equal(warmupMode(path.join(root, 'missing'), NEW), 'constrained');
  assert.equal(warmupMode(file('hashed', `omnigent==${NEW} \\\n    --hash=sha256:${hash}\nfakedep==1.0.0 \\\n    --hash=sha256:${hash}\n`), NEW), 'hashed');
  assert.equal(warmupMode(file('no-hash', `omnigent==${NEW}\n`), NEW), 'constrained');
  assert.equal(warmupMode(file('other', `omnigent==0.22.0 \\\n    --hash=sha256:${hash}\n`), NEW), 'constrained');
  assert.equal(warmupMode(file('longer', `omnigent==0.23.01 \\\n    --hash=sha256:${hash}\n`), NEW), 'constrained', 'a longer version is not this release');
  assert.equal(warmupMode(root, NEW), 'constrained', 'a folder is not a lock');
});

test('the warm-up fills the plugin\'s own uv cache from a scratch folder that is gone afterwards', async t => {
  const state = world(t), root = path.dirname(state), lock = path.join(root, 'lock');
  fs.writeFileSync(lock, `omnigent==${NEW} \\\n    --hash=sha256:${'b'.repeat(64)}\n`);
  for (const [mode, constraints, tail] of [
    ['hashed', lock, ['--require-hashes', '--requirement', lock]],
    ['constrained', path.join(root, 'absent-lock'), ['--constraints', path.join(root, 'absent-lock'), `omnigent==${NEW}`]],
    ['plain', undefined, [`omnigent==${NEW}`]],
  ]) {
    const uv = standInUv(state);
    const result = await warmCache({ run: uv.run, uv: '/stand-in/uv', env: { UV_CACHE_DIR: path.join(state, 'uv-cache'), UV_LINK_MODE: 'copy' }, stateDir: state, pinned: NEW, constraints });
    assert.deepEqual(result, { ok: true, mode });
    assert.equal(uv.calls.length, 1);
    const [call] = uv.calls;
    assert.equal(call.command, '/stand-in/uv');
    assert.deepEqual(call.args.slice(0, 2), ['pip', 'install']);
    const target = call.args[call.args.indexOf('--target') + 1];
    assert.equal(path.dirname(target), path.join(state, 'replace'), 'the scratch folder is inside the plugin\'s own state');
    assert.deepEqual(call.args.slice(call.args.indexOf('--python'), call.args.indexOf('--python') + 4), ['--python', '3.12', '--link-mode', 'hardlink']);
    assert.deepEqual(call.args.slice(-tail.length), tail, mode);
    assert.equal(call.env.UV_LINK_MODE, 'hardlink', 'hard links to the cache cost no space; the real install below copies');
    assert.equal(call.env.UV_CACHE_DIR, path.join(state, 'uv-cache'));
    assert.deepEqual(scratchFolders(state), [], 'the scratch folder is removed');
    assert.deepEqual(call.seen, { working: true, tool: true, aside: false }, 'the old copy was untouched and working');
  }
});

test('a failed warm-up says why, in one line, and leaves nothing behind', async t => {
  const state = world(t);
  const failing = await warmCache({ run: standInUv(state, { warm: 'fail' }).run, uv: '/stand-in/uv', env: {}, stateDir: state, pinned: NEW });
  assert.deepEqual(failing, { ok: false, mode: 'plain', detail: "Failed to fetch: 'http://127.0.0.1:9': Connection refused (os error 111)" });
  const slow = await warmCache({ run: standInUv(state, { warm: 'timeout' }).run, uv: '/stand-in/uv', env: {}, stateDir: state, pinned: NEW });
  assert.deepEqual(slow, { ok: false, mode: 'plain', detail: 'the download timed out' });
  const threw = await warmCache({ run: async () => { throw new Error('boom'); }, uv: '/stand-in/uv', env: {}, stateDir: state, pinned: NEW });
  assert.equal(threw.ok, false);
  assert.deepEqual(scratchFolders(state), []);
  assertWorking(state, OLD, 'the warm-up never touches the old copy');
});

// ---- set aside, put back, drop ---------------------------------------------------------------

test('setAside is a rename inside the tools folder, with the launcher links written down first', t => {
  const state = world(t);
  const result = setAside(state, { from: OLD, to: NEW });
  assert.equal(result.ok, true);
  assert.deepEqual(dirs(state), ['omnigent.aside']);
  assert.equal(replacementInProgress(state), true);
  assert.equal(asideDir(state), asideOf(state));
  assert.equal(markerOf(asideOf(state)), OLD);
  const written = journal(state);
  assert.equal(written.phase, 'installing');
  assert.deepEqual([written.from, written.to], [OLD, NEW]);
  assert.deepEqual(written.links.map(link => [link.name, link.path, link.target]).sort(),
    [['omni', launcher(state, 'omni'), path.join(toolDir(state), 'bin', 'omni')], ['omnigent', launcher(state), path.join(toolDir(state), 'bin', 'omnigent')]]);
  assert.equal(working(state).resolves, false, 'the launchers dangle until the new copy is in');
  assert.equal(setAside(state, { from: OLD, to: NEW }).ok, false, 'a second copy is never set aside over the first');
  assert.equal(markerOf(asideOf(state)), OLD);
});

test('setAside with nothing to move changes nothing and says so', t => {
  const state = path.join(scratch(t), 'state');
  fs.mkdirSync(path.join(state, 'uv', 'tools'), { recursive: true });
  const result = setAside(state, { from: OLD, to: NEW });
  assert.equal(result.ok, false);
  assert.match(result.detail, /could not be set aside \(ENOENT\); nothing was changed/);
  assert.equal(fs.existsSync(path.join(state, 'replace', 'journal.json')), false);
  assert.equal(replacementInProgress(state), false);
});

test('putBack removes what uv left, restores the old copy and the launcher links uv took away', async t => {
  for (const left of ['nothing', 'half-written', 'complete-but-rejected']) {
    const state = world(t);
    assert.equal(setAside(state, { from: OLD, to: NEW }).ok, true);
    if (left === 'half-written') fs.mkdirSync(path.join(toolDir(state), 'bin'), { recursive: true });
    if (left === 'complete-but-rejected') installEnv(state, NEW);
    if (left !== 'complete-but-rejected') for (const name of ['omnigent', 'omni']) try { fs.unlinkSync(launcher(state, name)); } catch { /* uv removed them */ }
    assert.deepEqual(await putBack(state), { ok: true });
    assertWorking(state, OLD, left);
  }
});

test('putBack without an old copy is refused and touches nothing', async t => {
  const state = world(t);
  const result = await putBack(state);
  assert.equal(result.ok, false);
  assertWorking(state, OLD, 'the live copy stays');
});

test('dropAside removes the old copy only, and clears the journal', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await dropAside(state), { ok: true });
  assertWorking(state, NEW, 'the new copy');
  assert.equal(replacementInProgress(state), false);
});

// ---- the whole preparation --------------------------------------------------------------------

test('startReplacement: warm-up, a last look at what runs, then the old copy is set aside', async t => {
  const state = world(t), uv = standInUv(state), scans = [];
  const started = await startReplacement({ stateDir: state, run: uv.run, uv: '/stand-in/uv', env: {}, pinned: NEW, from: OLD,
    inUse: async directory => { scans.push([directory, fs.existsSync(asideOf(state))]); return { inUse: false, known: true }; } });
  assert.equal(started.ok, true);
  assert.deepEqual(scans, [[toolDir(state), false]], 'the scan is made before anything moves');
  assert.equal(uv.calls.length, 1, 'only the warm-up ran');
  assert.deepEqual(dirs(state), ['omnigent.aside']);
  await started.swap.rollback();
  assertWorking(state, OLD, 'rolled back');
  const again = await startReplacement({ stateDir: state, run: standInUv(state).run, uv: '/stand-in/uv', env: {}, pinned: NEW, from: OLD });
  installEnv(state, NEW);
  await again.swap.commit();
  assertWorking(state, NEW, 'committed');
});

test('startReplacement leaves everything as it was when the download fails, or something started to run meanwhile', async t => {
  const state = world(t);
  const down = await startReplacement({ stateDir: state, run: standInUv(state, { warm: 'fail' }).run, uv: '/stand-in/uv', env: {}, pinned: NEW, from: OLD });
  assert.deepEqual(down, { ok: false, reason: 'download-failed', detail: "Failed to fetch: 'http://127.0.0.1:9': Connection refused (os error 111)" });
  const uv = standInUv(state);
  const busy = await startReplacement({ stateDir: state, run: uv.run, uv: '/stand-in/uv', env: {}, pinned: NEW, from: OLD,
    inUse: async () => ({ inUse: true, known: true, blockers: [{ pid: 7, program: 'bin/python', host: true }], blockerCount: 1 }) });
  assert.deepEqual(busy, { ok: false, reason: 'in-use', blockers: [{ pid: 7, program: 'bin/python', host: true }], blockerCount: 1, known: true });
  assert.equal(uv.calls.length, 1, 'the packages were fetched; the old copy was not touched');
  assertWorking(state, OLD, 'refused');
});

test('startReplacement does nothing for a copy that is not the plugin\'s own (no uv receipt naming omnigent)', async t => {
  const state = world(t, OLD, { receipt: false }), uv = standInUv(state);
  const started = await startReplacement({ stateDir: state, run: uv.run, uv: '/stand-in/uv', env: {}, pinned: NEW, from: OLD });
  assert.deepEqual(started, { ok: true, swap: null });
  assert.equal(uv.calls.length, 0);
  assertWorking(state, OLD, 'untouched');
});

// ---- recovery of an interrupted replacement ---------------------------------------------------

const verifyFrom = state => async () => (await guardFrom(state)()).ok === true && markerOf(toolDir(state)) === NEW;

test('recovery with nothing interrupted only sweeps what an earlier attempt left behind', async t => {
  const state = world(t);
  fs.mkdirSync(discardOf(state));
  fs.writeFileSync(path.join(discardOf(state), 'x'), 'x');
  fs.mkdirSync(path.join(state, 'replace', 'warm-123-abcd'), { recursive: true });
  fs.writeFileSync(path.join(state, 'replace', 'journal.json'), '{}');
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'none' });
  assertWorking(state, OLD, 'untouched');
  assert.deepEqual(scratchFolders(state), []);
});

test('an interrupted replacement with no live copy, or one that fails its checks, gets the old copy back', async t => {
  for (const live of ['absent', 'half-written', 'rejected', 'wrong-release', 'verification-throws']) {
    const state = world(t);
    setAside(state, { from: OLD, to: NEW });
    if (live === 'half-written') fs.mkdirSync(path.join(toolDir(state), 'bin'), { recursive: true });
    if (live === 'rejected') installEnv(state, NEW, { damaged: 'missing-core-distribution' });
    if (live === 'wrong-release') installEnv(state, '0.99.0');
    let calls = 0;
    const verifyLive = live === 'verification-throws' ? async () => { calls++; throw new Error('boom'); } : verifyFrom(state);
    if (live === 'verification-throws') installEnv(state, NEW);
    assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive }), { state: 'restored' }, live);
    assertWorking(state, OLD, live);
    const noted = readAttempt(state);
    assert.equal(noted.reason, 'rolled-back', 'status can say that an earlier replacement was interrupted');
    assert.deepEqual([noted.from, noted.to], [OLD, NEW]);
    assert.match(noted.detail, /interrupted/);
    if (live === 'absent') assert.equal(calls, 0);
  }
});

test('an interrupted replacement whose new copy is complete and passes its checks is kept, and the old one dropped', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'committed' });
  assertWorking(state, NEW, 'committed');
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'none' }, 'a second start finds nothing to do');
});

test('recovery waits for a uv that is still working in the tool folder instead of racing it', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  fs.writeFileSync(path.join(state, 'uv', 'tools', '.lock'), '');
  const flock = ['/usr/bin/flock', '/bin/flock', '/opt/homebrew/bin/flock', '/usr/local/bin/flock'].find(item => fs.existsSync(item));
  if (!flock) { t.skip('no flock command on this machine'); return; }
  let held = 3;
  const asked = [];
  const run = async (command, args) => { asked.push([command, ...args]); return { code: held-- > 0 ? 75 : 0 }; };
  const sleeps = [];
  const waited = await recoverInterrupted({ stateDir: state, run, verifyLive: async () => false, sleep: async ms => { sleeps.push(ms); } });
  assert.deepEqual(waited, { state: 'restored' });
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
  assert.deepEqual(asked[0], [flock, '-n', '-E', '75', path.join(state, 'uv', 'tools', '.lock'), 'true']);
  assertWorking(state, OLD, 'restored once uv was done');

  const other = world(t);
  setAside(other, { from: OLD, to: NEW });
  fs.writeFileSync(path.join(other, 'uv', 'tools', '.lock'), '');
  const stuck = await recoverInterrupted({ stateDir: other, run: async () => ({ code: 75 }), verifyLive: async () => assert.fail('nothing is judged while uv works'), lockWaitMs: 5, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 10)); } });
  assert.equal(stuck.state, 'busy');
  assert.equal(replacementInProgress(other), true, 'nothing was moved');
});

test('uv\'s lock is held by a uv that runs and not by one that was killed and is only waiting to be collected', { skip: !hasProc && 'needs /proc' }, async t => {
  const flock = ['/usr/bin/flock', '/bin/flock', '/opt/homebrew/bin/flock', '/usr/local/bin/flock'].find(item => fs.existsSync(item));
  if (!flock) { t.skip('no flock command on this machine'); return; }
  const state = path.join(scratch(t), 'state'), lock = path.join(state, 'uv', 'tools', '.lock');
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  // Stands in for uv: a process that holds the flock itself (-o: what it starts does not inherit the lock) and is killed.
  const uv = await startUnreaped(t, flock, ['-o', lock, '-c', 'echo "HELD $$"; exec sleep 100 >/dev/null 2>&1']);
  const sleeper = Number((await uv.waitFor(/HELD (\d+)/))[1]);
  t.after(() => { try { if (fs.readFileSync(`/proc/${sleeper}/cmdline`, 'utf8').startsWith('sleep')) process.kill(sleeper, 'SIGKILL'); } catch { /* gone */ } });
  assert.equal(await toolLockHeld(state, runCommand), true, 'control: a uv that runs holds it');
  await uv.kill9();
  assert.equal(stateOf(uv.pid), 'Z');
  // The kernel let go of the lock when the process died; the zombie that is left holds no descriptor.
  assert.equal(await toolLockHeld(state, runCommand), false, 'a uv that is dead and only waits to be collected does not hold it');
});

test('a copy that cannot be put back is reported as failed and keeps the old one', async t => {
  if (process.getuid?.() === 0) { t.skip('root ignores directory permissions'); return; }
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  fs.chmodSync(path.join(state, 'uv', 'tools'), 0o555);
  try {
    const result = await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: async () => false });
    assert.equal(result.state, 'failed');
    assert.match(result.detail, /could not be put back/);
    assert.equal(markerOf(asideOf(state)), OLD, 'the old copy is still there');
  } finally { fs.chmodSync(path.join(state, 'uv', 'tools'), 0o755); }
});

// ---- the record of the last attempt -----------------------------------------------------------

test('the attempt record keeps the facts status needs and nothing else, and a malformed one counts as none', t => {
  const state = path.join(scratch(t), 'state');
  const at = Date.parse('2026-12-18T00:00:00Z');
  writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason: 'in-use', command: 'x'.repeat(10), password: 'hunter2', cmdline: '/bin/x --token=abc',
    blockers: [{ pid: 7, program: 'bin/python', host: true, args: ['--token=abc'] }, { pid: 'x', program: 'bad' }], blockerCount: 3, known: false,
    free: 5, needed: 6, detail: 'd'.repeat(500) }, () => at);
  const record = readAttempt(state);
  assert.deepEqual(Object.keys(record).sort(), ['at', 'blockerCount', 'blockers', 'detail', 'free', 'from', 'known', 'needed', 'reason', 'state', 'to']);
  assert.deepEqual(record.blockers, [{ pid: 7, program: 'bin/python', host: true }]);
  assert.equal(record.detail.length, 300);
  assert.equal(record.at, at);
  assert.ok(!JSON.stringify(record).includes('hunter2') && !JSON.stringify(record).includes('token'));
  fs.writeFileSync(path.join(state, 'replace', 'attempt.json'), '{"schema":2}');
  assert.equal(readAttempt(state), null);
  fs.writeFileSync(path.join(state, 'replace', 'attempt.json'), 'not json');
  assert.equal(readAttempt(state), null);
  clearAttempt(state);
  assert.equal(readAttempt(state), null);
  clearAttempt(state);
});

test('a failed automatic attempt is not repeated at once: downloads after ten minutes, other failures after six hours', t => {
  const state = path.join(scratch(t), 'state');
  const at = Date.parse('2026-12-18T00:00:00Z');
  assert.deepEqual(RETRY_AFTER_MS, { 'download-failed': 600_000, 'verify-failed': 21_600_000, 'rolled-back': 21_600_000 });
  for (const [reason, wait] of Object.entries(RETRY_AFTER_MS)) {
    writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason, detail: 'x' }, () => at);
    assert.equal(recentFailure(state, { from: OLD, to: NEW }, () => at + wait - 1)?.reason, reason, `${reason} just before`);
    assert.equal(recentFailure(state, { from: OLD, to: NEW }, () => at + wait), null, `${reason} at the limit`);
    assert.equal(recentFailure(state, { from: OLD, to: '0.24.0' }, () => at + 1), null, 'another upgrade is a new attempt');
    assert.equal(recentFailure(state, { from: '0.17.0', to: NEW }, () => at + 1), null);
    assert.equal(recentFailure(state, { from: OLD, to: NEW }, () => at - 5), null, 'a clock that went back does not block for ever');
  }
  for (const reason of ['in-use', 'low-disk', 'newer-installed', 'rollback-failed']) {
    writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason }, () => at);
    assert.equal(recentFailure(state, { from: OLD, to: NEW }, () => at + 1), null, `${reason} is looked at again every time`);
  }
});

// ---- installDependencies, whole: no failure leaves the host without an Omnigent -----------------

test('a replacement fetches first, installs offline, drops the old copy last, and ends with the new copy working', async t => {
  const state = world(t), uv = standInUv(state);
  const result = await installDependencies(worldOptions(state, uv));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(uv.calls.map(call => call.args.slice(0, 2).join(' ')), ['pip install', 'tool install']);
  const [warm, tool] = uv.calls;
  assert.deepEqual(warm.seen, { working: true, tool: true, aside: false }, 'the fetch runs while the old copy still works');
  assert.deepEqual(tool.seen, { working: false, tool: false, aside: true }, 'the install runs with the old copy set aside');
  assert.equal(warm.env.UV_OFFLINE, undefined, 'the fetch may use the network');
  assert.equal(tool.env.UV_OFFLINE, '1', 'the install uses what the fetch brought, and no network');
  assert.equal(tool.env.UV_LINK_MODE, 'copy');
  assert.deepEqual(tool.args, ['tool', 'install', '--python', '3.12', '--force', `omnigent==${NEW}`]);
  assert.deepEqual(result.installed, ['omnigent']);
  assert.equal(result.changed, true);
  assert.deepEqual(result.upgrade, { state: 'applied', from: OLD, to: NEW });
  assertWorking(state, NEW, 'replaced');
  assert.equal(readAttempt(state), null, 'nothing is pending any more');
});

test('with the kit\'s lock the packages are fetched against their hashes and the install is constrained by the same file', async t => {
  const state = world(t), uv = standInUv(state), lock = path.join(path.dirname(state), 'requirements.lock');
  fs.writeFileSync(lock, `omnigent==${NEW} \\\n    --hash=sha256:${'c'.repeat(64)}\n`);
  const result = await installDependencies(worldOptions(state, uv, { env: { PATH: '/stand-in', PI_OMNIGENT_UV_CONSTRAINTS: lock } }));
  assert.equal(result.ok, true);
  const [warm, tool] = uv.calls;
  assert.deepEqual(warm.args.slice(-3), ['--require-hashes', '--requirement', lock]);
  assert.equal(tool.args.at(-1), `omnigent==${NEW}`, 'the package spec stays the last argument (the kit adds --constraints before it)');
  assertWorking(state, NEW, 'replaced');
});

test('a download that fails leaves the old copy untouched and says why, with a retry later', async t => {
  const state = world(t), uv = standInUv(state, { warm: 'fail' });
  const boot = await installDependencies(worldOptions(state, uv));
  assert.equal(boot.ok, true, 'at a start of Pi Web the old Omnigent simply goes on serving');
  assert.deepEqual(boot.upgrade, { state: 'pending', from: OLD, to: NEW, reason: 'download-failed', detail: "Failed to fetch: 'http://127.0.0.1:9': Connection refused (os error 111)" });
  assert.deepEqual(uv.calls.map(call => call.args[0]), ['pip'], 'nothing else was run');
  assertWorking(state, OLD, 'untouched');
  assert.equal(readAttempt(state).reason, 'download-failed');

  const again = standInUv(state);
  const soon = await installDependencies(worldOptions(state, again));
  assert.equal(soon.upgrade.reason, 'download-failed', 'not tried again within ten minutes');
  assert.equal(again.calls.length, 0, 'no download is made');
  assert.equal(soon.ok, true);

  const explicit = await installDependencies(worldOptions(state, standInUv(state, { warm: 'fail' }), { update: true }));
  assert.equal(explicit.ok, false, 'the person asked for the update, so a failure is an issue');
  assert.match(explicit.issues[0], /Downloading 0\.23\.0 failed before anything was changed \(Failed to fetch/);
  assert.match(explicit.issues[0], /pi-omnigent repair --update/);
  assert.match(explicit.issues[0], /OMNIGENT_UPGRADE_PENDING/);
  assertWorking(state, OLD, 'untouched by the explicit update too');

  const record = readAttempt(state);
  fs.writeFileSync(path.join(state, 'replace', 'attempt.json'), JSON.stringify({ schema: 1, at: new Date(Date.now() - RETRY_AFTER_MS['download-failed'] - 1000).toISOString(), upgrade: { state: 'pending', from: OLD, to: NEW, reason: 'download-failed', detail: record.detail } }));
  const later = await installDependencies(worldOptions(state, standInUv(state)));
  assert.equal(later.ok, true);
  assert.deepEqual(later.upgrade, { state: 'applied', from: OLD, to: NEW }, 'ten minutes later it is tried again, and works');
  assertWorking(state, NEW, 'replaced');
});

test('a timed out download is told apart, and an unusable scratch folder does not make a replacement fail half way', async t => {
  const state = world(t);
  const slow = await installDependencies(worldOptions(state, standInUv(state, { warm: 'timeout' })));
  assert.equal(slow.upgrade.reason, 'download-failed');
  assert.equal(slow.upgrade.detail, 'the download timed out');
  assertWorking(state, OLD, 'untouched');
});

test('uv failing right after it was asked (before it removes anything) puts the old copy back and reports it', async t => {
  const state = world(t), uv = standInUv(state, { tool: 'fail-early' });
  const result = await installDependencies(worldOptions(state, uv));
  assert.equal(result.ok, true);
  assert.equal(result.upgrade.reason, 'rolled-back');
  assert.equal(result.upgrade.detail, 'No solution found when resolving dependencies: Because omnigent was not found in the cache and you require omnigent==0.23.0, we can conclude that your requirements are unsatisfiable.');
  assert.deepEqual(result.installed, []);
  assert.equal(result.changed, false);
  assert.deepEqual(result.issues, []);
  assert.ok(result.steps.some(step => step.dependency === 'omnigent' && step.status === 'rolled-back'));
  assertWorking(state, OLD, 'rolled back');
  assert.equal(result.omnigent.version, OLD, 'what the caller sees is the old copy, which works');
});

test('uv failing after it resolved the packages (it removed the launchers and left a half-written environment) is undone', async t => {
  const state = world(t), uv = standInUv(state, { tool: 'fail-after-removal' });
  const result = await installDependencies(worldOptions(state, uv));
  assert.equal(result.ok, true);
  assert.equal(result.upgrade.reason, 'rolled-back');
  assert.deepEqual(result.installed, []);
  assert.equal(result.changed, false);
  assert.ok(result.steps.some(step => step.dependency === 'omnigent' && step.status === 'rolled-back'));
  assertWorking(state, OLD, 'rolled back');
  assert.equal(result.maintenancePreservation.ok, true, 'the old copy was checked again');

  const explicit = await installDependencies(worldOptions(state, standInUv(state, { tool: 'fail-after-removal' }), { update: true }));
  assert.equal(explicit.ok, false);
  assert.match(explicit.issues[0], /Installing 0\.23\.0 failed \(Failed to download 'omnigent==0\.23\.0': HTTP status client error \(404 Not Found\) for url \(http:\/\/127\.0\.0\.1:9\)\); the old copy was put back unchanged\. Run pi-omnigent repair --update to try again\. \(OMNIGENT_UPGRADE_PENDING\)/);
  assert.equal(explicit.issues.length, 1, 'the generic installation failure text does not repeat it');
  assertWorking(state, OLD, 'rolled back again');
});

test('a new copy that the guard refuses, or that reports another release, is not kept', async t => {
  for (const [tool, detail] of [['broken-new', /the maintenance guard refused it \(os-error-enoent\)/], ['wrong-version', /it reports 0\.99\.0/]]) {
    const state = world(t), uv = standInUv(state, { tool });
    const result = await installDependencies(worldOptions(state, uv));
    assert.equal(result.ok, true, tool);
    assert.equal(result.upgrade.reason, 'verify-failed', tool);
    assert.match(result.upgrade.detail, detail, tool);
    assert.deepEqual(result.installed, [], tool);
    assertWorking(state, OLD, tool);
    const explicit = await installDependencies(worldOptions(state, standInUv(state, { tool }), { update: true }));
    assert.equal(explicit.ok, false, tool);
    assert.match(explicit.issues[0], /did not pass its checks/, tool);
    assertWorking(state, OLD, `${tool} (explicit)`);
  }
});

test('a replacement that cannot be put back says so plainly and keeps the old copy where it is', async t => {
  if (process.getuid?.() === 0) { t.skip('root ignores directory permissions'); return; }
  const state = world(t);
  const uv = standInUv(state, { tool: 'fail-early' });
  const run = async (command, args, options) => {
    const result = await uv.run(command, args, options);
    if (args[0] === 'tool') fs.chmodSync(path.join(state, 'uv', 'tools'), 0o555);
    return result;
  };
  try {
    const result = await installDependencies(worldOptions(state, { run }));
    assert.equal(result.upgrade.reason, 'rollback-failed');
    assert.equal(result.ok, false, 'this one is an error even at a start of Pi Web');
    assert.match(result.issues.at(-1), /could not be put back automatically.*run pi-omnigent repair, which restores it.*OMNIGENT_UPGRADE_PENDING/);
    assert.equal(markerOf(asideOf(state)), OLD);
  } finally { fs.chmodSync(path.join(state, 'uv', 'tools'), 0o755); }
  const repaired = await installDependencies(worldOptions(state, standInUv(state, { warm: 'fail' })));
  assert.ok(repaired.steps.some(step => step.action === 'recovery' && step.status === 'restored'), 'the next run puts the old copy back first');
  assertWorking(state, OLD, 'restored by the next run');
});

// ---- a process that dies in the middle (SIGKILL), then the next start ------------------------------

function killedMidInstall(state, mode = 'boot') {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(HERE, 'helpers', 'kill-child.mjs'), state, mode], { stdio: ['ignore', 'pipe', 'inherit'] });
    let seen = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('the child never reached the install')); }, 20_000);
    child.stdout.on('data', chunk => {
      seen += chunk;
      if (seen.includes('HANGING')) { clearTimeout(timer); child.kill('SIGKILL'); }
    });
    child.on('close', (code, signal) => resolve({ code, signal, seen }));
  });
}

test('killed in the middle of the install: the next start puts the old copy back and the host has an Omnigent again', async t => {
  const state = world(t);
  const killed = await killedMidInstall(state);
  assert.equal(killed.signal, 'SIGKILL');
  assert.ok(killed.seen.includes('HANGING'));
  // What the kill left: the old copy beside the tool folder, a half-written environment where it was, no launchers.
  assert.equal(markerOf(asideOf(state)), OLD);
  assert.equal(markerOf(toolDir(state)), null);
  assert.equal(working(state).resolves, false);
  assert.equal(replacementInProgress(state), true);
  assert.equal(journal(state).phase, 'installing');

  const uv = standInUv(state, { warm: 'fail' });
  const next = await installDependencies(worldOptions(state, uv));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'restored'));
  assert.equal(next.ok, true);
  assert.equal(next.omnigent.version, OLD, 'the old Omnigent serves again');
  assertWorking(state, OLD, 'recovered');
  assert.equal(next.upgrade.reason, 'rolled-back', 'and the next try waits, with the reason known');
  assert.equal(uv.calls.length, 0, 'the interrupted attempt is not repeated at once');
});

test('killed after uv finished but before the check: the next start keeps the new copy if it passes, no second download', async t => {
  const state = world(t);
  const killed = await killedMidInstall(state);
  assert.equal(killed.signal, 'SIGKILL');
  installEnv(state, NEW); // what uv would have finished writing meanwhile
  const uv = standInUv(state);
  const next = await installDependencies(worldOptions(state, uv));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'committed'));
  assert.equal(next.ok, true);
  assert.equal(uv.calls.length, 0, 'nothing is fetched or installed again');
  assertWorking(state, NEW, 'committed');
  assert.equal('upgrade' in next, false, 'no drift left');
});

test('two starts of Pi Web at once cannot replace the copy twice: the second finds a recovery or waits', async t => {
  const state = world(t);
  await killedMidInstall(state);
  fs.writeFileSync(path.join(state, 'uv', 'tools', '.lock'), '');
  const flock = ['/usr/bin/flock', '/bin/flock', '/opt/homebrew/bin/flock', '/usr/local/bin/flock'].find(item => fs.existsSync(item));
  if (!flock) { t.skip('no flock command on this machine'); return; }
  // uv (the orphan of the killed process) still holds the tool folder's lock: the new start refuses to touch it.
  const uv = standInUv(state);
  const run = async (command, args, options) => (command === flock ? { code: 75 } : uv.run(command, args, options));
  const refused = await installDependencies(worldOptions(state, { run }));
  assert.equal(refused.ok, false);
  assert.match(refused.issues[0], /being replaced by another process/);
  assert.equal(markerOf(asideOf(state)), OLD, 'the old copy is where it was');
});

// ---- a damaged copy goes the same safe way ------------------------------------------------------

test('a managed copy with a missing or unreadable core distribution is replaced, not left as a permanent guard failure', async t => {
  for (const damaged of ['missing-core-distribution', 'no-metadata', 'unreadable-distribution']) {
    const state = world(t, NEW, { damaged });
    const uv = standInUv(state);
    const result = await installDependencies(worldOptions(state, uv));
    assert.equal(result.ok, true, `${damaged}: ${JSON.stringify(result.issues)}`);
    assert.deepEqual(uv.calls.map(call => call.args.slice(0, 2).join(' ')), ['pip install', 'tool install'], damaged);
    assert.deepEqual(result.upgrade, { state: 'applied', from: NEW, to: NEW, damage: damaged === 'no-metadata' ? 'missing-core-distribution' : damaged }, damaged);
    assertWorking(state, NEW, damaged);
    assert.equal(fs.existsSync(path.join(toolDir(state), 'lib', 'python3.12', 'site-packages', 'stray-1.0.dist-info')), false, 'a fresh environment has no stray folder');
  }
});

test('a damaged copy that cannot be replaced yet says why next to the guard\'s refusal', async t => {
  const state = world(t, NEW, { damaged: 'missing-core-distribution' });
  const result = await installDependencies(worldOptions(state, standInUv(state), { inUse: async () => ({ inUse: true, known: true, blockers: [{ pid: 41, program: 'bin/python', host: true }], blockerCount: 1 }) }));
  assert.equal(result.ok, false);
  assert.equal(result.maintenancePreservation.code, 'MAINTENANCE_PRESERVATION_REQUIRED');
  assert.equal(result.upgrade.reason, 'in-use');
  assert.equal(result.upgrade.damage, 'missing-core-distribution');
  assert.deepEqual(result.upgrade.blockers, [{ pid: 41, program: 'bin/python', host: true }]);
  assert.match(result.issues.at(-1), /also damaged \(its core metadata is missing\)/);
  assert.match(result.issues.at(-1), /pid 41 \(host, bin\/python\)/);
  assertWorking(state, NEW, 'untouched');
});

test('a copy the plugin did not install (no receipt naming omnigent) stays fail-closed, however broken', async t => {
  const state = world(t, NEW, { damaged: 'missing-core-distribution', receipt: false });
  const uv = standInUv(state);
  const result = await installDependencies(worldOptions(state, uv));
  assert.equal(result.ok, false);
  assert.equal(result.maintenancePreservation.code, 'MAINTENANCE_PRESERVATION_REQUIRED');
  assert.equal(uv.calls.length, 0, 'nothing was downloaded, moved or installed');
  assert.equal('upgrade' in result, false);
  assert.equal(fs.existsSync(asideOf(state)), false);

  const foreign = world(t, NEW, { damaged: 'missing-core-distribution' });
  const away = await installDependencies(worldOptions(foreign, standInUv(foreign), {
    discover: async () => ({ ...(await discoverFrom(foreign)()), omnigent: { available: true, path: '/usr/local/bin/omnigent', version: NEW, python: '/opt/omnigent/bin/python' } }) }));
  assert.equal(away.ok, false, 'an image Omnigent outside the state directory is never the plugin\'s to repair');
  assert.equal(fs.existsSync(asideOf(foreign)), false);
});
