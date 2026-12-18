// The replacement of the plugin's own Omnigent against the real uv, with a package index made of fake wheels
// served from this process (tests/helpers/fake-index.mjs): no network, no real Omnigent, and an index that can
// fail, stall or go away at the moment a test needs it. Every test ends the same way: an Omnigent that runs
// (the old release or the new one), never none.
//
//   PI_TEST_UV=/path/to/uv node --test tests/replace-uv.test.mjs
//
// uv 0.12.10 is the release the plugin and the kit pin; with another release the controls only report.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { installDependencies, runCommand } from '../src/installer.mjs';
import { keptReplacement, releasePrevious, restorePrevious } from '../src/replace.mjs';
import { fakeOmnigent, lockText, startIndex } from './helpers/fake-index.mjs';
import { UV, asideDir, guardReal, holdsOmnigent, installerEnv, receiptVersion, runningVersion, toolDir, unavailable, uvEnv, uvVersion } from './helpers/real-uv.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OLD = '0.16.0', NEW = '0.23.0', LATER = '0.24.0';
const skipReason = await unavailable();
if (skipReason) {
  console.log(`SKIP tests/replace-uv.test.mjs: ${skipReason}. Set PI_TEST_UV to a uv 0.12.10 binary to run the replacement tests against the real uv.`);
  // Where the SDK is required (CI), a skipped real-uv test is a failure and not a quiet pass.
  if (process.env.PI_OMNIGENT_REQUIRE_SDK === '1') test('the real uv is required here (PI_OMNIGENT_REQUIRE_SDK=1)', () => { assert.fail(skipReason); });
}
const real = (name, body) => test(name, { skip: skipReason ?? false }, body);

const pids = new Set();
test.after(() => { for (const pid of pids) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ } } });

/** A state directory with the old release installed by the real uv, an index serving both releases, and the options to replace it. */
async function makeLab(t, { padding = 0, installOld = true, broken = null } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-uv-'));
  const state = path.join(root, 'state'), home = path.join(root, 'home');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(state, { recursive: true });
  const [dependency, oldWheel] = fakeOmnigent(OLD), [, newWheel] = fakeOmnigent(NEW, { padding, broken }), [, laterWheel] = fakeOmnigent(LATER);
  const index = await startIndex([dependency, oldWheel, newWheel, laterWheel]);
  const env = { ...uvEnv({ state, home, indexUrl: index.url }), PI_OMNIGENT_BIN: path.join(state, 'bin', 'omnigent') };
  const lab = { root, state, home, index, env, dependency, oldWheel, newWheel, laterWheel, wheels: [dependency, newWheel], trace: [] };
  lab.version = () => runningVersion(state, env);
  lab.tools = () => fs.readdirSync(path.join(state, 'uv', 'tools')).filter(name => name.startsWith('omnigent')).sort();
  // The plugin's own uv call, recorded with how many requests the index saw during it.
  lab.run = async (command, args, options) => {
    const before = index.requests.length;
    const result = await runCommand(command, args, options);
    lab.trace.push({ call: args.slice(0, 2).join(' '), requests: index.requests.length - before, code: result.code, env: options?.env ?? {}, args });
    return result;
  };
  lab.options = (extra = {}) => ({ stateDir: state, home, env, update: false, run: lab.run, maintenance: guardReal(state),
    inUse: async () => ({ inUse: false, known: true }), diskLow: async () => false, ...extra });
  t.after(async () => { await index.stop(); fs.rmSync(root, { recursive: true, force: true }); });
  if (installOld) {
    const first = await runCommand(UV, ['tool', 'install', '--python', '3.12', `omnigent==${OLD}`], { env: installerEnv(state, env), cwd: state, timeoutMs: 120_000 });
    assert.equal(first.code, 0, first.stderr);
    assert.equal(await lab.version(), OLD, 'the old copy runs before the test starts');
  }
  return lab;
}
// Never none: a release runs, its launchers point into the tool folder, and no part of a replacement is left lying about.
// `kept` is the release of the old copy that waits as the way back (omnigent.previous), when there is one.
async function assertRunning(lab, version, why, { kept = null } = {}) {
  assert.equal(await lab.version(), version, `${why}: the Omnigent that runs`);
  assert.equal(receiptVersion(toolDir(lab.state)), version, `${why}: what uv recorded`);
  for (const name of ['omnigent', 'omni']) assert.equal(fs.readlinkSync(path.join(lab.state, 'bin', name)), path.join(toolDir(lab.state), 'bin', name), `${why}: ${name}`);
  assert.deepEqual(lab.tools(), kept ? ['omnigent', 'omnigent.previous'] : ['omnigent'], `${why}: no aside or discard copy${kept ? ', the old copy is kept' : ''}`);
  if (kept) assert.equal(receiptVersion(path.join(lab.state, 'uv', 'tools', 'omnigent.previous')), kept, `${why}: the kept copy`);
  assert.equal(fs.existsSync(path.join(lab.state, 'replace', 'journal.json')), false, `${why}: no journal`);
}
const uvCalls = lab => lab.trace.filter(item => item.call === 'pip install' || item.call === 'tool install');
// The kit adds --constraints to the plugin's `uv tool install` (a text patch): the same here, spec last.
const withLock = (lock, run) => (command, args, options) => run(command, lock && args[0] === 'tool' ? [...args.slice(0, -1), '--constraints', lock, args.at(-1)] : args, options);

function waitFor(stream, pattern, ms = 60_000) {
  return new Promise((resolve, reject) => {
    let seen = '';
    const timer = setTimeout(() => reject(new Error(`timed out waiting for ${pattern}; saw: ${seen}`)), ms);
    stream.on('data', chunk => { seen += chunk; const found = pattern.exec(seen); if (found) { clearTimeout(timer); resolve(found); } });
    stream.on('end', () => { clearTimeout(timer); reject(new Error(`ended before ${pattern}; saw: ${seen}`)); });
  });
}
const closed = child => new Promise(resolve => child.once('close', (code, signal) => resolve({ code, signal })));
/** A wait that ends the test with a clear message (not a hang) when what it waits for never happens. */
function within(promise, ms, what) {
  let timer;
  return Promise.race([promise, new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(`timed out waiting for ${what}`)), ms); })]).finally(() => clearTimeout(timer));
}
function freezeChild(lab, freeze = true) {
  const scratch = path.join(lab.root, 'child');
  fs.mkdirSync(scratch, { recursive: true });
  const child = spawn(process.execPath, [path.join(HERE, 'helpers', 'freeze-child.mjs'), JSON.stringify({ state: lab.state, home: lab.home, env: lab.env, freeze, scratch })],
    { stdio: ['ignore', 'pipe', 'inherit'], detached: true });
  pids.add(child.pid);
  return child;
}

// ---- the way it should go ------------------------------------------------------------------------

for (const locked of [false, true]) {
  real(`a replacement ${locked ? 'with the kit\'s hash lock' : 'without a lock'}: fetched first, installed with no network, the old copy kept last as the way back`, async t => {
    const lab = await makeLab(t);
    const lock = locked ? path.join(lab.root, 'requirements.lock') : undefined;
    if (lock) fs.writeFileSync(lock, lockText(lab.wheels));
    const result = await installDependencies(lab.options({ env: { ...lab.env, ...(lock ? { PI_OMNIGENT_UV_CONSTRAINTS: lock } : {}) }, run: withLock(lock, lab.run) }));
    assert.equal(result.ok, true, JSON.stringify(result.issues));
    assert.deepEqual(result.upgrade, { state: 'applied', from: OLD, to: NEW });
    assert.deepEqual(result.installed, ['omnigent']);
    const [warm, tool] = uvCalls(lab);
    assert.deepEqual([warm.call, tool.call], ['pip install', 'tool install']);
    assert.ok(warm.requests > 0, 'the packages came from the index first');
    assert.equal(tool.requests, 0, 'the install itself asked the index for nothing');
    assert.equal(tool.env.UV_OFFLINE, '1');
    assert.equal(warm.args.includes('--require-hashes'), locked, 'the lock is checked by hash when there is one');
    assert.equal(tool.args.at(-1), `omnigent==${NEW}`);
    assert.equal(lab.index.requests.filter(request => request === `GET /files/${lab.newWheel.filename}`).length, 1, 'the new wheel was downloaded once');
    await assertRunning(lab, NEW, 'replaced', { kept: OLD });
    assert.equal(fs.existsSync(path.join(lab.state, 'replace', 'attempt.json')), false);
    assert.deepEqual(fs.readdirSync(path.join(lab.state, 'replace')).filter(name => name.startsWith('warm-')), [], 'the scratch folder is gone');
  });
}

real('with no Omnigent installed yet, the plain install runs as before: no fetch step, no aside copy', async t => {
  const lab = await makeLab(t, { installOld: false });
  // "No Omnigent yet" holds only when nothing on the lab's PATH is one: the plugin would otherwise find that one and install nothing (the
  // CI step puts the SDK's venv on the runner's PATH), and the lab's guard would then look for it in the lab's empty tool folder.
  assert.deepEqual(lab.env.PATH.split(path.delimiter).filter(holdsOmnigent), [], 'a folder on the lab\'s PATH holds an omnigent: the plugin would find it instead of installing its own');
  const result = await installDependencies(lab.options());
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.deepEqual(result.installed, ['omnigent']);
  assert.deepEqual(uvCalls(lab).map(item => item.call), ['tool install']);
  assert.equal(uvCalls(lab)[0].env.UV_OFFLINE, undefined);
  assert.equal(uvCalls(lab)[0].args.includes('--force'), false);
  await assertRunning(lab, NEW, 'installed');
});

// ---- a download that fails: nothing was touched ---------------------------------------------------

real('a wheel that answers 404 after the resolution stops the replacement before anything moves', async t => {
  const lab = await makeLab(t);
  lab.index.failing.add(lab.newWheel.filename);
  const result = await installDependencies(lab.options());
  assert.equal(result.ok, true, 'at a start of Pi Web the old Omnigent just goes on');
  assert.equal(result.upgrade.reason, 'download-failed');
  assert.equal(result.upgrade.detail, "Failed to download 'omnigent==0.23.0': HTTP status client error (404 Not Found) for url (http://127.0.0.1:" + lab.index.port + ')');
  assert.deepEqual(uvCalls(lab).map(item => item.call), ['pip install'], 'uv tool install was never asked');
  await assertRunning(lab, OLD, '404');
  const explicit = await installDependencies(lab.options({ update: true }));
  assert.equal(explicit.ok, false);
  assert.match(explicit.issues[0], /Downloading 0\.23\.0 failed before anything was changed \(Failed to download 'omnigent==0\.23\.0': HTTP status client error \(404 Not Found\)/);
  await assertRunning(lab, OLD, '404, explicit');
});

real('the same 404, seen by the plugin before this change: uv\'s own forced install leaves no Omnigent at all (the control)', async t => {
  const lab = await makeLab(t);
  lab.index.failing.add(lab.newWheel.filename);
  const naive = await runCommand(UV, ['tool', 'install', '--python', '3.12', '--force', `omnigent==${NEW}`], { env: installerEnv(lab.state, lab.env), cwd: lab.state, timeoutMs: 120_000 });
  assert.notEqual(naive.code, 0);
  const version = await uvVersion();
  if (version === '0.12.10') assert.equal(await lab.version(), null, 'uv removed the old environment and its launchers before the download failed');
  else console.log(`note: uv ${version} (not 0.12.10): after a 404 the forced install left ${await lab.version() ?? 'no Omnigent'}`);
});

real('a lock whose hash does not match the package stops the replacement before anything moves', async t => {
  const lab = await makeLab(t);
  const lock = path.join(lab.root, 'requirements.lock');
  fs.writeFileSync(lock, lockText(lab.wheels).replace(lab.newWheel.sha256, '0'.repeat(64)));
  const result = await installDependencies(lab.options({ env: { ...lab.env, PI_OMNIGENT_UV_CONSTRAINTS: lock }, run: withLock(lock, lab.run) }));
  assert.equal(result.ok, true);
  assert.equal(result.upgrade.reason, 'download-failed');
  assert.equal(result.upgrade.detail, "Failed to download 'omnigent==0.23.0': Hash mismatch for 'omnigent==0.23.0'");
  assert.deepEqual(uvCalls(lab).map(item => item.call), ['pip install']);
  await assertRunning(lab, OLD, 'bad hash');
});

real('a cold cache with the index down: the fetch fails, the old Omnigent is untouched, and a later start with the index back succeeds', async t => {
  const lab = await makeLab(t);
  fs.rmSync(path.join(lab.state, 'uv-cache'), { recursive: true, force: true });
  await lab.index.stop();
  const down = await installDependencies(lab.options());
  assert.equal(down.ok, true);
  assert.equal(down.upgrade.reason, 'download-failed');
  assert.match(down.upgrade.detail, /Connection refused/);
  assert.deepEqual(uvCalls(lab).map(item => item.call), ['pip install']);
  await assertRunning(lab, OLD, 'index down');

  // the same index again (a new server on the same port is not needed: the wheels are served from a new one)
  const back = await startIndex([lab.dependency, lab.oldWheel, lab.newWheel]);
  t.after(() => back.stop());
  const env = { ...lab.env, UV_DEFAULT_INDEX: back.url };
  fs.rmSync(path.join(lab.state, 'replace', 'attempt.json'), { force: true });
  const later = await installDependencies(lab.options({ env }));
  assert.equal(later.ok, true, JSON.stringify(later.issues));
  assert.deepEqual(later.upgrade, { state: 'applied', from: OLD, to: NEW });
  await assertRunning(lab, NEW, 'index back', { kept: OLD });
});

real('the packages are all in the cache when the old copy is set aside: a lost cache and a dead index then end in the old copy, not in none', async t => {
  const lab = await makeLab(t);
  const run = async (command, args, options) => {
    if (args[0] === 'tool') { fs.rmSync(path.join(lab.state, 'uv-cache'), { recursive: true, force: true }); await lab.index.stop(); }
    return lab.run(command, args, options);
  };
  const result = await installDependencies(lab.options({ run }));
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  assert.equal(result.upgrade.reason, 'rolled-back');
  assert.match(result.upgrade.detail, /No solution found when resolving dependencies: Because omnigent was not found in the cache/);
  assert.deepEqual(result.installed, []);
  assert.equal(result.changed, false);
  await assertRunning(lab, OLD, 'cache lost');
  assert.equal(result.omnigent.version, OLD);
  const explicit = await installDependencies(lab.options({ update: true, run: lab.run, env: { ...lab.env, UV_DEFAULT_INDEX: 'http://127.0.0.1:9/simple/' } }));
  assert.equal(explicit.ok, false);
  assert.equal(explicit.upgrade.reason, 'download-failed', 'with no cache and no index the fetch is what fails now');
  await assertRunning(lab, OLD, 'cache lost, explicit');
});

// ---- the process is killed in the middle -------------------------------------------------------------

real('killed in the middle of the install, with uv: the next start puts the old Omnigent back', async t => {
  const lab = await makeLab(t, { padding: 8 * 1024 * 1024 });
  const child = freezeChild(lab);
  const [, uvPid] = await waitFor(child.stdout, /STOPPED (\d+)/);
  pids.add(Number(uvPid));
  // the middle of the install: the old copy beside the tool folder, the new one half written
  assert.equal(receiptVersion(asideDir(lab.state)), OLD);
  assert.equal(fs.existsSync(toolDir(lab.state)), true);
  assert.equal(receiptVersion(toolDir(lab.state)), null, 'uv has not written its receipt yet');
  const ended = closed(child);
  process.kill(Number(uvPid), 'SIGKILL');
  process.kill(-child.pid, 'SIGKILL');
  assert.equal((await ended).signal, 'SIGKILL');
  assert.equal(await lab.version(), null, 'at this moment there is no working Omnigent: this is what the next start repairs');

  const next = await installDependencies(lab.options());
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'restored'), JSON.stringify(next.steps));
  assert.equal(next.ok, true, JSON.stringify(next.issues));
  // A killed replacement is not a failed one: nothing holds the next try back, and the same start makes it.
  assert.deepEqual(next.upgrade, { state: 'applied', from: OLD, to: NEW });
  assert.equal(fs.existsSync(path.join(lab.state, 'replace', 'attempt.json')), false, 'no six-hour wait was recorded');
  await assertRunning(lab, NEW, 'recovered and replaced', { kept: OLD });

  // and a deliberate update afterwards works. It reinstalls the release that is installed, so the copy it replaces is no way back to
  // anything: it is dropped, and the older copy that is kept stays as it was, with its own record.
  const recorded = fs.readFileSync(path.join(lab.state, 'replace', 'previous.json'), 'utf8');
  const again = await installDependencies(lab.options({ update: true }));
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  await assertRunning(lab, NEW, 'updated after the recovery', { kept: OLD });
  assert.equal(fs.readFileSync(path.join(lab.state, 'replace', 'previous.json'), 'utf8'), recorded, 'the record of the kept copy is untouched');
});

real('killed while uv goes on by itself: the next start waits for it, then keeps the new Omnigent if it passes', async t => {
  const lab = await makeLab(t, { padding: 8 * 1024 * 1024 });
  const child = freezeChild(lab);
  const [, uvPid] = await waitFor(child.stdout, /STOPPED (\d+)/);
  pids.add(Number(uvPid));
  assert.equal(receiptVersion(asideDir(lab.state)), OLD);
  const ended = closed(child);
  process.kill(child.pid, 'SIGKILL');            // the plugin's process only: uv is left running, as after a kill of one process
  assert.equal((await ended).signal, 'SIGKILL');
  process.kill(Number(uvPid), 'SIGCONT');        // uv carries on in the background and finishes the install

  const next = await installDependencies(lab.options());
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'committed'), JSON.stringify(next.steps));
  assert.equal(next.ok, true, JSON.stringify(next.issues));
  assert.equal('upgrade' in next, false, 'nothing is pending any more');
  await assertRunning(lab, NEW, 'uv finished by itself', { kept: OLD });
});

real('killed while the packages are being fetched: nothing had moved, and the next start sweeps the scratch folder and replaces', async t => {
  const lab = await makeLab(t, { padding: 8 * 1024 * 1024 });
  lab.index.holding = lab.newWheel.filename;
  const stalled = new Promise(resolve => { lab.index.held = resolve; });
  const child = freezeChild(lab, false);
  await within(stalled, 60_000, 'the plugin\'s fetch to ask the index for the new wheel');
  assert.equal(fs.existsSync(asideDir(lab.state)), false, 'the fetch runs before anything is set aside');
  assert.equal(await lab.version(), OLD, 'the old Omnigent runs during the fetch');
  const ended = closed(child);
  process.kill(-child.pid, 'SIGKILL');
  assert.equal((await ended).signal, 'SIGKILL');
  lab.index.release();
  await assertRunning(lab, OLD, 'killed during the fetch');
  assert.ok(fs.readdirSync(path.join(lab.state, 'replace')).some(name => name.startsWith('warm-')), 'the killed fetch left its scratch folder');
  const next = await installDependencies(lab.options());
  assert.equal(next.ok, true, JSON.stringify(next.issues));
  assert.deepEqual(next.upgrade, { state: 'applied', from: OLD, to: NEW });
  assert.deepEqual(fs.readdirSync(path.join(lab.state, 'replace')).filter(name => name.startsWith('warm-')), []);
  await assertRunning(lab, NEW, 'replaced after the killed fetch', { kept: OLD });
});

real('the same kill, seen by the plugin before this change: uv\'s own forced install leaves no Omnigent at all (the control)', async t => {
  const lab = await makeLab(t, { padding: 8 * 1024 * 1024 });
  lab.index.holding = lab.newWheel.filename;
  const stalled = new Promise(resolve => { lab.index.held = resolve; });
  const naive = spawn(UV, ['tool', 'install', '--python', '3.12', '--force', `omnigent==${NEW}`], { env: installerEnv(lab.state, lab.env), cwd: lab.state, stdio: 'ignore', detached: true });
  pids.add(naive.pid);
  await within(stalled, 60_000, 'uv to ask the index for the new wheel');
  const ended = closed(naive);
  process.kill(-naive.pid, 'SIGKILL');
  await ended;
  lab.index.release();
  const version = await uvVersion();
  if (version === '0.12.10') assert.equal(await lab.version(), null, 'killed during the download, the forced install had already taken the old Omnigent away');
  else console.log(`note: uv ${version} (not 0.12.10): after the kill the forced install left ${await lab.version() ?? 'no Omnigent'}`);
});

// ---- the old copy is kept as the way back, and the new one has to start --------------------------------

real('the old Omnigent is kept beside the new one, and after the way back it runs: a renamed environment is a working one', async t => {
  const lab = await makeLab(t);
  const result = await installDependencies(lab.options());
  assert.equal(result.ok, true, JSON.stringify(result.issues));
  await assertRunning(lab, NEW, 'replaced', { kept: OLD });
  const kept = keptReplacement(lab.state);
  assert.deepEqual([kept.from, kept.to], [OLD, NEW]);
  // The real interpreter ran the import check in the new copy, and left no home, config or data of its own behind.
  assert.equal(fs.existsSync(path.join(lab.home, '.omnigent')), false);
  assert.deepEqual(fs.readdirSync(path.join(lab.state, 'replace')).filter(name => name.startsWith('warm-')), []);
  assert.deepEqual(await restorePrevious(lab.state), { ok: true });
  await assertRunning(lab, OLD, 'went back');
  assert.equal(keptReplacement(lab.state), null);
  // and the way forward again is the ordinary replacement
  const forward = await installDependencies(lab.options({ update: true }));
  assert.equal(forward.ok, true, JSON.stringify(forward.issues));
  await assertRunning(lab, NEW, 'forward again', { kept: OLD });
});

real('uv replaces a copy while an older one is kept in its tools folder, and the kept one is released once a host has connected', async t => {
  const lab = await makeLab(t);
  assert.equal((await installDependencies(lab.options())).ok, true);
  await assertRunning(lab, NEW, 'first replacement', { kept: OLD });
  // A newer release (the pin moved on): the copy that is replaced now is the one kept, and the older one it displaces is deleted.
  const again = await installDependencies(lab.options({ update: true, env: { ...lab.env, PI_OMNIGENT_VERSION: LATER } }));
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  assert.deepEqual(again.upgrade, { state: 'applied', from: NEW, to: LATER });
  await assertRunning(lab, LATER, 'second replacement: the copy it replaced is the one kept', { kept: NEW });
  assert.deepEqual([keptReplacement(lab.state).from, keptReplacement(lab.state).to], [NEW, LATER]);
  assert.deepEqual(await releasePrevious(lab.state), { ok: true, released: true });
  await assertRunning(lab, LATER, 'released');
});

real('an explicit update at the installed release reinstalls it, drops the copy it replaced, and leaves the older kept copy and its record as they were', async t => {
  const lab = await makeLab(t);
  assert.equal((await installDependencies(lab.options())).ok, true);
  await assertRunning(lab, NEW, 'first replacement', { kept: OLD });
  const recorded = fs.readFileSync(path.join(lab.state, 'replace', 'previous.json'), 'utf8');
  const keptBefore = keptReplacement(lab.state);
  assert.deepEqual([keptBefore.from, keptBefore.to], [OLD, NEW]);
  const again = await installDependencies(lab.options({ update: true }));
  assert.equal(again.ok, true, JSON.stringify(again.issues));
  assert.deepEqual(again.warnings ?? [], [], 'nothing to warn about: the copy that was replaced is no way back and is simply deleted');
  await assertRunning(lab, NEW, 'reinstalled', { kept: OLD });
  assert.equal(fs.readFileSync(path.join(lab.state, 'replace', 'previous.json'), 'utf8'), recorded, 'the record of the kept copy is byte for byte what it was');
  assert.deepEqual(keptReplacement(lab.state), keptBefore);
  // and the way back is still the older release, and it runs: a reinstall did not take its place
  assert.deepEqual(await restorePrevious(lab.state), { ok: true });
  await assertRunning(lab, OLD, 'went back');
  assert.equal(keptReplacement(lab.state), null);
});

real('a new copy that installs but cannot import what the host runs is not accepted, judged by the real interpreter', async t => {
  const lab = await makeLab(t, { broken: { module: 'omnigent.host.connect', imports: 'no_such_dependency_for_the_test' } });
  const result = await installDependencies(lab.options());
  assert.equal(result.ok, true, 'at a start of Pi Web the old Omnigent simply goes on serving');
  assert.equal(result.upgrade.reason, 'verify-failed');
  assert.equal(result.upgrade.detail, 'the new copy does not start: omnigent.host.connect cannot be imported (ModuleNotFoundError: no_such_dependency_for_the_test)');
  assert.deepEqual(result.installed, []);
  await assertRunning(lab, OLD, 'rolled back');
  const explicit = await installDependencies(lab.options({ update: true }));
  assert.equal(explicit.ok, false);
  assert.match(explicit.issues[0], /did not pass its checks \(the new copy does not start: omnigent\.host\.connect cannot be imported/);
  await assertRunning(lab, OLD, 'rolled back, explicit');
  assert.deepEqual(fs.readdirSync(path.join(lab.state, 'replace')).filter(name => name.startsWith('warm-')), [], 'the check left no scratch folder');
});
