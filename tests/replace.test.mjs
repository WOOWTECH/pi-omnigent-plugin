import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installDependencies, runCommand } from '../src/installer.mjs';
import {
  KEPT_MAX_AGE_MS, RETRY_AFTER_MS, acceptAside, asideDir, clearAttempt, dropAside, findFlock, holdForRollback, keepAside, keptReplacement, putBack, readAttempt,
  recentFailure, recoverInterrupted, releasePrevious, replacementInProgress, restorePrevious, setAside, startReplacement, summarizeUvError, toolLockHeld,
  warmCache, warmupMode, writeAttempt,
} from '../src/replace.mjs';
import {
  NEW, OLD, asideOf, discardOf, discoverFrom, guardFrom, installEnv, launcher, markerOf, previousOf, standInUv, toolDir, worldOptions, working,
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
// Never none: either release works, and nothing of a replacement is left lying around. `kept` is the release of
// the old copy that waits as the way back (omnigent.previous); without it no such copy is there.
function assertWorking(state, version, why, { kept = null } = {}) {
  const now = working(state);
  assert.equal(now.resolves, true, `${why}: the launcher must resolve`);
  assert.equal(now.version, version, `${why}: the working release`);
  assert.equal(working(state).version, markerOf(toolDir(state)));
  for (const name of ['omnigent', 'omni']) assert.equal(fs.readlinkSync(launcher(state, name)), path.join(toolDir(state), 'bin', name), `${why}: ${name} launcher`);
  assert.deepEqual(dirs(state), kept ? ['omnigent', 'omnigent.previous'] : ['omnigent'], `${why}: no aside or discard copy is left${kept ? ', the previous copy is kept' : ''}`);
  if (kept) assert.equal(markerOf(previousOf(state)), kept, `${why}: the kept copy is the old release`);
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
  assert.deepEqual(Object.keys(again.swap).sort(), ['commit', 'keep', 'rollback']);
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
    assert.equal(readAttempt(state), null, `${live}: an interrupted replacement is not a failed one, so nothing holds back the next try`);
    if (live === 'absent') assert.equal(calls, 0);
  }
});

test('an interrupted replacement whose new copy is complete and passes its checks is kept, and the old one is kept as the way back', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'committed' });
  assertWorking(state, NEW, 'committed', { kept: OLD });
  assert.deepEqual(keptReplacement(state) && [keptReplacement(state).from, keptReplacement(state).to], [OLD, NEW]);
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'none' }, 'a second start finds nothing to do');
});

test('recovery waits for a uv that is still working in the tool folder instead of racing it', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  fs.writeFileSync(path.join(state, 'uv', 'tools', '.lock'), '');
  const flock = findFlock();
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
  const flock = findFlock();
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

test('a replacement fetches first, installs offline, keeps the old copy last as the way back, and ends with the new copy working', async t => {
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
  assertWorking(state, NEW, 'replaced', { kept: OLD });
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
  assertWorking(state, NEW, 'replaced', { kept: OLD });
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
  assertWorking(state, NEW, 'replaced', { kept: OLD });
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
  assert.match(explicit.issues[0], /Installing 0\.23\.0 failed \(Failed to download 'omnigent==0\.23\.0': HTTP status client error \(404 Not Found\) for url \(http:\/\/127\.0\.0\.1:9\)\); the old copy was put back unchanged\. Run pi-omnigent repair --update to try again\. Run it in an ordinary terminal, not inside a conversation on the plugin's host\. \(OMNIGENT_UPGRADE_PENDING\)/);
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

  // The download fails this time: the old copy that recovery put back is the one that serves, and what is recorded is this download.
  const uv = standInUv(state, { warm: 'fail' });
  const next = await installDependencies(worldOptions(state, uv));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'restored'));
  assert.equal(next.ok, true);
  assert.equal(next.omnigent.version, OLD, 'the old Omnigent serves again');
  assertWorking(state, OLD, 'recovered');
  assert.equal(next.upgrade.reason, 'download-failed', 'the attempt that failed is the new download, not the one that was killed');
  assert.deepEqual(uv.calls.map(call => call.args[0]), ['pip'], 'a killed attempt is not a failed one: the same start tried again at once');
});

test('killed in the middle of the install: the same start recovers, replaces again, and no six-hour wait is recorded', async t => {
  const state = world(t);
  await killedMidInstall(state);
  const uv = standInUv(state);
  const next = await installDependencies(worldOptions(state, uv));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'restored'));
  assert.equal(next.ok, true);
  assert.deepEqual(next.upgrade, { state: 'applied', from: OLD, to: NEW });
  assert.deepEqual(uv.calls.map(call => call.args.slice(0, 2).join(' ')), ['pip install', 'tool install']);
  assert.equal(readAttempt(state), null, 'an interrupted replacement leaves no record that holds back the next try');
  assertWorking(state, NEW, 'replaced again', { kept: OLD });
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
  assertWorking(state, NEW, 'committed', { kept: OLD });
  assert.equal('upgrade' in next, false, 'no drift left');
});

test('two starts of Pi Web at once cannot replace the copy twice: the second finds a recovery or waits', async t => {
  const state = world(t);
  await killedMidInstall(state);
  fs.writeFileSync(path.join(state, 'uv', 'tools', '.lock'), '');
  const flock = findFlock({ PATH: '' });
  if (!flock) { t.skip('no flock command on this machine'); return; }
  // uv (the orphan of the killed process) still holds the tool folder's lock: the new start refuses to touch it.
  const uv = standInUv(state);
  const run = async (command, args, options) => (command === flock ? { code: 75 } : uv.run(command, args, options));
  const refused = await installDependencies(worldOptions(state, { run }, { recovery: { lockWaitMs: 20, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 10)); } } }));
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
    // The copy that was replaced is the same release and damaged: it is no way back to anything, so nothing is kept.
    assertWorking(state, NEW, damaged, {});
    assert.equal(keptReplacement(state), null, damaged);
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

// ---- where flock is, and what "no answer" means (the plugin's lock on uv's tool folder) --------------

test('flock is looked for on PATH first (absolute entries only), then in the kit\'s own bin folder, then in the usual places', t => {
  const root = scratch(t);
  const make = (...parts) => {
    const file = path.join(root, ...parts, 'flock');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
    return file;
  };
  const onPath = make('on-path'), kit = make('kit', 'bin');
  fs.mkdirSync(path.join(root, 'plain', 'flock'), { recursive: true }); // a folder called flock is no command
  fs.mkdirSync(path.join(root, 'plain2'), { recursive: true });
  fs.writeFileSync(path.join(root, 'plain2', 'flock'), '#!/bin/sh\n', { mode: 0o644 }); // not executable
  const env = { PATH: ['relative/dir', '', path.join(root, 'plain'), path.join(root, 'plain2'), path.dirname(onPath)].join(path.delimiter), PI_AGENT_HOME: path.join(root, 'kit') };
  assert.equal(findFlock(env), onPath, 'PATH is searched first, as the shell would, skipping what is no command');
  assert.equal(findFlock({ ...env, PATH: 'relative/dir' }), kit, 'then the Pi Agent kit\'s bin folder, where its stand-in for the Mac is');
  const usual = ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'].map(directory => path.join(directory, 'flock')).find(file => fs.existsSync(file)) ?? null;
  assert.equal(findFlock({ PATH: 'relative/dir' }), usual, 'then the usual places, and null when there is none');
  assert.equal(findFlock({}), usual);
  assert.equal(findFlock(undefined), findFlock(process.env));
});

test('uv\'s lock has three answers, held, free and cannot-tell, and a missing answer is never read as free', async t => {
  const state = path.join(scratch(t), 'state'), lock = path.join(state, 'uv', 'tools', '.lock'), flock = '/stand-in/flock';
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const asked = [];
  const answering = code => async (command, args) => { asked.push([command, ...args]); return { code }; };
  assert.equal(await toolLockHeld(state, answering(0), { flock: null }), false, 'no lock file: uv never ran here, whatever flock is');
  assert.deepEqual(asked, [], 'and nothing was run');
  fs.writeFileSync(lock, '');
  assert.equal(await toolLockHeld(state, answering(75), { flock }), true);
  assert.equal(await toolLockHeld(state, answering(0), { flock }), false);
  assert.deepEqual(asked[0], [flock, '-n', '-E', '75', lock, 'true']);
  assert.equal(await toolLockHeld(state, answering(1), { flock }), null, 'flock itself failed (it could not open the file)');
  assert.equal(await toolLockHeld(state, answering(127), { flock }), null);
  assert.equal(await toolLockHeld(state, async () => ({ code: null, error: 'TIMEOUT' }), { flock }), null);
  assert.equal(await toolLockHeld(state, async () => { throw new Error('boom'); }, { flock }), null);
  assert.equal(await toolLockHeld(state, answering(0), { flock: null }), null, 'a lock file and no flock command at all');
  assert.equal(await toolLockHeld(state, undefined, { flock }), null);
});

test('flock is found where the kit puts it on a Mac, with an empty PATH, and the answer it gives is the one that counts', { skip: !findFlock() && 'no flock command on this machine' }, async t => {
  const root = scratch(t), state = path.join(root, 'state'), kit = path.join(root, 'kit'), lock = path.join(state, 'uv', 'tools', '.lock');
  fs.mkdirSync(path.join(kit, 'bin'), { recursive: true });
  // The kit's stand-in takes the same words (flock -n -E code file command...); this one hands them to the real flock.
  fs.writeFileSync(path.join(kit, 'bin', 'flock'), `#!/bin/sh\nexec ${findFlock()} "$@"\n`, { mode: 0o755 });
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, '');
  const env = { PATH: '', PI_AGENT_HOME: kit };
  assert.equal(findFlock(env), path.join(kit, 'bin', 'flock'));
  assert.equal(await toolLockHeld(state, runCommand, { env }), false, 'free');
  const holder = spawn(findFlock(), ['-o', lock, '-c', 'echo HELD; exec sleep 100'], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  t.after(() => { try { process.kill(-holder.pid, 'SIGKILL'); } catch { /* gone */ } });
  await new Promise((resolve, reject) => { holder.stdout.once('data', resolve); holder.once('error', reject); });
  assert.equal(await toolLockHeld(state, runCommand, { env }), true, 'held, through the kit\'s command');
});

test('with no flock command recovery cannot tell whether uv still works there: it waits, then refuses, and moves nothing', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  fs.writeFileSync(path.join(state, 'uv', 'tools', '.lock'), '');
  const sleeps = [];
  const unknown = await recoverInterrupted({ stateDir: state, run: standInUv(state).run, flock: null, lockWaitMs: 5, verifyLive: async () => assert.fail('nothing is judged while it is not known'),
    sleep: async ms => { sleeps.push(ms); await new Promise(resolve => setTimeout(resolve, 10)); } });
  assert.equal(unknown.state, 'busy');
  assert.equal(unknown.unknown, true);
  assert.match(unknown.detail, /cannot be told/);
  assert.ok(sleeps.length >= 1, 'it waited before giving up');
  assert.equal(markerOf(asideOf(state)), OLD, 'the old copy is where it was');
  // uv never ran here (no lock file): there is nothing to wait for, and no flock command is needed to know it.
  const clean = world(t);
  setAside(clean, { from: OLD, to: NEW });
  assert.deepEqual(await recoverInterrupted({ stateDir: clean, run: standInUv(clean).run, flock: null, verifyLive: async () => false }), { state: 'restored' });
  assertWorking(clean, OLD, 'restored');

  const refused = world(t);
  await killedMidInstall(refused);
  fs.writeFileSync(path.join(refused, 'uv', 'tools', '.lock'), '');
  const uv = standInUv(refused);
  const result = await installDependencies(worldOptions(refused, uv, { recovery: { flock: null, lockWaitMs: 5, sleep: async () => { await new Promise(resolve => setTimeout(resolve, 10)); } } }));
  assert.equal(result.ok, false);
  assert.match(result.issues[0], /no flock command was found/);
  assert.match(result.issues[0], /pi-omnigent repair/);
  assert.equal(uv.calls.length, 0);
  assert.equal(markerOf(asideOf(refused)), OLD);
});

// ---- the record of an earlier failure is read, not rewritten (the back-off window does not slide) --------

test('a start that is blocked by the record of an earlier failure leaves that record as it is, so the window ends when it was meant to', async t => {
  const state = world(t);
  const file = path.join(state, 'replace', 'attempt.json');
  const failedAt = Date.now() - 5 * 3_600_000;
  writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason: 'verify-failed', detail: 'it reports 0.99.0' }, () => failedAt);
  const before = fs.readFileSync(file, 'utf8');
  for (let start = 1; start <= 3; start++) {
    const uv = standInUv(state);
    const result = await installDependencies(worldOptions(state, uv));
    assert.equal(result.upgrade.reason, 'verify-failed', `start ${start}`);
    assert.equal(result.upgrade.detail, 'it reports 0.99.0');
    assert.equal(uv.calls.length, 0, `start ${start}: not tried again`);
    assert.equal(fs.readFileSync(file, 'utf8'), before, `start ${start}: attempt.json is byte for byte what the failure wrote`);
  }
  assert.equal(readAttempt(state).at, failedAt, 'it still says when the attempt failed');
  // Six hours after the failure (not after the last start) the next start tries again, and this time it works.
  writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason: 'verify-failed', detail: 'it reports 0.99.0' }, () => Date.now() - 6 * 3_600_000 - 1000);
  const uv = standInUv(state);
  const later = await installDependencies(worldOptions(state, uv));
  assert.deepEqual(later.upgrade, { state: 'applied', from: OLD, to: NEW });
  assert.equal(uv.calls.length, 2, 'fetched and installed');
  assert.equal(readAttempt(state), null);
});

test('a failure that is new is recorded with its own time, also when an older record of the same upgrade expired', async t => {
  const state = world(t);
  writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason: 'download-failed', detail: 'old' }, () => Date.now() - 3_600_000);
  const before = Date.now();
  const result = await installDependencies(worldOptions(state, standInUv(state, { warm: 'fail' })));
  assert.equal(result.upgrade.reason, 'download-failed');
  assert.match(result.upgrade.detail, /Connection refused/);
  const record = readAttempt(state);
  assert.ok(record.at >= before, 'the new failure starts its own window');
  assert.match(record.detail, /Connection refused/);
});

// ---- the old copy is kept as the way back --------------------------------------------------------------

test('keepAside moves the old copy to omnigent.previous with a record of what it was, and the next accepted copy takes its place', async t => {
  const state = world(t);
  assert.equal((await keepAside(state)).ok, false, 'nothing is set aside');
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  const keptAt = Date.parse('2026-12-18T10:00:00Z');
  assert.deepEqual(await keepAside(state, { now: () => keptAt }), { ok: true });
  assertWorking(state, NEW, 'kept', { kept: OLD });
  assert.equal(replacementInProgress(state), false, 'a kept copy is not a replacement in progress');
  assert.deepEqual(keptReplacement(state), { from: OLD, to: NEW, keptAt });
  const record = JSON.parse(fs.readFileSync(path.join(state, 'replace', 'previous.json'), 'utf8'));
  assert.deepEqual(record.links.map(link => link.name).sort(), ['omni', 'omnigent']);
  // The next replacement: the copy it replaces is kept and the one kept before is gone, once the new one is accepted.
  setAside(state, { from: NEW, to: '0.24.0' });
  assert.equal(markerOf(previousOf(state)), OLD, 'while the next copy is only being installed, the kept one stays');
  installEnv(state, '0.24.0');
  assert.deepEqual(await keepAside(state, { now: () => keptAt + 1 }), { ok: true });
  assert.equal(markerOf(previousOf(state)), NEW);
  assert.deepEqual(dirs(state), ['omnigent', 'omnigent.previous']);
  assert.deepEqual(keptReplacement(state), { from: NEW, to: '0.24.0', keptAt: keptAt + 1 });
});

test('releasePrevious deletes the kept copy and its record, and with nothing kept only says so', async t => {
  const state = world(t);
  assert.deepEqual(await releasePrevious(state), { ok: true, released: false });
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  await keepAside(state);
  assert.deepEqual(await releasePrevious(state), { ok: true, released: true });
  assertWorking(state, NEW, 'released');
  assert.equal(keptReplacement(state), null);
  assert.equal(fs.existsSync(path.join(state, 'replace', 'previous.json')), false);
  assert.deepEqual(await releasePrevious(state), { ok: true, released: false });
});

test('a kept copy that no host ever connected from is released by the first start after a week, and not before', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  const keptAt = Date.now();
  await keepAside(state, { now: () => keptAt });
  const options = at => ({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state), now: () => at });
  assert.deepEqual(await recoverInterrupted(options(keptAt + KEPT_MAX_AGE_MS - 1)), { state: 'none' });
  assertWorking(state, NEW, 'a week less a millisecond', { kept: OLD });
  assert.deepEqual(await recoverInterrupted(options(keptAt + KEPT_MAX_AGE_MS)), { state: 'none' });
  assertWorking(state, NEW, 'a week', {});
  assert.equal(KEPT_MAX_AGE_MS, 7 * 24 * 3_600_000);
  // A kept copy whose record is gone is dated by the folder, and named by it: it says which release it is, and what replaced it is what is live.
  const lost = world(t);
  setAside(lost, { from: OLD, to: NEW });
  installEnv(lost, NEW);
  await keepAside(lost);
  fs.unlinkSync(path.join(lost, 'replace', 'previous.json'));
  const found = keptReplacement(lost);
  assert.deepEqual([found.from, found.to], [OLD, NEW]);
  assert.ok(Math.abs(found.keptAt - Date.now()) < 60_000);
  // A record that names nothing (blank strings) is read the same way.
  fs.writeFileSync(path.join(lost, 'replace', 'previous.json'), JSON.stringify({ schema: 1, keptAt: new Date(found.keptAt).toISOString(), from: '', to: '', links: [] }));
  assert.deepEqual([keptReplacement(lost).from, keptReplacement(lost).to], [OLD, NEW]);
  // and a record that names them is not second-guessed
  fs.writeFileSync(path.join(lost, 'replace', 'previous.json'), JSON.stringify({ schema: 1, keptAt: new Date(found.keptAt).toISOString(), from: '0.15.0', to: '0.19.0', links: [] }));
  assert.deepEqual([keptReplacement(lost).from, keptReplacement(lost).to], ['0.15.0', '0.19.0']);
});

test('restorePrevious swaps the kept copy back for the live one, with the launcher links, and leaves nothing to put back again', async t => {
  const state = world(t);
  assert.equal((await restorePrevious(state)).ok, false, 'nothing kept');
  assertWorking(state, OLD, 'untouched');
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  await keepAside(state);
  for (const name of ['omnigent', 'omni']) fs.unlinkSync(launcher(state, name)); // links that point somewhere else are made right again
  fs.symlinkSync('/nowhere', launcher(state, 'omnigent'));
  assert.deepEqual(await restorePrevious(state), { ok: true });
  assertWorking(state, OLD, 'back');
  assert.equal(keptReplacement(state), null);
  assert.equal(fs.existsSync(path.join(state, 'replace', 'previous.json')), false);
  assert.equal(replacementInProgress(state), false);
  assert.equal((await restorePrevious(state)).ok, false, 'and only once');
});

test('restorePrevious refuses while a replacement is still waiting to be finished', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  await keepAside(state);
  setAside(state, { from: NEW, to: '0.24.0' });
  const refused = await restorePrevious(state);
  assert.equal(refused.ok, false);
  assert.match(refused.detail, /still waiting/);
  assert.equal(markerOf(previousOf(state)), OLD, 'the kept copy is where it was');
});

test('an interrupted rollback is finished or undone by the ordinary recovery: the kept copy is never lost', async t => {
  // What restorePrevious leaves when it is killed after moving the kept copy beside the tool folder: the old copy
  // set aside, with its journal. A live copy that still verifies wins and the old one is kept again; none puts it back.
  for (const live of ['verified', 'absent']) {
    const state = world(t);
    setAside(state, { from: OLD, to: NEW });
    installEnv(state, NEW);
    await keepAside(state);
    fs.renameSync(previousOf(state), asideOf(state));
    fs.writeFileSync(path.join(state, 'replace', 'journal.json'), JSON.stringify({ schema: 1, phase: 'installing', from: NEW, to: OLD, rollback: true, links: [] }));
    if (live === 'absent') fs.rmSync(toolDir(state), { recursive: true });
    const recovered = await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) });
    if (live === 'verified') { assert.equal(recovered.state, 'committed'); assertWorking(state, NEW, live, { kept: OLD }); }
    else { assert.equal(recovered.state, 'restored'); assertWorking(state, OLD, live); }
  }
});

// One kind of rename made to fail the way a permission change or a full disk would. `fails(from, to)` picks the renames; every
// other one is done. Undone by the returned function, and at the end of the test whatever happens.
function failRenames(t, fails, code = 'EACCES') {
  const original = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (fails(String(from), String(to))) throw Object.assign(new Error(`${code}: simulated`), { code });
    return original(from, to);
  };
  const restore = () => { fs.renameSync = original; };
  t.after(restore);
  return restore;
}
const previousRecord = state => JSON.parse(fs.readFileSync(path.join(state, 'replace', 'previous.json'), 'utf8'));
const DAY = 24 * 3_600_000;

test('an interrupted way back leaves the kept copy under its own record: the release it is, the release that replaced it, and its own week', async t => {
  // 1. what restorePrevious leaves when its first move out of the way fails (the live copy cannot be renamed): the kept copy
  //    waits beside the tool folder, with the journal of the way back; the live copy still verifies, so recovery keeps the kept copy again.
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  const keptAt = Date.now() - 3 * DAY;
  await keepAside(state, { now: () => keptAt });
  assert.deepEqual([previousRecord(state).from, previousRecord(state).to], [OLD, NEW]);
  const restore = failRenames(t, from => from === toolDir(state));
  const stopped = await restorePrevious(state);
  restore();
  assert.equal(stopped.ok, false);
  assert.equal(journal(state).rollback, true, 'the journal says the copy beside the tool folder is the kept one');
  assert.deepEqual([journal(state).from, journal(state).to], [NEW, OLD], 'from is what is live, to is what goes live');
  assert.equal(markerOf(asideOf(state)), OLD);
  assert.equal(replacementInProgress(state), true);
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'committed' });
  assertWorking(state, NEW, 'recovered', { kept: OLD });
  const record = previousRecord(state);
  assert.deepEqual([record.from, record.to], [OLD, NEW], 'the kept copy is the old release, replaced by the new one: not the other way round');
  assert.equal(record.keptAt, new Date(keptAt).toISOString(), 'it keeps the week it had');
  assert.deepEqual([keptReplacement(state).from, keptReplacement(state).to], [OLD, NEW]);
  // and it still is a way back: going back again works and lands on the old release
  assert.deepEqual(await restorePrevious(state), { ok: true });
  assertWorking(state, OLD, 'back');

  // 2. a journal that an earlier build wrote for the same swap (no flag, the direction the other way round) is read by what the copy is.
  const legacy = world(t);
  setAside(legacy, { from: OLD, to: NEW });
  installEnv(legacy, NEW);
  await keepAside(legacy);
  fs.renameSync(previousOf(legacy), asideOf(legacy));
  fs.unlinkSync(path.join(legacy, 'replace', 'previous.json'));
  fs.writeFileSync(path.join(legacy, 'replace', 'journal.json'), JSON.stringify({ schema: 1, phase: 'installing', from: NEW, to: OLD, links: [] }));
  assert.equal((await recoverInterrupted({ stateDir: legacy, run: standInUv(legacy).run, verifyLive: verifyFrom(legacy) })).state, 'committed');
  assert.deepEqual([previousRecord(legacy).from, previousRecord(legacy).to], [OLD, NEW]);
  // and a journal whose direction is wrong in the other way is corrected the same way
  const reversed = world(t);
  setAside(reversed, { from: NEW, to: OLD }); // says the aside copy is NEW; it is OLD
  installEnv(reversed, NEW);
  await keepAside(reversed);
  assert.deepEqual([previousRecord(reversed).from, previousRecord(reversed).to], [OLD, NEW]);
});

test('every place the way back can stop ends with the kept copy kept or put back, and its record right', async t => {
  // restorePrevious stopped by a fault at each of its moves in turn (what a kill leaves is the same: the moves that were done,
  // and none after). Then the ordinary recovery. Either the old release is live and nothing is kept, or the new one is live
  // and the old one is kept, as what it is.
  for (const point of ['the journal', 'the kept copy beside the tool folder', 'the live copy out of the way', 'the kept copy into place']) {
    const state = world(t);
    setAside(state, { from: OLD, to: NEW });
    installEnv(state, NEW);
    const keptAt = Date.now() - 2 * DAY;
    await keepAside(state, { now: () => keptAt });
    const fails = {
      'the journal': (from, to) => to === path.join(state, 'replace', 'journal.json'),
      'the kept copy beside the tool folder': (from, to) => to === asideOf(state),
      'the live copy out of the way': (from, to) => from === toolDir(state) && to === discardOf(state),
      'the kept copy into place': (from, to) => from === asideOf(state) && to === toolDir(state),
    }[point];
    const restore = failRenames(t, fails);
    const result = await restorePrevious(state);
    restore();
    assert.equal(result.ok, false, point);
    const recovered = await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) });
    if (point === 'the live copy out of the way' || point === 'the kept copy beside the tool folder' || point === 'the journal') {
      // the new copy is still live and good
      assert.ok(['none', 'committed'].includes(recovered.state), `${point}: ${recovered.state}`);
      assertWorking(state, NEW, point, { kept: OLD });
      assert.deepEqual([previousRecord(state).from, previousRecord(state).to], [OLD, NEW], point);
      assert.equal(previousRecord(state).keptAt, new Date(keptAt).toISOString(), `${point}: its own week`);
    } else {
      // the live copy was moved out of the way and the kept one could not be moved in: recovery puts the kept copy in
      assert.equal(recovered.state, 'restored', point);
      assertWorking(state, OLD, point);
    }
  }
});

test('an explicit update at the release that is installed reinstalls it, deletes the copy it replaced, and leaves an older kept copy as it was, with its own week', async t => {
  const state = world(t);
  assert.equal((await installDependencies(worldOptions(state, standInUv(state)))).ok, true);
  assertWorking(state, NEW, 'replaced', { kept: OLD });
  const file = path.join(state, 'replace', 'previous.json');
  fs.writeFileSync(file, JSON.stringify({ ...previousRecord(state), keptAt: new Date(Date.now() - 3 * DAY).toISOString() }));
  const before = fs.readFileSync(file, 'utf8');
  const uv = standInUv(state);
  const again = await installDependencies(worldOptions(state, uv, { update: true }));
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  assert.deepEqual(uv.calls.map(call => call.args.slice(0, 2).join(' ')), ['pip install', 'tool install'], 'the release was installed again');
  assertWorking(state, NEW, 'reinstalled', { kept: OLD });
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'the record of the older copy is the file it was, with the week it had');
  assert.deepEqual(again.warnings, [], 'nothing to warn about: the copy that was replaced is the same release and is no way back');
  assert.deepEqual(await restorePrevious(state), { ok: true });
  assertWorking(state, OLD, 'the way back still leads to the older release');

  // without an older kept copy nothing is kept at all
  const plain = world(t, NEW);
  const result = await installDependencies(worldOptions(plain, standInUv(plain), { update: true }));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assertWorking(plain, NEW, 'reinstalled', {});
  assert.equal(keptReplacement(plain), null);
  assert.equal((await restorePrevious(plain)).ok, false, 'so there is nothing to go back to');
});

test('recovery that finishes an interrupted reinstall of the installed release deletes the copy it replaced and leaves the older kept copy alone', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  await keepAside(state);
  const file = path.join(state, 'replace', 'previous.json');
  const before = fs.readFileSync(file, 'utf8');
  setAside(state, { from: NEW, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'committed' });
  assertWorking(state, NEW, 'committed', { kept: OLD });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
  // and when the reinstall did not get anywhere the copy that was set aside is put back, the kept one is not touched either
  setAside(state, { from: NEW, to: NEW });
  assert.equal((await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) })).state, 'restored');
  assertWorking(state, NEW, 'put back', { kept: OLD });
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('acceptAside keeps the old copy, except one that is no way back; and says why not, or why it could not', async t => {
  const state = world(t);
  assert.deepEqual(await acceptAside(state), { ok: false, detail: 'there is no old copy to keep' });
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await acceptAside(state), { ok: true, kept: true });
  assertWorking(state, NEW, 'kept', { kept: OLD });
  setAside(state, { from: NEW, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await acceptAside(state), { ok: true, kept: false, why: 'same-release' });
  assertWorking(state, NEW, 'the same release', { kept: OLD });
  const damaged = world(t, OLD, { damaged: 'missing-core-distribution' });
  setAside(damaged, { from: OLD, to: NEW });
  installEnv(damaged, NEW);
  assert.deepEqual(await acceptAside(damaged), { ok: true, kept: false, why: 'damaged' });
  assertWorking(damaged, NEW, 'a damaged old copy', {});
  // a copy of the way back is always kept again, whatever it looks like
  const back = world(t);
  setAside(back, { from: OLD, to: NEW });
  installEnv(back, NEW);
  await keepAside(back);
  assert.deepEqual(await restorePrevious(back), { ok: true });
  assertWorking(back, OLD, 'back');
  assert.deepEqual([keptReplacement(back)], [null]);
});

test('a damaged old copy is not kept as the way back: the guard would refuse it once it was back', async t => {
  const state = world(t, OLD, { damaged: 'missing-core-distribution' });
  const result = await installDependencies(worldOptions(state, standInUv(state)));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assertWorking(state, NEW, 'replaced', {});
  assert.equal(keptReplacement(state), null);
});

test('an old copy that cannot be kept is said so in the result and in the steps, waits beside the tool folder, and is kept by the next start', async t => {
  const state = world(t);
  const restore = failRenames(t, (from, to) => from === asideOf(state) && to === previousOf(state));
  const result = await installDependencies(worldOptions(state, standInUv(state)));
  assert.equal(result.ok, true, 'the new copy is installed and works: this is not a failure of the install');
  assert.equal(working(state).version, NEW);
  assert.equal(result.warnings.length, 1, JSON.stringify(result.warnings));
  assert.equal(result.warnings[0], 'Omnigent 0.23.0 is installed and working, but the old copy (0.16.0) still waits beside the tool folder: the old copy could not be kept as the way back (EACCES). The next start of Pi Web, or pi-omnigent repair, tries again; pi-omnigent repair --rollback is not available until then.');
  assert.ok(result.steps.some(step => step.dependency === 'omnigent' && step.action === 'keep' && step.status === 'failed'));
  assert.equal(markerOf(asideOf(state)), OLD);
  assert.equal(keptReplacement(state), null);
  assert.equal(journal(state).phase, 'installing');
  restore();
  const next = await installDependencies(worldOptions(state, standInUv(state)));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'committed'));
  assert.deepEqual(next.warnings, []);
  assertWorking(state, NEW, 'kept by the next start', { kept: OLD });
  assert.deepEqual([keptReplacement(state).from, keptReplacement(state).to], [OLD, NEW]);
});

test('recovery that finds the new copy good but cannot keep the old one says so, and the old copy stays where it is', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  const restore = failRenames(t, (from, to) => from === asideOf(state) && to === previousOf(state));
  const recovered = await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) });
  assert.deepEqual(recovered, { state: 'committed', kept: false, detail: 'the old copy could not be kept as the way back (EACCES)' });
  assert.equal(markerOf(asideOf(state)), OLD);
  assert.equal(working(state).version, NEW, 'the live copy is what runs');
  // the same through a start of the installation: a warning, the step, and ok
  const result = await installDependencies(worldOptions(state, standInUv(state)));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.warnings.length, 1);
  assert.match(result.warnings[0], /^Omnigent 0\.23\.0 is installed and working, but the old copy still waits beside the tool folder: the old copy could not be kept as the way back \(EACCES\)\. /, 'the release of the old copy is not known here: recovery only knows the journal');
  assert.ok(result.steps.some(step => step.action === 'keep' && step.status === 'failed'));
  restore();
  assert.deepEqual(await recoverInterrupted({ stateDir: state, run: standInUv(state).run, verifyLive: verifyFrom(state) }), { state: 'committed' });
  assertWorking(state, NEW, 'kept', { kept: OLD });
});

test('keepAside that cannot move the old copy changes nothing: the copy and its journal stay', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  const restore = failRenames(t, (from, to) => to === previousOf(state));
  const failed = await keepAside(state);
  restore();
  assert.deepEqual(failed, { ok: false, detail: 'the old copy could not be kept as the way back (EACCES)' });
  assert.equal(markerOf(asideOf(state)), OLD);
  assert.equal(journal(state).phase, 'installing');
  assert.equal(keptReplacement(state), null);
  assert.deepEqual(await keepAside(state), { ok: true }, 'and it works once the fault is gone');
  assert.deepEqual(await keepAside(state), { ok: false, detail: 'there is no old copy to keep' });
  // a drop that cannot remove the old copy says so too
  const other = world(t);
  setAside(other, { from: OLD, to: NEW });
  installEnv(other, NEW);
  const stuck = failRenames(t, (from, to) => to === discardOf(other));
  assert.deepEqual(await dropAside(other), { ok: false, detail: 'the old copy could not be removed (EACCES)' });
  stuck();
  assert.equal(markerOf(asideOf(other)), OLD);
});

test('an explicit update that finds an old copy still waiting downloads nothing and says which command finishes it', async t => {
  const state = world(t);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  failRenames(t, (from, to) => from === asideOf(state) && to === previousOf(state));
  const uv = standInUv(state);
  // `update: true` at the release that is installed: recovery commits and cannot keep the old copy; the update then finds it waiting.
  const result = await installDependencies(worldOptions(state, uv, { update: true }));
  assert.equal(uv.calls.filter(call => call.args[0] === 'pip').length, 0, 'nothing is downloaded while an old copy waits');
  assert.equal(uv.calls.filter(call => call.args[0] === 'tool').length, 0, 'and nothing is installed');
  assert.equal(result.ok, false);
  assert.equal(result.upgrade.reason, 'copy-waiting');
  assert.notEqual(result.upgrade.reason, 'rolled-back');
  assert.match(result.issues.at(-1), /was not installed because an earlier replacement was not finished: its old copy still waits beside the tool folder\. Run pi-omnigent repair, which finishes or undoes it, then run pi-omnigent repair --update again\./);
  assert.ok(!result.issues.some(issue => /put back unchanged/.test(issue)), 'the old text of a copy that was put back is not given for a copy that was never moved');
  assert.equal(markerOf(asideOf(state)), OLD, 'the waiting copy was not touched');
  assert.equal(working(state).version, NEW);
  // startReplacement says the same in its own words
  const refused = await startReplacement({ stateDir: state, run: standInUv(state).run, uv: '/stand-in/uv', env: {}, pinned: '0.24.0', from: NEW });
  assert.deepEqual(refused, { ok: false, reason: 'copy-waiting', detail: 'an earlier old copy is still waiting to be put back or removed' });
  // setAside is the one that is refused when it is asked directly
  assert.deepEqual(setAside(state, { from: NEW, to: '0.24.0' }), { ok: false, waiting: true, detail: 'an earlier old copy is still waiting to be put back or removed' });
});

test('holdForRollback writes the request first, says when it could not, and undo puts the earlier record back or none', async t => {
  const state = world(t);
  const at = Date.parse('2026-12-01T00:00:00Z');
  // nothing recorded before: undo leaves nothing
  const first = holdForRollback(state, { from: OLD, to: NEW }, () => at);
  assert.equal(first.ok, true);
  assert.equal(readAttempt(state).reason, 'rollback-requested');
  assert.equal(recentFailure(state, { from: OLD, to: NEW }, () => at + 90 * DAY)?.reason, 'rollback-requested', 'the hold never expires');
  first.undo();
  assert.equal(readAttempt(state), null);
  // an earlier failure is put back as it was, with its own time
  writeAttempt(state, { state: 'pending', from: OLD, to: NEW, reason: 'verify-failed', detail: 'it reports 0.99.0' }, () => at);
  const second = holdForRollback(state, { from: OLD, to: NEW }, () => at + 1000);
  assert.equal(readAttempt(state).reason, 'rollback-requested');
  second.undo();
  assert.deepEqual([readAttempt(state).reason, readAttempt(state).detail, readAttempt(state).at], ['verify-failed', 'it reports 0.99.0', at]);
  // a record that cannot be written is not ok, and nothing is changed
  const blocked = world(t);
  fs.mkdirSync(path.join(blocked, 'replace', 'attempt.json'), { recursive: true });
  const refused = holdForRollback(blocked, { from: OLD, to: NEW });
  assert.equal(refused.ok, false);
  assert.equal(writeAttempt(blocked, { state: 'pending', from: OLD, to: NEW, reason: 'verify-failed' }), false);
});

test('a replacement keeps the old copy as the way back, runs the import check on the new copy only, and drops the older kept copy when it is accepted', async t => {
  const state = world(t);
  const seen = [];
  const smoke = async (entry, context) => { seen.push({ entry, stateDir: context.stateDir, hasEnv: typeof context.env === 'object', hasRun: typeof context.run === 'function', working: working(state).version }); return { ok: true }; };
  const first = await installDependencies(worldOptions(state, standInUv(state), { smoke }));
  assert.equal(first.ok, true);
  assert.equal(seen.length, 1);
  assert.deepEqual([seen[0].entry.version, seen[0].entry.python, seen[0].stateDir, seen[0].hasEnv, seen[0].hasRun, seen[0].working],
    [NEW, path.join(toolDir(state), 'bin', 'python'), state, true, true, NEW], 'the new copy, already in place');
  assertWorking(state, NEW, 'replaced', { kept: OLD });
  assert.deepEqual(keptReplacement(state) && [keptReplacement(state).from, keptReplacement(state).to], [OLD, NEW]);
  // A second replacement that fails leaves the kept copy where it is; one that is accepted takes its place.
  const failing = await installDependencies(worldOptions(state, standInUv(state, { tool: 'fail-early' }), { update: true, smoke }));
  assert.equal(failing.ok, false);
  assertWorking(state, NEW, 'rolled back', { kept: OLD });
  const newer = '0.24.0';
  const again = await installDependencies(worldOptions(state, standInUv(state), { update: true, smoke, env: { PATH: '/stand-in', SAFE: 'preserved', PI_OMNIGENT_VERSION: newer } }));
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  assertWorking(state, newer, 'replaced again', { kept: NEW });
  assert.deepEqual(keptReplacement(state) && [keptReplacement(state).from, keptReplacement(state).to], [NEW, newer], 'the copy that was replaced last is the way back now');
});

test('a new copy that cannot import what the host runs is not accepted: the old copy goes back, and the reason is verify-failed', async t => {
  const state = world(t);
  const detail = 'omnigent.host.connect cannot be imported (ModuleNotFoundError: websockets)';
  const smoke = async () => ({ ok: false, detail });
  const result = await installDependencies(worldOptions(state, standInUv(state), { smoke }));
  assert.equal(result.ok, true, 'at a start of Pi Web the old Omnigent simply goes on serving');
  assert.equal(result.upgrade.reason, 'verify-failed');
  assert.equal(result.upgrade.detail, `the new copy does not start: ${detail}`);
  assert.deepEqual(result.installed, []);
  assert.equal(result.omnigent.version, OLD);
  assertWorking(state, OLD, 'rolled back');
  assert.equal(readAttempt(state).reason, 'verify-failed', 'and it waits six hours like every other failed check');

  const explicit = await installDependencies(worldOptions(state, standInUv(state), { update: true, smoke: async () => { throw new Error('boom'); } }));
  assert.equal(explicit.ok, false);
  assert.match(explicit.issues[0], /the new copy does not start: the import check could not be run/);
  assertWorking(state, OLD, 'rolled back again');
});

test('the import check is only run for a copy that passed the guard and reports the wanted release', async t => {
  for (const tool of ['broken-new', 'wrong-version', 'fail-early']) {
    const state = world(t);
    let calls = 0;
    await installDependencies(worldOptions(state, standInUv(state, { tool }), { smoke: async () => { calls++; return { ok: true }; } }));
    assert.equal(calls, 0, tool);
  }
});

test('a copy that an interrupted replacement left live is accepted only if it also passes the import check, else the old copy is put back', async t => {
  const state = world(t);
  assert.equal((await killedMidInstall(state)).signal, 'SIGKILL');
  installEnv(state, NEW);
  const asked = [];
  const refused = await installDependencies(worldOptions(state, standInUv(state, { warm: 'fail' }), { smoke: async (entry, options) => {
    asked.push([entry.version, path.isAbsolute(entry.python), options.stateDir === state]);
    return { ok: false, detail: 'omnigent.host.connect cannot be imported (ModuleNotFoundError: websockets)' };
  } }));
  assert.deepEqual(asked, [[NEW, true, true]], 'asked once, about the live copy');
  assert.ok(refused.steps.some(step => step.action === 'recovery' && step.status === 'restored'));
  assertWorking(state, OLD, 'the copy that does not start is not kept');
  assert.equal(keptReplacement(state), null);
});

test('a start that finds a replacement interrupted before it was judged keeps the old copy as well', async t => {
  const state = world(t);
  const killed = await killedMidInstall(state);
  assert.equal(killed.signal, 'SIGKILL');
  installEnv(state, NEW);
  const next = await installDependencies(worldOptions(state, standInUv(state)));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'committed'));
  assertWorking(state, NEW, 'committed', { kept: OLD });
});
