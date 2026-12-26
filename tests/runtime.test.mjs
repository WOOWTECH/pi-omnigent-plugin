import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { initialize, verify, status, prepare, disconnect, catalog } from '../src/runtime.mjs';
import { normalizeServer, saveJSON, locked } from '../src/common.mjs';
import * as runtime from '../src/runtime.mjs';
import { keepAside, keptReplacement, readAttempt, replacementInProgress, restorePrevious, setAside, writeAttempt } from '../src/replace.mjs';
import { NEW, OLD, asideOf, discardOf, discoverFrom, guardFrom, installEnv, launcher, markerOf, previousOf, standInUv, toolDir, worldOptions, working } from './helpers/fake-world.mjs';
import { installDependencies } from '../src/installer.mjs';
import { crashPoint } from './helpers/crash-fs.mjs';

function fixture(t, failed) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-test-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const loc = { root, home: root, agentDir: root, stateDir: path.join(root, 'state'), omniDir: path.join(root, 'omni'), omniDataDir: path.join(root, 'omni') };
  const calls = [];
  const dependencies = { ok: true, omnigent: { available: true, python: '/fake/python', path: '/fake/omnigent' }, claude: { available: true }, codex: { available: true }, pi: { available: true } };
  const callAdapter = async input => {
    calls.push(input);
    if (input.action === 'status') return { ok: true, data: { server: 'https://omni.test', host: { connected: true, id: 'host-1' }, engines: { claude: { ready: true }, codex: { ready: true }, pi: { ready: true } } } };
    if (input.action === 'catalog') return { ok: true, data: { host: { id: 'host-1' } } };
    if (input.action === 'connect') return { ok: true, data: { host: { id: 'host-1' } } };
    return { ok: true, data: { engine: input.engine, ok: input.engine !== failed, reply: input.engine === failed ? undefined : 'OMNIGENT_CONNECTION_OK', sessionId: `test-${input.engine}`, cleanup: 'stopped' } };
  };
  return { loc, dependencies, callAdapter, calls, verify: true, server: 'https://omni.test', username: 'admin', password: 'SECRET_TEST_PASSWORD' };
}
test('only real sentinel replies from all engines make setup ready; credentials never persisted', async t => {
  const ctx = fixture(t); const result = await initialize({ ...ctx, username: 'admin', password: 'SECRET_TEST_PASSWORD' });
  assert.equal(result.phase, 'ready'); assert.equal(result.ok, true);
  assert.deepEqual(ctx.calls.filter(c => c.action === 'verify').map(c => c.engine), ['claude', 'codex', 'pi']);
  for (const file of fs.readdirSync(ctx.loc.stateDir).filter(f => f.endsWith('.json'))) {
    assert.ok(!fs.readFileSync(path.join(ctx.loc.stateDir, file), 'utf8').includes('SECRET_TEST_PASSWORD'));
    assert.equal(fs.statSync(path.join(ctx.loc.stateDir, file)).mode & 0o777, 0o600);
  }
});

test('catalog refreshes the Pi model picker after a new native login', async t => {
  const ctx = fixture(t);
  ctx.dependencies.pi.path = '/fake/pi';
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  saveJSON(path.join(ctx.loc.agentDir, 'auth.json'), { 'openai-codex': { type: 'oauth' } });
  let refreshed = false;
  let refreshCount = 0;
  ctx.runPiModelRefresh = async () => { refreshed = true; refreshCount++; return { code: 0 }; };
  ctx.callAdapter = async input => input.action === 'catalog' ? { ok: true, data: {
    host: { id: 'host-1', connected: true },
    engines: { pi: { installed: true, configured: true, ready: refreshed,
      models: refreshed ? [{ id: 'openai-codex/model-a' }] : [] } },
  } } : { ok: true, data: {} };
  const first = await catalog(ctx);
  assert.equal(first.data.engines.pi.models.length, 1);
  assert.equal(refreshCount, 1);
  await catalog(ctx);
  assert.equal(refreshCount, 1);
});

test('a failed Pi catalog refresh is bounded until native login changes', async t => {
  const ctx = fixture(t);
  ctx.dependencies.pi.path = '/fake/pi';
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  const authPath = path.join(ctx.loc.agentDir, 'auth.json');
  saveJSON(authPath, { 'openai-codex': { type: 'oauth' } });
  let refreshCount = 0;
  ctx.runPiModelRefresh = async () => { refreshCount++; return { code: 1 }; };
  ctx.callAdapter = async input => input.action === 'catalog' ? { ok: true, data: {
    host: { id: 'host-1', connected: true }, engines: { pi: { installed: true, configured: true, ready: false, models: [] } },
  } } : { ok: true, data: {} };
  await catalog(ctx);
  await catalog(ctx);
  assert.equal(refreshCount, 1);
  saveJSON(authPath, { 'openai-codex': { type: 'oauth', account: 'another-login' } });
  await catalog(ctx);
  assert.equal(refreshCount, 2);
});
test('missing response never becomes ready', async t => {
  const ctx = fixture(t, 'codex'); const result = await initialize(ctx);
  assert.equal(result.ok, false); assert.equal(result.phase, 'needs-verification');
});
test('terminal removal evidence persists separately from cleanup with no raw output', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  for (const exitCode of [null, 0, 1, -9, true, 'private-output', 1.5, 2 ** 40]) {
    for (const cleanup of ['stopped', 'stop_failed']) {
      ctx.callAdapter = async input => {
        const result = await base(input);
        if (input.action === 'verify') Object.assign(result.data, {
          ok: false, reply: null, reason: 'NATIVE_TERMINAL_REMOVED', cleanup,
          terminalDiagnostic: { resourceId: `terminal_${input.engine}_main`, event: 'session.resource.deleted',
            phase: 'before_cleanup', exitCode, message: 'private-output', credentials: 'private-output' }
        });
        return result;
      };
      const result = await initialize(ctx);
      assert.equal(result.ok, false);
      const receipts = JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'verification.json')));
      const expectedCode = Number.isInteger(exitCode) && exitCode >= -(2 ** 31) && exitCode < 2 ** 31 ? exitCode : null;
      for (const engine of ['pi', 'claude']) {
        assert.deepEqual(receipts[engine].terminalDiagnostic, {
          resourceId: `terminal_${engine}_main`, event: 'session.resource.deleted', phase: 'before_cleanup', exitCode: expectedCode
        });
        assert.equal(receipts[engine].cleanup, cleanup);
        assert.equal(receipts[engine].reason, cleanup === 'stopped' ? 'NATIVE_TERMINAL_REMOVED' : 'SESSION_STOP_FAILED');
      }
      assert.equal(receipts.codex.terminalDiagnostic, undefined);
      assert.equal(JSON.stringify(receipts).includes('private-output'), false);
    }
  }
});
test('receipt boundary drops mismatched, cleanup-phase or successful terminal diagnostics', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  for (const extra of [{ resourceId: 'terminal_other_main' }, { event: 'session.resource.created' },
    { phase: 'cleanup' }, { success: true }]) {
    ctx.callAdapter = async input => {
      const result = await base(input);
      if (input.action === 'verify') Object.assign(result.data, {
        ok: extra.success === true, reason: 'NATIVE_TERMINAL_REMOVED',
        terminalDiagnostic: { resourceId: `terminal_${input.engine}_main`, event: 'session.resource.deleted',
          phase: 'before_cleanup', exitCode: 1, ...extra }
      });
      return result;
    };
    await initialize(ctx);
    const receipts = JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'verification.json')));
    assert.equal(receipts.pi.terminalDiagnostic, undefined);
    assert.equal(receipts.claude.terminalDiagnostic, undefined);
  }
});
test('verification persists the requested alias and sanitized resolved model separately', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = async input => {
    const result = await base(input);
    if (input.action === 'verify') Object.assign(result.data, { model: 'sonnet', resolvedModel: 'provider/actual-model' });
    return result;
  };
  await initialize(ctx);
  const proof = JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'verification.json'))).claude;
  assert.equal(proof.model, 'sonnet');
  assert.equal(proof.resolvedModel, 'provider/actual-model');
  ctx.callAdapter = async input => {
    const result = await base(input);
    if (input.action === 'verify') result.data.resolvedModel = 'https://private.example/?token=secret';
    return result;
  };
  await verify(ctx);
  const saved = fs.readFileSync(path.join(ctx.loc.stateDir, 'verification.json'), 'utf8');
  assert.equal(JSON.parse(saved).claude.resolvedModel, undefined);
  assert.ok(!saved.includes('token=secret'));
});
test('a pre-session engine failure retains its cause rather than inventing a cleanup failure', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'verify'
    ? Promise.resolve({ ok: false, error: { code: 'ENGINE_NOT_READY' } }) : base(input);
  const result = await initialize(ctx);
  assert.equal(result.ok, false);
  assert.equal(result.verification.claude.reason, 'ENGINE_NOT_READY');
  assert.equal(result.verification.claude.sessionId, undefined);
});
test('verification receipts from a different host cannot claim readiness', async t => {
  const ctx = fixture(t); await initialize(ctx);
  ctx.callAdapter = async () => ({ ok: true, data: { host: { connected: true, id: 'other-host' } } });
  assert.equal((await status(ctx)).phase, 'needs-verification');
});
test('failed login gives actionable state without running chat tests', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'connect' ? Promise.resolve({ ok: false, error: { code: 'NEEDS_LOGIN', message: 'Login required' } }) : base(input);
  assert.equal((await initialize(ctx)).phase, 'needs-login');
  assert.equal(ctx.calls.some(c => c.action === 'verify'), false);
});
test('stored successful replies cannot hide a newly unavailable engine', async t => {
  const ctx = fixture(t); await initialize(ctx);
  ctx.callAdapter = async () => ({ ok: true, data: { host: { connected: true, id: 'host-1' }, engines: { claude: { ready: true }, codex: { ready: false }, pi: { ready: true } } } });
  assert.equal((await status(ctx)).phase, 'needs-verification');
});
test('host adapter partial locations merge required Omnigent state paths', async t => {
  const ctx = fixture(t); let metadata;
  ctx.callAdapter = async input => { metadata = input; return { ok: true, data: {} }; };
  const partial = { home: ctx.loc.home, stateDir: ctx.loc.stateDir, agentDir: ctx.loc.agentDir, root: ctx.loc.root };
  await status({ ...ctx, loc: partial });
  assert.ok(path.isAbsolute(metadata.configHome)); assert.ok(path.isAbsolute(metadata.dataDir));
});
test('single-engine retest cannot bypass missing verification of other engines', async t => {
  const ctx = fixture(t); saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  const result = await verify({ ...ctx, engine: 'pi' });
  assert.equal(result.ok, false); assert.equal(result.phase, 'needs-verification');
});
test('remote HTTP and credential-bearing URLs rejected', () => {
  for (const url of ['http://omni.test', 'https://user:password@omni.test', 'https://omni.test?token=secret', 'javascript:alert(1)']) assert.throws(() => normalizeServer(url));
  assert.equal(normalizeServer('https://OMNI.test/'), 'https://omni.test');
  assert.equal(normalizeServer('http://127.0.0.1:6767/'), 'http://127.0.0.1:6767');
});
test('active initialization lock serializes different processes', async t => {
  const ctx = fixture(t); const lock = path.join(ctx.loc.stateDir, 'test.lock');
  await locked(lock, async () => assert.deepEqual(await locked(lock, async () => 'unexpected'), { busy: true }));
});
test('new installation cannot reuse ambient login and verification cannot bypass fresh login', async t => {
  const ctx = fixture(t); delete ctx.username; delete ctx.password;
  assert.equal((await initialize(ctx)).phase, 'needs-login');
  assert.equal(ctx.calls.some(c => ['connect', 'verify'].includes(c.action)), false);
  assert.equal((await verify(ctx)).phase, 'needs-login');
});
test('startup preparation installs only and never connects or runs chats', async t => {
  const ctx = fixture(t); assert.equal((await prepare(ctx)).phase, 'needs-login');
  assert.equal(ctx.calls.length, 0);
});

test('authorized restart restores the original installation without credentials or model turns', async t => {
  const ctx = fixture(t); let online = true;
  ctx.callAdapter = async input => {
    ctx.calls.push(input);
    if (['connect', 'resume'].includes(input.action)) online = true;
    return { ok: true, data: { server: ctx.server, workspace: ctx.loc.home,
      host: { id: 'host-1', connected: online, managerRunning: false } } };
  };
  await initialize({ ...ctx, verify: false });
  online = false; ctx.calls.length = 0;
  const options = { ...ctx, username: undefined, password: undefined,
    lifecycle: { active: true, registered: true } };
  const restored = await runtime.resumeAuthorizedHost(options);
  assert.equal(restored.ok, true);
  assert.equal((await status(ctx)).host.connected, true);
  assert.equal((await status(ctx)).host.id, 'host-1');
  assert.equal(ctx.calls.filter(c => c.action === 'resume').length, 1);
  assert.equal(ctx.calls.some(c => c.action === 'connect'), false);
  const connect = ctx.calls.find(c => c.action === 'resume');
  assert.equal(connect.resumeHostId, 'host-1');
  assert.equal(connect.server, ctx.server);
  assert.equal(connect.username, undefined); assert.equal(connect.password, undefined);
  assert.equal(ctx.calls.some(c => c.action === 'verify'), false);
});
test('only the engines present in the environment are connected and verified', async t => {
  const ctx = fixture(t); ctx.dependencies.claude.available = false; ctx.dependencies.codex.available = false;
  const result = await initialize(ctx);
  assert.equal(result.ok, true); assert.deepEqual(result.installedEngines, ['pi']);
  assert.deepEqual(ctx.calls.filter(c => c.action === 'verify').map(c => c.engine), ['pi']);
  assert.equal((await status(ctx)).phase, 'ready');
});
test('an environment without engines cannot claim chat readiness', async t => {
  const ctx = fixture(t); for (const engine of ['claude', 'codex', 'pi']) ctx.dependencies[engine].available = false;
  assert.equal((await initialize(ctx)).phase, 'needs-engine');
  assert.equal(ctx.calls.some(c => c.action === 'verify'), false);
});

test('disconnect invalidates login and all chat receipts; reconnect requires fresh credentials', async t => {
  const ctx = fixture(t); await initialize(ctx);
  const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'disconnect'
    ? Promise.resolve({ ok: true, data: { host: { id: 'host-1', connected: false }, credentialsCleared: true } }) : base(input);
  const result = await disconnect(ctx);
  assert.equal(result.ok, true); assert.equal(result.phase, 'needs-login');
  const current = await status(ctx);
  assert.equal(current.loginConfirmed, false); assert.deepEqual(current.verification, {});
  assert.equal(fs.existsSync(path.join(ctx.loc.stateDir, 'connection.json')), false);
  assert.equal((await initialize({ ...ctx, username: undefined, password: undefined })).phase, 'needs-login');
});

test('failed disconnection cannot leave stale success receipts or a confirmed login', async t => {
  const ctx = fixture(t); await initialize(ctx);
  const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'disconnect'
    ? Promise.resolve({ ok: false, error: { code: 'HOST_DISCONNECT_TIMEOUT', message: 'Still online' } }) : base(input);
  const result = await disconnect(ctx);
  assert.equal(result.ok, false); assert.equal(result.error.code, 'HOST_DISCONNECT_TIMEOUT');
  assert.equal((await status(ctx)).loginConfirmed, false);
  assert.deepEqual((await status(ctx)).verification, {});
});

test('a rejected fresh login cannot inherit a previous successful approval', async t => {
  const ctx = fixture(t); await initialize(ctx);
  const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'connect' ? { ok: false, error: { code: 'NEEDS_LOGIN', message: 'Rejected' } } : base(input);
  const result = await initialize(ctx);
  assert.equal(result.ok, false);
  assert.equal((await status(ctx)).phase, 'needs-login');
  assert.equal((await status(ctx)).loginConfirmed, false);
});

test('adapter termination leaves a safe error state rather than stuck connecting', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = input => input.action === 'connect' ? Promise.reject(Object.assign(new Error('secret transport body'), { code: 'ETIMEDOUT' })) : base(input);
  const result = await initialize(ctx);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'ETIMEDOUT');
  assert.equal((await status(ctx)).phase, 'error');
  assert.equal(JSON.stringify(result).includes('secret transport body'), false);
});

test('single-engine verification cannot reuse receipts from an older engine binary', async t => {
  const ctx = fixture(t); ctx.dependencies.claude.version = '2.1.0'; await initialize(ctx);
  ctx.dependencies.claude.version = '2.2.0';
  assert.equal((await verify({ ...ctx, engine: 'pi' })).ok, false);
});

test('a successful reply whose test session could not be stopped remains incomplete', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = async input => {
    const result = await base(input);
    if (input.action === 'verify') result.data.cleanup = 'stop_failed';
    return result;
  };
  assert.equal((await initialize(ctx)).ok, false);
  assert.notEqual((await status(ctx)).phase, 'ready');
});

test('a successful reply without confirmed session cleanup remains incomplete', async t => {
  const ctx = fixture(t); const base = ctx.callAdapter;
  ctx.callAdapter = async input => {
    const result = await base(input);
    if (input.action === 'verify') delete result.data.cleanup;
    return result;
  };
  const initialized = await initialize(ctx);
  assert.equal(initialized.ok, false);
  assert.equal(initialized.phase, 'needs-verification');
  assert.equal((await status(ctx)).phase, 'needs-verification');
});

test('disabled plugin never creates verification sessions', async t => {
  const ctx = fixture(t); await initialize(ctx); ctx.calls.length = 0;
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { enabled: false, loginConfirmed: true, server: ctx.server });
  assert.equal((await verify(ctx)).phase, 'disabled');
  assert.equal(ctx.calls.length, 0);
});

test('concurrent initialization returns an actionable failed busy envelope', async t => {
  const ctx = fixture(t);
  await locked(path.join(ctx.loc.stateDir, 'initialize.lock'), async () => {
    const result = await initialize(ctx);
    assert.equal(result.ok, false); assert.equal(result.error.code, 'OPERATION_BUSY');
  });
});

test('native disable and re-enable requires fresh approval without clearing host credentials', async t => {
  const { observeLifecycle } = await import('../src/runtime.mjs');
  const ctx = fixture(t); await initialize(ctx); ctx.calls.length = 0;
  await observeLifecycle({ active: false, registered: true, reason: 'native-plugin-disabled' }, ctx);
  await observeLifecycle({ active: true, registered: true, reason: 'native-plugin-enabled' }, ctx);
  assert.equal((await status(ctx)).loginConfirmed, false);
  assert.equal((await initialize({ ...ctx, username: undefined, password: undefined })).phase, 'needs-login');
  assert.equal(ctx.calls.some(c => c.action === 'connect' || c.action === 'disconnect'), false);
});

test('ordinary setup and repair never create chat verification sessions', async t => {
  const ctx = fixture(t); delete ctx.verify;
  const result = await initialize(ctx);
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'needs-verification');
  assert.equal(ctx.calls.some(c => c.action === 'verify'), false);
  const { repair } = await import('../src/runtime.mjs');
  await repair(ctx);
  assert.equal(ctx.calls.some(c => c.action === 'verify'), false);
});

test('a signed-in status starts the catalog read and catalog() takes it over', async t => {
  const ctx = fixture(t);
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  let catalogStarted, catalogCalls = 0;
  const started = new Promise(resolve => { catalogStarted = resolve; });
  ctx.callAdapter = async input => {
    ctx.calls.push(input);
    if (input.action === 'catalog') { catalogCalls++; catalogStarted(); return { ok: true, data: { host: { id: 'host-1', connected: true }, engines: {} } }; }
    // The status read only finishes once the catalog read is running: sequential code would time out here.
    await Promise.race([started, new Promise((_, reject) => setTimeout(() => reject(new Error('catalog did not start alongside status')), 2_000))]);
    return { ok: true, data: { server: 'https://omni.test', host: { connected: true, id: 'host-1' }, engines: {} } };
  };
  const current = await status(ctx);
  assert.equal(current.host.connected, true);
  const result = await catalog(ctx);
  assert.equal(result.ok, true);
  assert.equal(catalogCalls, 1);
  assert.ok(fs.existsSync(path.join(ctx.loc.stateDir, 'catalog.json')));
  await catalog(ctx);
  assert.equal(catalogCalls, 2, 'a taken-over read is used once');
});

test('status starts no catalog read when signed out, disabled or asked not to', async t => {
  for (const [state, extra] of [[{ server: 'https://omni.test', enabled: true }, {}],
    [{ server: 'https://omni.test', enabled: false, loginConfirmed: true }, {}],
    [{ server: 'https://omni.test', enabled: true, loginConfirmed: true }, { prefetchCatalog: false }]]) {
    const ctx = fixture(t);
    saveJSON(path.join(ctx.loc.stateDir, 'state.json'), state);
    await status({ ...ctx, ...extra });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(ctx.calls.filter(c => c.action === 'catalog').length, 0, JSON.stringify(state));
  }
});

test('catalog() reads again when the early read is stale or the login changed', async t => {
  const ctx = fixture(t);
  const statePath = path.join(ctx.loc.stateDir, 'state.json');
  saveJSON(statePath, { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  let clock = 1_000;
  ctx.now = () => clock;
  await status(ctx);
  clock += 10_001;
  await catalog(ctx);
  assert.equal(ctx.calls.filter(c => c.action === 'catalog').length, 2);
  await status(ctx);
  saveJSON(statePath, { server: 'https://other.test', enabled: true, loginConfirmed: true });
  await catalog(ctx);
  const servers = ctx.calls.filter(c => c.action === 'catalog').map(c => c.server);
  assert.deepEqual(servers, ['https://omni.test', 'https://omni.test', 'https://omni.test', 'https://other.test']);
});

test('a slow Pi model refresh no longer holds the catalog for its full run', async t => {
  const ctx = fixture(t);
  ctx.dependencies.pi.path = '/fake/pi';
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  saveJSON(path.join(ctx.loc.agentDir, 'auth.json'), { 'openai-codex': { type: 'oauth' } });
  let release, finish, refreshCount = 0, refreshed = false;
  const gate = new Promise(resolve => { release = resolve; });
  const finished = new Promise(resolve => { finish = resolve; });
  ctx.piRefreshWaitMs = 20;
  ctx.runPiModelRefresh = async () => { refreshCount++; await gate; refreshed = true; finish(); return { code: 0 }; };
  ctx.callAdapter = async input => input.action === 'catalog' ? { ok: true, data: {
    host: { id: 'host-1', connected: true },
    engines: { pi: { installed: true, configured: true, ready: refreshed, models: refreshed ? [{ id: 'openai-codex/model-a' }] : [] } },
  } } : { ok: true, data: {} };
  const started = Date.now();
  const first = await Promise.race([catalog(ctx), new Promise((_, reject) => setTimeout(() => reject(new Error('catalog waited for the whole refresh')), 2_000))]);
  assert.ok(Date.now() - started < 2_000);
  assert.equal(first.data.engines.pi.models.length, 0);
  release();
  // The refresh keeps running after the first read returned; wait for it, not for a fixed time.
  await finished;
  const second = await catalog(ctx);
  assert.equal(second.data.engines.pi.models.length, 1);
  assert.equal(refreshCount, 1);
});

test('verify waits for a Pi model refresh that the Settings page started', async t => {
  const ctx = fixture(t);
  ctx.dependencies = { ok: true, omnigent: { available: true, python: '/fake/python', path: '/fake/omnigent' },
    claude: { available: false }, codex: { available: false }, pi: { available: true, path: '/fake/pi' } };
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  saveJSON(path.join(ctx.loc.agentDir, 'auth.json'), { 'openai-codex': { type: 'oauth' } });
  let release, refreshCount = 0, refreshed = false;
  const gate = new Promise(resolve => { release = resolve; });
  ctx.runPiModelRefresh = async () => { refreshCount++; await gate; refreshed = true; return { code: 0 }; };
  ctx.callAdapter = async input => {
    if (input.action === 'catalog') return { ok: true, data: { host: { id: 'host-1', connected: true },
      engines: { pi: { installed: true, configured: true, ready: refreshed, models: refreshed ? [{ id: 'openai-codex/model-a' }] : [] } } } };
    if (input.action === 'verify') return { ok: true, data: refreshed
      ? { engine: 'pi', ok: true, reply: 'OMNIGENT_CONNECTION_OK', sessionId: 'test-pi', cleanup: 'stopped' }
      : { engine: 'pi', ok: false, reason: 'MODELS_UNAVAILABLE', cleanup: 'stopped' } };
    return { ok: true, data: {} };
  };
  const page = await catalog({ ...ctx, piRefreshWaitMs: 20 });
  assert.equal(page.data.engines.pi.models.length, 0);
  setTimeout(release, 50);
  const result = await verify({ ...ctx, engine: 'pi' });
  assert.equal(result.verification.pi.ok, true, JSON.stringify(result.verification.pi));
  assert.equal(result.phase, 'ready');
  assert.equal(refreshCount, 1);
});

test('an early catalog read that fails with nobody taking it over is not an unhandled rejection', async t => {
  const ctx = fixture(t);
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  fs.mkdirSync(path.join(ctx.loc.stateDir, 'catalog.json'));
  const unhandled = [];
  const listener = reason => unhandled.push(reason);
  process.on('unhandledRejection', listener);
  t.after(() => process.off('unhandledRejection', listener));
  ctx.callAdapter = async input => input.action === 'catalog'
    ? { ok: true, data: { host: { id: 'host-1', connected: true }, engines: {} } }
    : { ok: true, data: { server: 'https://omni.test', host: { connected: false, id: 'host-1' }, engines: {} } };
  await status(ctx);
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.deepEqual(unhandled, []);
});

test('an early catalog read that ends after a disconnect does not write the catalog back', async t => {
  const ctx = fixture(t);
  const statePath = path.join(ctx.loc.stateDir, 'state.json');
  saveJSON(statePath, { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let finished;
  const done = new Promise(resolve => { finished = resolve; });
  ctx.callAdapter = async input => {
    if (input.action !== 'catalog') return { ok: true, data: { server: 'https://omni.test', host: { connected: false, id: 'host-1' }, engines: {} } };
    await gate;
    setImmediate(finished);
    return { ok: true, data: { host: { id: 'host-1', connected: true }, engines: {} } };
  };
  await status(ctx);
  saveJSON(statePath, { server: 'https://omni.test', enabled: true, loginConfirmed: false });
  release();
  await done;
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(fs.existsSync(path.join(ctx.loc.stateDir, 'catalog.json')), false);
});

test('status reads started together share one early catalog read', async t => {
  const ctx = fixture(t);
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  await Promise.all([status(ctx), status(ctx), status(ctx)]);
  await catalog(ctx);
  assert.equal(ctx.calls.filter(c => c.action === 'catalog').length, 1);
});

test('acceptance skips the early read on its last status and waits for a whole catalog', async () => {
  const { acceptance } = await import('../src/acceptance.mjs');
  const seen = [];
  const runtime = {
    status: async options => { seen.push(['status', options.prefetchCatalog]); return { enabled: true, loginConfirmed: true, phase: 'ready', host: { connected: true }, installedEngines: ['pi'] }; },
    catalog: async options => { seen.push(['catalog', options.piRefreshWaitMs]); return { ok: true, data: { host: { connected: true }, engines: { pi: { ready: true, agentId: 'a', models: [{ id: 'm' }] } } } }; },
    verify: async () => ({ verification: { pi: { ok: true, reply: 'OMNIGENT_CONNECTION_OK', cleanup: 'stopped' } } }),
  };
  await acceptance({ runtime, chat: true });
  assert.deepEqual(seen, [['status', undefined], ['catalog', 35_000], ['status', false]]);
});

test('verify waits past the Settings page budget for a Pi model refresh it started', async t => {
  // Takes about 5.5 s on purpose: the Settings page gives up after 5 s, verify must not.
  const ctx = fixture(t);
  ctx.dependencies = { ok: true, omnigent: { available: true, python: '/fake/python', path: '/fake/omnigent' },
    claude: { available: false }, codex: { available: false }, pi: { available: true, path: '/fake/pi' } };
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true });
  saveJSON(path.join(ctx.loc.agentDir, 'auth.json'), { 'openai-codex': { type: 'oauth' } });
  let refreshed = false;
  ctx.runPiModelRefresh = async () => { await new Promise(resolve => setTimeout(resolve, 5_500)); refreshed = true; return { code: 0 }; };
  ctx.callAdapter = async input => {
    if (input.action === 'catalog') return { ok: true, data: { host: { id: 'host-1', connected: true },
      engines: { pi: { installed: true, configured: true, ready: refreshed, models: refreshed ? [{ id: 'openai-codex/model-a' }] : [] } } } };
    if (input.action === 'verify') return { ok: true, data: refreshed
      ? { engine: 'pi', ok: true, reply: 'OMNIGENT_CONNECTION_OK', sessionId: 'test-pi', cleanup: 'stopped' }
      : { engine: 'pi', ok: false, reason: 'MODELS_UNAVAILABLE', cleanup: 'stopped' } };
    return { ok: true, data: {} };
  };
  const result = await verify({ ...ctx, engine: 'pi' });
  assert.equal(result.verification.pi.ok, true, JSON.stringify(result.verification.pi));
});

// ---- replacing the managed Omnigent (A.3) -----------------------------------------------------

// A managed Omnigent of `version`: discovery sees it, the installer is a stub that records its calls.
function managedFixture(t, version = '0.16.0') {
  const ctx = fixture(t);
  const managedBin = path.join(ctx.loc.stateDir, 'bin', 'omnigent');
  const python = path.join(ctx.loc.stateDir, 'uv', 'tools', 'omnigent', 'bin', 'python');
  const found = { ...ctx.dependencies, omnigent: { available: true, path: managedBin, python, version } };
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true, phase: 'ready' });
  const events = [];
  const adapter = ctx.callAdapter;
  const managed = {
    ...ctx, events, found,
    replacement: { ok: true, changed: true, installed: ['omnigent'], warnings: [], upgrade: { state: 'applied', from: version, to: '0.23.0' },
      ...found, omnigent: { available: true, path: managedBin, python, version: '0.23.0' } },
    stop: { ok: true, data: { stopped: true, reason: 'terminated' } },
    diskLow: () => false,
    // What would still run from the copy once the host is stopped: nothing, unless a test says otherwise.
    survivors: async () => ({ inUse: false, known: true }), scans: [],
  };
  managed.options = (extra = {}) => ({
    loc: ctx.loc, server: ctx.server, discover: async () => found, diskLow: () => managed.diskLow(),
    survivors: async (toolDir, scan) => { managed.scans.push({ toolDir, ...scan, run: typeof scan.run }); return managed.survivors(toolDir, scan); },
    callAdapter: async input => {
      events.push(`adapter:${input.action}`);
      return input.action === 'stop_host' ? managed.stop : adapter(input);
    },
    install: async settings => { events.push(`install:update=${settings.update}`); return managed.replacement; },
    ...extra,
  });
  return managed;
}

test('repair --update stops the plugin host before it replaces Omnigent, then starts the host again', async t => {
  const ctx = managedFixture(t);
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(ctx.events.slice(0, 3), ['adapter:stop_host', 'install:update=true', 'adapter:status']);
  assert.ok(ctx.events.includes('adapter:connect'), 'the new host is started by the ordinary connect path');
  assert.ok(ctx.events.indexOf('adapter:stop_host') < ctx.events.indexOf('adapter:connect'));
});

test('a plain repair or install never stops the host itself: the installer decides, and only when idle', async t => {
  const ctx = managedFixture(t);
  const result = await runtime.repair(ctx.options());
  assert.equal(result.ok, true);
  assert.equal(ctx.events.includes('adapter:stop_host'), false);
  assert.ok(ctx.events.includes('install:update=false'));
});

test('an image or global Omnigent is never stopped for an update', async t => {
  const ctx = managedFixture(t);
  ctx.found.omnigent = { ...ctx.found.omnigent, path: '/usr/local/bin/omnigent' };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, true);
  assert.equal(ctx.events.includes('adapter:stop_host'), false);
});

test('when the host will not stop, nothing is installed and the error says so', async t => {
  const ctx = managedFixture(t);
  ctx.stop = { ok: false, error: { code: 'HOST_STOP_TIMEOUT', message: 'still running' } };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'error');
  assert.equal(result.issue.code, 'HOST_STOP_TIMEOUT');
  assert.deepEqual(ctx.events, ['adapter:stop_host']);
  const described = (await status(ctx.options())).issue;
  assert.equal(described.code, 'HOST_STOP_TIMEOUT');
  assert.equal(described.action, 'retry');
});

test('a disk too small for the new copy is reported before the host is stopped', async t => {
  const ctx = managedFixture(t);
  ctx.diskLow = () => true;
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.deepEqual(ctx.events, [], 'the running host was not touched');
});

test('an update that the installer could not apply becomes OMNIGENT_UPGRADE_PENDING, not a missing dependency', async t => {
  const ctx = managedFixture(t);
  ctx.replacement = { ...ctx.replacement, ok: false, changed: false, installed: [], upgrade: { state: 'pending', from: '0.16.0', to: '0.23.0', reason: 'in-use' },
    omnigent: ctx.found.omnigent, issues: ['Omnigent 0.16.0 was not replaced because a process still runs from it (OMNIGENT_UPGRADE_PENDING).'] };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'error');
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /still runs from it/);
  const described = (await status(ctx.options())).issue;
  assert.equal(described.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.equal(described.action, 'repair');
});

test('a failed dependency install without an upgrade notice stays DEPENDENCIES_MISSING', async t => {
  const ctx = managedFixture(t);
  ctx.replacement = { ...ctx.replacement, ok: false, installed: [], upgrade: undefined, issues: ['Omnigent dependency installation failed.'] };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.issue.code, 'DEPENDENCIES_MISSING');
});

test('start-up preparation with a pending upgrade keeps the login phase and reports the notice', async t => {
  const ctx = managedFixture(t);
  ctx.replacement = { ...ctx.replacement, changed: false, installed: [], upgrade: { state: 'pending', from: '0.16.0', to: '0.23.0', reason: 'in-use' }, omnigent: ctx.found.omnigent };
  const result = await prepare(ctx.options());
  assert.equal(result.ok, true);
  assert.equal(result.phase, 'needs-verification');
  assert.deepEqual(result.dependencies.upgrade, { state: 'pending', from: '0.16.0', to: '0.23.0', reason: 'in-use' });
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'state.json'), 'utf8'));
  assert.equal(stored.issue ?? null, null, 'a pending upgrade is not an error state');
});

test('status shows the pending upgrade and the installed version; a pinned or foreign Omnigent shows none', async t => {
  const ctx = managedFixture(t, '0.16.0');
  const due = await status(ctx.options());
  assert.equal(due.omnigentVersion, '0.16.0');
  assert.equal(due.upgrade.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.equal(due.upgrade.action, 'repair');
  assert.deepEqual([due.upgrade.from, due.upgrade.to], ['0.16.0', '0.23.0']);
  assert.match(due.upgrade.hints.en, /repair --update/);
  assert.equal('upgrade' in await status(managedFixture(t, '0.23.0').options()), false);
  const foreign = managedFixture(t, '0.16.0');
  foreign.found.omnigent = { ...foreign.found.omnigent, path: '/usr/local/bin/omnigent' };
  assert.equal('upgrade' in await status(foreign.options()), false);
  const pinned = managedFixture(t, '0.17.1');
  assert.equal('upgrade' in await status(pinned.options({ env: { ...process.env, PI_OMNIGENT_VERSION: '0.17.1' } })), false, 'the override env is the pin');
});

// ---- why the upgrade is pending, what the Settings page shows, and what `repair --update` leaves running ----

const MIB = 1024 ** 2;
const attempt = (ctx, fields) => writeAttempt(ctx.loc.stateDir, { state: 'pending', from: '0.16.0', to: '0.23.0', ...fields });

test('status says why the upgrade is pending and what finishes it, and offers it as the issue the Settings page shows', async t => {
  const ctx = managedFixture(t);
  attempt(ctx, { reason: 'low-disk', free: 800 * MIB, needed: 2300 * MIB });
  const view = await status(ctx.options());
  assert.equal(view.upgrade.reason, 'low-disk');
  assert.equal(view.upgrade.command, 'pi-omnigent repair --update');
  assert.deepEqual([view.upgrade.free, view.upgrade.needed], [800 * MIB, 2300 * MIB]);
  assert.match(view.upgrade.hints.en, /800 MiB free where the plugin keeps it, about 2\.2 GiB needed/);
  assert.match(view.upgrade.hints['zh-TW'], /800 MiB/);
  // the issue is the same notice, in the shape the page forwards (code, message, hints, action)
  assert.equal(view.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.equal(view.issue.action, 'repair');
  assert.equal(view.issue.derived, true, 'marked, so that doctor does not count it twice');
  assert.deepEqual(view.issue.hints, view.upgrade.hints);
  assert.ok(view.issue.message.length <= 512);
  for (const language of ['en', 'zh-TW', 'zh-CN']) assert.ok(view.issue.hints[language].length <= 512, language);
  assert.match(view.issue.hints.en, /pi-omnigent repair --update/);
});

test('every reason reaches the issue text with its own facts: what runs, uv\'s error, the check that failed', async t => {
  const cases = [
    [{ reason: 'in-use', blockers: [{ pid: 4242, program: 'bin/python', host: true }, { pid: 4243, program: 'bin/omnigent' }], blockerCount: 6 }, /pid 4242 \(host, bin\/python\), pid 4243 \(bin\/omnigent\), and 4 more/],
    [{ reason: 'in-use', known: false }, /could not be checked whether processes still run from it/],
    [{ reason: 'download-failed', detail: "Failed to fetch: 'http://index.invalid': Connection refused (os error 111)" }, /Downloading 0\.23\.0 failed before anything was changed \(Failed to fetch: 'http:\/\/index\.invalid': Connection refused/],
    [{ reason: 'verify-failed', detail: 'it reports 0.99.0' }, /did not pass its checks \(it reports 0\.99\.0\)/],
    [{ reason: 'rolled-back', detail: 'uv timed out' }, /Installing 0\.23\.0 failed \(uv timed out\); the old copy was put back unchanged/],
    [{ reason: 'newer-installed' }, /a newer release, 0\.16\.0, is installed/],
  ];
  for (const [fields, pattern] of cases) {
    const ctx = managedFixture(t);
    attempt(ctx, fields);
    const view = await status(ctx.options());
    assert.equal(view.upgrade.reason, fields.reason);
    assert.match(view.issue.hints.en, pattern, JSON.stringify(fields));
    assert.ok(!JSON.stringify(view).includes('hunter2'));
  }
});

test('a record of another upgrade, or none, gives the plain notice; a pinned Omnigent shows nothing at all', async t => {
  const ctx = managedFixture(t);
  attempt(ctx, { reason: 'in-use', from: '0.15.0' });
  const other = await status(ctx.options());
  assert.equal('reason' in other.upgrade, false);
  assert.match(other.upgrade.hints.en, /Omnigent 0\.16\.0 is installed, but this plugin expects 0\.23\.0/);
  assert.equal(other.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  const current = managedFixture(t, '0.23.0');
  attempt(current, { reason: 'in-use', from: '0.23.0' });
  const view = await status(current.options());
  assert.equal('upgrade' in view, false);
  assert.equal('issue' in view, false);
});

test('an issue the state already holds is not replaced; an upgrade issue it holds gets the specific text', async t => {
  const ctx = managedFixture(t);
  attempt(ctx, { reason: 'low-disk', free: 1 * MIB, needed: 2300 * MIB });
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true, phase: 'error', issue: { code: 'HOST_STOP_TIMEOUT', message: 'still running' } });
  const other = await status(ctx.options());
  assert.equal(other.issue.code, 'HOST_STOP_TIMEOUT');
  assert.equal('derived' in other.issue, false);
  assert.ok(other.upgrade.reason, 'the upgrade notice is still there');
  saveJSON(path.join(ctx.loc.stateDir, 'state.json'), { server: 'https://omni.test', enabled: true, loginConfirmed: true, phase: 'error',
    issue: { code: 'OMNIGENT_UPGRADE_PENDING', message: 'x', details: ['one'] } });
  const own = await status(ctx.options());
  assert.equal(own.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.equal('derived' in own.issue, false);
  assert.deepEqual(own.issue.details, ['one']);
  assert.match(own.issue.hints.en, /1 MiB free/);
});

test('while a replacement is running or was interrupted, status says so and what to type', async t => {
  const ctx = managedFixture(t);
  fs.mkdirSync(path.join(ctx.loc.stateDir, 'uv', 'tools', 'omnigent.aside'), { recursive: true });
  const view = await status(ctx.options());
  assert.equal(view.upgrade.reason, 'replacing');
  assert.equal(view.upgrade.command, 'pi-omnigent repair');
  assert.match(view.issue.hints.en, /Omnigent is being replaced \(0\.16\.0 to 0\.23\.0\)/);
  assert.match(view.issue.hints.en, /run pi-omnigent repair, which puts the old copy back or finishes the check/);
  // and when nothing of the installed copy is left to read, the upgrade is still shown
  ctx.found.omnigent = { available: false, path: null };
  const gone = await status(ctx.options());
  assert.equal(gone.upgrade.reason, 'replacing');
  assert.equal(gone.upgrade.from, '', 'no version to name');
});

test('a damaged copy of the pinned version is reported as pending, with the damage', async t => {
  const ctx = managedFixture(t, '0.23.0');
  installEnv(ctx.loc.stateDir, '0.23.0', { damaged: 'missing-core-distribution' });
  const view = await status(ctx.options());
  assert.equal(view.upgrade.damage, 'missing-core-distribution');
  assert.match(view.upgrade.hints.en, /damaged \(its core metadata is missing\)/);
  assert.equal(view.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  const healthy = managedFixture(t, '0.23.0');
  installEnv(healthy.loc.stateDir, '0.23.0');
  assert.equal('upgrade' in await status(healthy.options()), false);
});

// A signed-in installation whose receipts let the old host be started again (as a restart of Pi Web would).
async function signedIn(t, over = {}) {
  const ctx = managedFixture(t);
  const hostId = 'host-1', calls = ctx.events;
  const answers = { stop_host: { ok: true, data: { stopped: true, reason: 'terminated' } }, resume: null };
  const adapter = async input => {
    calls.push(`adapter:${input.action}${input.action === 'resume' ? `:${input.resumeHostId}:${input.allowManagedHost}` : ''}`);
    if (input.action === 'stop_host') return answers.stop_host;
    if (input.action === 'resume' && answers.resume) return answers.resume;
    if (input.action === 'status') return { ok: true, data: { server: 'https://omni.test', host: { id: hostId, connected: true }, engines: {} } };
    return { ok: true, data: { server: 'https://omni.test', workspace: ctx.loc.home, host: { id: hostId, connected: true } } };
  };
  const options = (extra = {}) => ({ loc: ctx.loc, server: 'https://omni.test', discover: async () => ctx.found, callAdapter: adapter, diskLow: async () => false,
    survivors: async (toolDir, scan) => { ctx.scans.push({ toolDir, ...scan, run: typeof scan.run }); return ctx.survivors(toolDir, scan); },
    install: async settings => { calls.push(`install:update=${settings.update}:hostStopped=${settings.hostStopped}`); return ctx.replacement; }, ...over, ...extra });
  // log in once, the way the Settings page does, so the receipts exist
  const logged = await runtime.initialize({ ...options(), username: 'synthetic', password: 'synthetic-only', install: async () => ({ ...ctx.found, ok: true, changed: false, installed: [], issues: [], warnings: [] }) });
  assert.equal(logged.ok, true, JSON.stringify(logged));
  calls.length = 0;
  return Object.assign(ctx, { answers, options, calls });
}
const refusal = (ctx, upgrade, issues = ['Omnigent 0.16.0 is still installed and working. (OMNIGENT_UPGRADE_PENDING)']) => {
  ctx.replacement = { ...ctx.found, ok: false, changed: false, installed: [], warnings: [], issues, upgrade: { state: 'pending', from: '0.16.0', to: '0.23.0', ...upgrade } };
};

test('repair --update that is refused after the host was stopped starts the old host again from its receipts', async t => {
  const ctx = await signedIn(t);
  refusal(ctx, { reason: 'in-use', blockers: [{ pid: 77, program: 'bin/python' }], blockerCount: 1 });
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.hostRestarted, true);
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'install:update=true:hostStopped=true', 'adapter:resume:host-1:true']);
  assert.equal(result.phase, 'needs-verification', 'the old host is back; the page is not stuck in an error');
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.deepEqual(result.issue.details, ['Omnigent 0.16.0 is still installed and working. (OMNIGENT_UPGRADE_PENDING)'], 'nothing about a stopped host: it is running');
  const stored = JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'state.json'), 'utf8'));
  assert.equal(stored.phase, 'needs-verification');
  assert.equal(stored.loginConfirmed, true, 'the login and the receipts are kept');
  assert.equal(stored.issue ?? null, null);
});

test('when the old host cannot be started again, the result says it is stopped and gives the command that starts it', async t => {
  const ctx = await signedIn(t);
  refusal(ctx, { reason: 'rolled-back', detail: 'uv timed out' });
  ctx.answers.resume = { ok: false, error: { code: 'SERVER_UNREACHABLE' } };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.hostRestarted, false);
  assert.equal(result.phase, 'error');
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.equal(result.issue.details.at(-1), 'The plugin\'s Omnigent host was stopped for the update and is not running. Start it again with: pi-omnigent repair');
  const view = await status(ctx.options());
  assert.equal(view.issue.details.at(-1), result.issue.details.at(-1), 'status keeps saying so');
});

test('a replacement that could not even leave an Omnigent behind says the host is stopped, without trying to start it', async t => {
  const ctx = await signedIn(t);
  ctx.replacement = { ...ctx.found, ok: false, changed: false, installed: [], warnings: [], omnigent: { available: false, path: null }, issues: ['could not be put back automatically'],
    upgrade: { state: 'pending', from: '0.16.0', to: '0.23.0', reason: 'rollback-failed' } };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.hostRestarted, false);
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'install:update=true:hostStopped=true'], 'there is no Omnigent to start it with');
  assert.match(result.issue.details.at(-1), /Start it again with: pi-omnigent repair$/);
});

test('an install that throws leaves the host running, and the error goes on', async t => {
  const ctx = await signedIn(t);
  await assert.rejects(runtime.repair(ctx.options({ update: true, install: async () => { ctx.calls.push('install'); throw new Error('boom'); } })), /boom/);
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'install', 'adapter:resume:host-1:true']);
});

test('nothing that this plugin did not stop is started again', async t => {
  const ctx = await signedIn(t);
  ctx.answers.stop_host = { ok: true, data: { stopped: false, reason: 'no-managed-host' } };
  refusal(ctx, { reason: 'in-use', blockers: [{ pid: 9, program: 'bin/python', host: true }], blockerCount: 1 });
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal('hostRestarted' in result, false);
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'install:update=true:hostStopped=false']);
});

test('a refusal for lack of disk names the numbers and stops nothing', async t => {
  const ctx = await signedIn(t);
  const result = await runtime.repair(ctx.options({ update: true, diskLow: async () => ({ free: 700 * MIB, needed: 2300 * MIB }) }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /700 MiB free where the plugin keeps it, about 2\.2 GiB needed/);
  assert.deepEqual(ctx.calls, [], 'the running host was not touched');
});

test('a host that will not leave in time says it may still stop, and what starts it then', async t => {
  const ctx = await signedIn(t);
  ctx.answers.stop_host = { ok: false, error: { code: 'HOST_STOP_TIMEOUT', message: 'still running' } };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.issue.code, 'HOST_STOP_TIMEOUT');
  assert.match(result.issue.details[0], /may still stop by itself\. If it does, start it again with: pi-omnigent repair$/);
  assert.deepEqual(ctx.calls, ['adapter:stop_host']);
});

test('a start of Pi Web whose replacement failed goes on with the old Omnigent and says why, without an error state', async t => {
  const ctx = managedFixture(t);
  ctx.replacement = { ...ctx.replacement, changed: false, installed: [], omnigent: ctx.found.omnigent,
    upgrade: { state: 'pending', from: '0.16.0', to: '0.23.0', reason: 'download-failed', detail: "Failed to fetch: 'http://index.invalid': Connection refused" } };
  attempt(ctx, { reason: 'download-failed', detail: "Failed to fetch: 'http://index.invalid': Connection refused" });
  const result = await prepare(ctx.options());
  assert.equal(result.ok, true);
  assert.equal(result.dependencies.upgrade.reason, 'download-failed');
  const view = await status(ctx.options());
  assert.match(view.issue.hints.en, /Downloading 0\.23\.0 failed before anything was changed/);
  assert.equal(view.phase, 'needs-verification');
});

test('install-dependencies takes the same lock as every other operation', async t => {
  const ctx = managedFixture(t);
  const installed = [];
  const install = async settings => { installed.push(settings); return ctx.replacement; };
  const env = { HOME: ctx.loc.home, PI_CODING_AGENT_DIR: ctx.loc.agentDir, PI_OMNIGENT_STATE_DIR: ctx.loc.stateDir };
  const free = await runtime.installDependenciesLocked({ env, loc: ctx.loc, install, update: true });
  assert.equal(free.ok, true);
  assert.equal(installed.length, 1);
  assert.equal(installed[0].update, true);
  assert.equal(installed[0].stateDir, ctx.loc.stateDir);
  let during;
  const held = await locked(path.join(ctx.loc.stateDir, 'initialize.lock'), async () => {
    during = await runtime.installDependenciesLocked({ env, loc: ctx.loc, install });
    return 'held';
  });
  assert.equal(held, 'held');
  assert.equal(during.ok, false);
  assert.equal(during.busy, true);
  assert.equal(during.error.code, 'OPERATION_BUSY');
  assert.equal(installed.length, 1, 'nothing was installed beside another operation');
});

// ---- what stopping the host does not end, and a command that runs inside the host's own conversation ----

const survivor = (pid, program, host = false) => ({ pid, program, ...(host ? { host: true } : {}) });

test('repair --update scans once before it stops anything, and refuses with nothing stopped when something besides the host would keep the copy in use', async t => {
  const ctx = managedFixture(t);
  saveJSON(path.join(ctx.loc.stateDir, 'host-process.json'), { pid: 4242, server: 'https://omni.test' });
  ctx.survivors = async () => ({ inUse: true, known: true, blockers: [survivor(900, 'bin/omnigent'), survivor(901, 'bin/python')], blockerCount: 2 });
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'error');
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /processes still run from it: pid 900 \(bin\/omnigent\), pid 901 \(bin\/python\)/);
  assert.match(result.issue.details[0], /Run it in an ordinary terminal/, 'it says where to run the command');
  assert.deepEqual(ctx.events, [], 'neither the host was stopped nor anything installed');
  assert.equal(ctx.scans.length, 1, 'one scan, before the stop');
  assert.equal(ctx.scans[0].toolDir, path.join(ctx.loc.stateDir, 'uv', 'tools', 'omnigent'));
  assert.deepEqual(ctx.scans[0].hostPids, [4242], 'the plugin\'s own host is the one the receipt names');
  assert.equal(ctx.scans[0].run, 'function');
  assert.equal(stateOnDisk(ctx).phase, 'error', 'the refusal is in the state, like the one for lack of disk');
});

test('a scan that cannot tell, or that fails, refuses as well: a host is not stopped for a copy that may stay in use', async t => {
  for (const survivors of [async () => ({ inUse: true, known: false }), async () => { throw new Error('boom'); }]) {
    const ctx = managedFixture(t);
    ctx.survivors = survivors;
    const result = await runtime.repair(ctx.options({ update: true }));
    assert.equal(result.ok, false);
    assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
    assert.match(result.issue.details[0], /could not be checked whether processes still run from it/);
    assert.deepEqual(ctx.events, []);
  }
});

test('with nothing else running from the copy, repair --update goes on exactly as before, and the scan costs no other call', async t => {
  const ctx = managedFixture(t);
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(ctx.events.slice(0, 3), ['adapter:stop_host', 'install:update=true', 'adapter:status']);
  assert.equal(ctx.scans.length, 1);
  assert.equal(ctx.scans[0].hostPids.length, 0, 'no receipt, no pid to leave out');
});

test('a plain repair, an image Omnigent and a copy that is not the plugin\'s are never scanned: nothing is stopped there', async t => {
  const plain = managedFixture(t);
  await runtime.repair(plain.options());
  assert.equal(plain.scans.length, 0);
  const foreign = managedFixture(t);
  foreign.found.omnigent = { ...foreign.found.omnigent, path: '/usr/local/bin/omnigent' };
  await runtime.repair(foreign.options({ update: true }));
  assert.equal(foreign.scans.length, 0);
});

test('a command that runs inside a conversation of the host is refused, with the way to run it, and the host is still running', async t => {
  const ctx = managedFixture(t);
  ctx.stop = { ok: false, error: { code: 'HOST_RUNS_THIS_COMMAND', message: 'x' } };
  const result = await runtime.repair(ctx.options({ update: true }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /started inside a conversation that runs on the plugin's own host/);
  assert.match(result.issue.details[0], /in an ordinary terminal window instead/);
  assert.match(result.issue.message, /一般的終端機視窗/, 'the message is the Traditional Chinese text');
  assert.deepEqual(ctx.events, ['adapter:stop_host'], 'only the adapter was asked, and it stopped nothing; no install, no restart');
});

// ---- the copy that was replaced is kept until a host has connected from the new one ----

// An hour ago, whole seconds: inside the one-week keep, whenever the suite runs. A fixed date expired on 2026-12-25
// and turned the rollback tests red, because rollback reads the real clock to decide whether the copy is still kept.
const KEPT_AT = Math.floor(Date.now() / 1000) * 1000 - 3_600_000;
const WEEK_MS = 7 * 24 * 3_600_000;
// The state after a replacement was accepted: the new copy is live and the old one is kept as the way back.
async function keptWorld(ctx, keptAt = KEPT_AT) {
  const state = ctx.loc.stateDir;
  installEnv(state, OLD);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.deepEqual(await keepAside(state, { now: () => keptAt }), { ok: true });
  return state;
}
const hostOf = manager => ({ id: 'host-1', connected: true, ...(manager ? { manager } : {}) });
const stateOnDisk = ctx => JSON.parse(fs.readFileSync(path.join(ctx.loc.stateDir, 'state.json'), 'utf8'));

test('a host of the plugin that connects releases the kept copy, once, and only that host does', async t => {
  for (const [manager, released] of [['plugin', true], ['kit', false], [undefined, false]]) {
    const ctx = managedFixture(t, NEW);
    const state = await keptWorld(ctx);
    const options = ctx.options({ username: 'u', password: 'synthetic-only', callAdapter: async input => input.action === 'connect'
      ? { ok: true, data: { server: 'https://omni.test', host: hostOf(manager) } } : { ok: true, data: { server: 'https://omni.test', host: hostOf(manager), engines: {} } } });
    const result = await runtime.initialize(options);
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(keptReplacement(state) === null, released, String(manager));
    assert.equal(fs.existsSync(previousOf(state)), !released, String(manager));
  }
});

test('a host that does not come up from the new copy keeps the old one, and the error says how to go back to it', async t => {
  const ctx = managedFixture(t, NEW);
  const state = await keptWorld(ctx);
  const options = ctx.options({ username: 'u', password: 'synthetic-only',
    callAdapter: async input => ({ ok: false, error: { code: 'HOST_START_FAILED', message: 'the host did not start', details: ['it exited'] } }) });
  const result = await runtime.initialize(options);
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'error');
  assert.deepEqual(result.error.details, ['it exited', `Omnigent ${NEW} replaced ${OLD}, and that copy is kept. If the new one is the cause, pi-omnigent repair --rollback puts it back.`]);
  assert.equal(stateOnDisk(ctx).issue.details.at(-1), result.error.details.at(-1), 'the page sees it too');
  assert.equal(keptReplacement(state)?.from, OLD, 'nothing was released');
  // A login problem is not the new copy's fault, and says nothing about going back
  const login = await runtime.initialize(ctx.options({ username: 'u', password: 'synthetic-only',
    callAdapter: async () => ({ ok: false, error: { code: 'NEEDS_LOGIN', message: 'sign in' } }) }));
  assert.equal(login.error.details, undefined);
  // and with nothing kept there is nothing to say
  const bare = managedFixture(t, NEW);
  const quiet = await runtime.initialize(bare.options({ username: 'u', password: 'synthetic-only',
    callAdapter: async () => ({ ok: false, error: { code: 'HOST_START_FAILED', message: 'x' } }) }));
  assert.equal(quiet.error.details, undefined);
});

test('a host that is started again from the receipts releases the kept copy too, when it is the plugin\'s', async t => {
  const ctx = await signedIn(t);
  const state = await keptWorld(ctx);
  const lifecycle = { active: true, registered: true };
  const resumeAs = async manager => {
    ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf(manager) } };
    const result = await runtime.resumeAuthorizedHost(ctx.options({ lifecycle, discover: discoverFrom(state) }));
    assert.equal(result.resumed, true, JSON.stringify(result));
  };
  await resumeAs('kit');
  await resumeAs(undefined);
  assert.deepEqual(ctx.calls, ['adapter:resume:host-1:true', 'adapter:resume:host-1:true']);
  assert.equal(keptReplacement(state)?.from, OLD, 'a host the kit runs is not started from this copy: nothing is released');
  await resumeAs('plugin');
  assert.equal(keptReplacement(state), null);
  assert.equal(fs.existsSync(previousOf(state)), false);
});

test('a host that cannot be started again from the receipts keeps the kept copy and names the way back', async t => {
  const ctx = await signedIn(t);
  const state = await keptWorld(ctx);
  ctx.answers.resume = { ok: false, error: { code: 'HOST_PROCESS_MISSING', message: 'x' } };
  const result = await runtime.resumeAuthorizedHost(ctx.options({ lifecycle: { active: true, registered: true }, discover: discoverFrom(state) }));
  assert.equal(result.ok, false);
  assert.equal(result.error.details.at(-1), `Omnigent ${NEW} replaced ${OLD}, and that copy is kept. If the new one is the cause, pi-omnigent repair --rollback puts it back.`);
  assert.equal(keptReplacement(state)?.from, OLD);
});

test('status shows the kept copy, what replaced it, since when and until when at the latest, and the command that goes back', async t => {
  const ctx = managedFixture(t, NEW);
  assert.equal('previousOmnigent' in await status(ctx.options()), false);
  await keptWorld(ctx);
  const view = await status(ctx.options());
  assert.deepEqual(view.previousOmnigent, { version: OLD, replacedBy: NEW, since: new Date(KEPT_AT).toISOString(), until: new Date(KEPT_AT + WEEK_MS).toISOString(), command: 'pi-omnigent repair --rollback' });
  assert.equal('issue' in view, false, 'a way back is not an issue');
});

// ---- pi-omnigent repair --rollback ----

// Signed in, with the old copy kept and the new one live (as after `repair --update`). Nothing outside the host
// runs from the copy unless a test says so; the old copy passes the plugin's guard.
async function rollbackWorld(t) {
  const ctx = await signedIn(t);
  const state = await keptWorld(ctx);
  ctx.state = state;
  ctx.idle = async () => ({ inUse: false, known: true });
  ctx.rollbackOptions = (extra = {}) => ctx.options({ discover: discoverFrom(state), guard: guardFrom(state), settle: (...args) => ctx.idle(...args), ...extra });
  return ctx;
}

test('rollback with no kept copy changes nothing, and says there is nothing to go back to', async t => {
  const ctx = await signedIn(t);
  installEnv(ctx.loc.stateDir, NEW);
  const result = await runtime.rollback(ctx.options({ discover: discoverFrom(ctx.loc.stateDir) }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'ROLLBACK_UNAVAILABLE');
  assert.equal(result.issue.action, null);
  assert.match(result.issue.hints.en, /There is no earlier Omnigent copy to go back to\./);
  assert.deepEqual(ctx.calls, [], 'nothing was asked of the adapter, nothing stopped');
  assert.equal(markerOf(toolDir(ctx.loc.stateDir)), NEW);
  assert.equal(readAttempt(ctx.loc.stateDir), null);
});

test('rollback stops the host, puts the kept copy back, checks it, starts the host again, and holds the newer release back', async t => {
  const ctx = await rollbackWorld(t);
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.rolledBack, { from: NEW, to: OLD });
  assert.equal(result.version, OLD);
  assert.equal(result.hostRestarted, true);
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'adapter:resume:host-1:true']);
  assert.deepEqual(working(ctx.state), { resolves: true, version: OLD });
  assert.equal(keptReplacement(ctx.state), null, 'nothing is kept after going back');
  assert.equal(replacementInProgress(ctx.state), false);
  assert.equal(result.upgrade.reason, 'rollback-requested');
  assert.equal(result.upgrade.command, 'pi-omnigent repair --update');
  assert.match(result.upgrade.hints.en, /put back at your request/);
  const record = readAttempt(ctx.state);
  assert.deepEqual([record.state, record.from, record.to, record.reason], ['pending', OLD, NEW, 'rollback-requested']);
  assert.equal(ctx.scans.length, 1, 'the scan before the stop is the same as the update\'s');
  assert.equal(stateOnDisk(ctx).phase, 'needs-verification', 'the old host is back, the page is not stuck in an error');
  // and the page says so afterwards
  const view = await status(ctx.options({ discover: discoverFrom(ctx.state) }));
  assert.equal(view.upgrade.reason, 'rollback-requested');
  assert.equal('previousOmnigent' in view, false);
});

test('after going back the newer release is installed again only by repair --update', async t => {
  const ctx = await rollbackWorld(t);
  assert.equal((await runtime.rollback(ctx.rollbackOptions())).ok, true);
  const uv = standInUv(ctx.state);
  const plain = await installDependencies(worldOptions(ctx.state, uv));
  assert.equal(plain.upgrade.reason, 'rollback-requested', 'the start of Pi Web does not take it back');
  assert.equal(markerOf(toolDir(ctx.state)), OLD);
  assert.equal(uv.calls.length, 0, 'not even a download');
  const asked = await installDependencies({ ...worldOptions(ctx.state, standInUv(ctx.state)), update: true });
  assert.equal(asked.upgrade?.state, 'applied', JSON.stringify(asked.upgrade));
  assert.equal(markerOf(toolDir(ctx.state)), NEW);
  assert.equal(readAttempt(ctx.state), null, 'the hold ends with the update');
});

test('rollback refuses with nothing stopped when something besides the host would keep the copy in use', async t => {
  const ctx = await rollbackWorld(t);
  ctx.survivors = async () => ({ inUse: true, known: true, blockers: [survivor(900, 'bin/omnigent')], blockerCount: 1 });
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], new RegExp(`^Omnigent ${NEW} is still installed and working\\. ${OLD} was not put back because processes still run from it: pid 900 \\(bin/omnigent\\)`));
  assert.match(result.issue.details[0], /run pi-omnigent repair --rollback, which stops the plugin's own host first\. Run it in an ordinary terminal/);
  assert.match(result.issue.hints.en, /pi-omnigent repair --rollback/);
  assert.deepEqual(ctx.calls, []);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
  assert.equal(markerOf(toolDir(ctx.state)), NEW);
  assert.equal(readAttempt(ctx.state), null);
});

test('rollback from inside a conversation of the host is refused with the way to run it, and nothing is changed', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.stop_host = { ok: false, error: { code: 'HOST_RUNS_THIS_COMMAND', message: 'x' } };
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /started inside a conversation that runs on the plugin's own host/);
  assert.match(result.issue.details[0], /Run pi-omnigent repair --rollback in an ordinary terminal window instead/);
  assert.deepEqual(ctx.calls, ['adapter:stop_host']);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
  assert.equal(markerOf(toolDir(ctx.state)), NEW);
});

test('a host that will not stop leaves rollback refused, with the same words as the update', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.stop_host = { ok: false, error: { code: 'HOST_STOP_TIMEOUT', message: 'still running' } };
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'HOST_STOP_TIMEOUT');
  assert.match(result.issue.details[0], /may still stop by itself\. If it does, start it again with: pi-omnigent repair$/);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
});

test('something that still runs from the copy after the host stopped: the host is started again, the copy stays, the answer says what runs', async t => {
  const ctx = await rollbackWorld(t);
  // the host that is started again is the plugin's own: its connecting does not use up the way back that was asked for
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  ctx.idle = async (toolDirectory, scan) => { ctx.settled = scan; return { inUse: true, known: true, blockers: [survivor(77, 'bin/python')], blockerCount: 1 }; };
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  assert.equal(result.hostRestarted, true);
  assert.equal(ctx.settled.waitForHost, true, 'it waits for the host that was just stopped to leave');
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'adapter:resume:host-1:true']);
  assert.match(result.issue.details[0], /was not put back because processes still run from it: pid 77 \(bin\/python\)/);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
  assert.equal(markerOf(toolDir(ctx.state)), NEW);
});

test('a swap that fails starts the host again from the copy that is live, and says the old copy is kept', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  const result = await runtime.rollback(ctx.rollbackOptions({ restore: async () => ({ ok: false, detail: 'the earlier copy could not be moved back (EACCES); nothing was changed' }) }));
  assert.equal(result.ok, false);
  assert.equal(result.hostRestarted, true);
  assert.equal(keptReplacement(ctx.state)?.from, OLD, 'the host that was started again did not release the copy that rollback is about');
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'adapter:resume:host-1:true']);
  assert.match(result.issue.details[0], /^Omnigent 0\.23\.0 is still installed and working\. 0\.16\.0 could not be put back \(the earlier copy could not be moved back \(EACCES\); nothing was changed\)\. Run pi-omnigent repair --rollback to try again/);
  assert.equal(readAttempt(ctx.state), null, 'nothing was put on hold: nothing changed');
});

test('a copy that is back but that the plugin\'s guard refuses is reported, and the host is not started from it', async t => {
  const ctx = await rollbackWorld(t);
  const result = await runtime.rollback(ctx.rollbackOptions({ guard: async () => ({ ok: false, reason: 'os-error-enoent' }) }));
  assert.equal(result.ok, false);
  assert.equal(result.phase, 'error');
  assert.deepEqual(result.rolledBack, { from: NEW, to: OLD });
  assert.equal(result.issue.code, 'MAINTENANCE_PRESERVATION_REQUIRED');
  assert.match(result.issue.details.at(-1), new RegExp(`^Omnigent ${OLD} is back, but it cannot be used as it is and the host was not started again\\. `));
  assert.deepEqual(ctx.calls, ['adapter:stop_host'], 'no host from a copy that is not accepted');
  assert.equal(working(ctx.state).version, OLD);
  assert.equal(stateOnDisk(ctx).issue.code, 'MAINTENANCE_PRESERVATION_REQUIRED');
});

test('a copy that is back but does not answer is a missing Omnigent, and no host is started from it', async t => {
  const ctx = await rollbackWorld(t);
  const live = discoverFrom(ctx.state);
  let asked = 0;
  const result = await runtime.rollback(ctx.rollbackOptions({ discover: async (...args) => ++asked === 1 ? live(...args) : { ...(await live(...args)), omnigent: { available: false, path: null } } }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'MISSING_OMNIGENT');
  assert.deepEqual(Object.keys(result.issue).sort(), ['code', 'details', 'message'], 'the state keeps the issue as every other one is kept');
  assert.match(result.issue.details.at(-1), /^Omnigent 0\.16\.0 is back, but it cannot be used as it is and the host was not started again\./);
  assert.deepEqual(ctx.calls, ['adapter:stop_host']);
  assert.equal(readAttempt(ctx.state).reason, 'rollback-requested');
});

test('a host that cannot be started again after rollback is said to be stopped, with what starts it', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.resume = { ok: false, error: { code: 'SERVER_UNREACHABLE' } };
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, true, 'the copy is back and checked');
  assert.equal(result.hostRestarted, false);
  assert.equal(result.detail, 'The plugin\'s Omnigent host was stopped for the update and is not running. Start it again with: pi-omnigent repair');
});

test('without a host of the plugin (a copy that nobody runs) rollback only swaps the copies and starts nothing', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.stop_host = { ok: true, data: { stopped: false, reason: 'no-managed-host' } };
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, true);
  assert.equal('hostRestarted' in result, false);
  assert.deepEqual(ctx.calls, ['adapter:stop_host']);
  assert.equal(working(ctx.state).version, OLD);
});

test('a replacement that was interrupted is finished by repair first: rollback refuses while one is waiting', async t => {
  const ctx = await rollbackWorld(t);
  fs.mkdirSync(path.join(ctx.state, 'uv', 'tools', 'omnigent.aside'), { recursive: true });
  const result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /Omnigent is being replaced/);
  assert.match(result.issue.details[0], /run pi-omnigent repair, which puts the old copy back or finishes the check/);
  assert.deepEqual(ctx.calls, []);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
});

test('rollback takes the lock every operation takes', async t => {
  const ctx = await rollbackWorld(t);
  const during = await locked(path.join(ctx.loc.stateDir, 'initialize.lock'), () => runtime.rollback(ctx.rollbackOptions()));
  assert.equal(during.busy, true);
  assert.equal(during.error.code, 'OPERATION_BUSY');
  assert.deepEqual(ctx.calls, []);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
});

// ---- the request to go back is recorded before the copies move ----

const previousRecord = state => JSON.parse(fs.readFileSync(path.join(state, 'replace', 'previous.json'), 'utf8'));
const EARLIER = Date.parse('2026-12-17T08:00:00Z');

test('rollback records the request before the first copy moves, and the record is the one the next start holds against', async t => {
  const ctx = await rollbackWorld(t);
  let seen = null;
  const restore = async stateDir => {
    seen = { attempt: readAttempt(stateDir), kept: fs.existsSync(previousOf(stateDir)), live: markerOf(toolDir(stateDir)), aside: replacementInProgress(stateDir) };
    return restorePrevious(stateDir);
  };
  const result = await runtime.rollback(ctx.rollbackOptions({ restore }));
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual([seen.attempt.state, seen.attempt.from, seen.attempt.to, seen.attempt.reason], ['pending', OLD, NEW, 'rollback-requested'], 'on disk when the swap starts');
  assert.deepEqual([seen.kept, seen.live, seen.aside], [true, NEW, false], 'and nothing had moved yet');
  assert.equal(readAttempt(ctx.state).reason, 'rollback-requested', 'and it is the record that stays');
});

test('a rollback that is refused or fails before anything moved takes its request back, and puts the record there was back as it was', async t => {
  const at = () => EARLIER;
  const earlier = { state: 'pending', from: OLD, to: NEW, reason: 'verify-failed', detail: 'it reports 0.99.0' };
  const startedFrom = async () => {
    const ctx = await rollbackWorld(t);
    writeAttempt(ctx.state, earlier, at);
    return ctx;
  };
  const unchanged = (ctx, why) => {
    const record = readAttempt(ctx.state);
    assert.deepEqual([record?.reason, record?.detail, record?.at], ['verify-failed', 'it reports 0.99.0', EARLIER], `${why}: the record that was there is the record that is there`);
    assert.equal(markerOf(toolDir(ctx.state)), NEW, why);
    assert.equal(keptReplacement(ctx.state)?.from, OLD, why);
    assert.equal(replacementInProgress(ctx.state), false, why);
  };
  // 1. the swap says no, having moved nothing
  let ctx = await startedFrom();
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  let result = await runtime.rollback(ctx.rollbackOptions({ restore: async () => ({ ok: false, detail: 'the earlier copy could not be moved back (EACCES); nothing was changed' }) }));
  assert.equal(result.ok, false);
  unchanged(ctx, 'refused swap');
  // 2. the swap throws something nobody expected: it goes on, the host that was stopped is started again, and the request is taken back
  ctx = await startedFrom();
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  await assert.rejects(runtime.rollback(ctx.rollbackOptions({ restore: async () => { throw new Error('boom'); } })), /boom/);
  unchanged(ctx, 'thrown swap');
  assert.deepEqual(ctx.calls, ['adapter:stop_host', 'adapter:resume:host-1:true'], 'the host is not left stopped');
  // 3. something still runs from the copy once the host is stopped: refused before the request was written
  ctx = await startedFrom();
  ctx.idle = async () => ({ inUse: true, known: true, blockers: [survivor(77, 'bin/python')], blockerCount: 1 });
  result = await runtime.rollback(ctx.rollbackOptions());
  assert.equal(result.ok, false);
  unchanged(ctx, 'copy in use');
  // 4. the request itself cannot be recorded: nothing moves, and the answer says so
  ctx = await rollbackWorld(t);
  fs.mkdirSync(path.join(ctx.state, 'replace', 'attempt.json'), { recursive: true });
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  let swapped = false;
  result = await runtime.rollback(ctx.rollbackOptions({ restore: async stateDir => { swapped = true; return restorePrevious(stateDir); } }));
  assert.equal(result.ok, false);
  assert.equal(swapped, false, 'no copy moves when the request could not be recorded');
  assert.match(result.issue.details[0], /0\.16\.0 could not be put back \(the request could not be recorded; nothing was changed\)\. Run pi-omnigent repair --rollback to try again/);
  assert.equal(result.hostRestarted, true);
  assert.equal(markerOf(toolDir(ctx.state)), NEW);
  assert.equal(keptReplacement(ctx.state)?.from, OLD);
});

test('a swap that was started and not finished keeps the request: the next start puts the old copy back or keeps the live one, and holds either way', async t => {
  const ctx = await rollbackWorld(t);
  ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
  // the swap moved the kept copy beside the tool folder and could not go on
  const result = await runtime.rollback(ctx.rollbackOptions({ restore: async stateDir => {
    fs.renameSync(previousOf(stateDir), asideOf(stateDir));
    return { ok: false, detail: 'the old copy could not be put back (EACCES)' };
  } }));
  assert.equal(result.ok, false);
  assert.equal(replacementInProgress(ctx.state), true);
  assert.deepEqual([readAttempt(ctx.state).reason, readAttempt(ctx.state).from, readAttempt(ctx.state).to], ['rollback-requested', OLD, NEW], 'the request stays while the swap waits');
});

test('rollback with an old copy that still waits beside the tool folder says a replacement is unfinished, not that there is nothing to go back to', async t => {
  const ctx = await signedIn(t);
  const state = ctx.loc.stateDir;
  // an accepted replacement whose old copy could not be kept: the new copy is live, the old one waits, nothing is kept yet
  installEnv(state, OLD);
  setAside(state, { from: OLD, to: NEW });
  installEnv(state, NEW);
  assert.equal(keptReplacement(state), null);
  const result = await runtime.rollback(ctx.options({ discover: discoverFrom(state), guard: guardFrom(state), settle: async () => ({ inUse: false, known: true }) }));
  assert.equal(result.ok, false);
  assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
  assert.match(result.issue.details[0], /^Omnigent is being replaced \(0\.16\.0 to 0\.23\.0\)/);
  assert.match(result.issue.details[0], /run pi-omnigent repair, which puts the old copy back or finishes the check\.$/);
  assert.deepEqual(ctx.calls, [], 'nothing was asked of the adapter, nothing stopped');
  assert.equal(readAttempt(state), null);
  // the page says the same, from what is on disk
  const view = await status(ctx.options({ discover: discoverFrom(state) }));
  assert.deepEqual([view.upgrade.reason, view.upgrade.from, view.upgrade.to, view.upgrade.command], ['replacing', OLD, NEW, 'pi-omnigent repair']);
  assert.equal('previousOmnigent' in view, false, 'there is no way back yet');
  // and the next start (or repair) is what keeps the old copy: then there is something to go back to
  const next = await installDependencies(worldOptions(state, standInUv(state)));
  assert.ok(next.steps.some(step => step.action === 'recovery' && step.status === 'committed'));
  assert.equal(keptReplacement(state)?.from, OLD);
  const again = await runtime.rollback(ctx.options({ discover: discoverFrom(state), guard: guardFrom(state), settle: async () => ({ inUse: false, known: true }) }));
  assert.equal(again.ok, true, JSON.stringify(again));
  assert.deepEqual(working(state), { resolves: true, version: OLD });
});

test('status names the direction of a swap that waits: a way back that was interrupted says it was going from the new release to the old one', async t => {
  const ctx = managedFixture(t, NEW);
  const state = await keptWorld(ctx);
  ctx.found.omnigent = { ...ctx.found.omnigent, version: NEW };
  // what restorePrevious leaves when it is stopped after moving the kept copy beside the tool folder
  fs.writeFileSync(path.join(state, 'replace', 'journal.json'), JSON.stringify({ schema: 1, phase: 'installing', from: NEW, to: OLD, rollback: true, links: [] }));
  fs.renameSync(previousOf(state), asideOf(state));
  const view = await status(ctx.options());
  assert.equal(view.upgrade.reason, 'replacing');
  assert.deepEqual([view.upgrade.from, view.upgrade.to], [NEW, OLD]);
  assert.match(view.upgrade.hints.en, /Omnigent is being replaced \(0\.23\.0 to 0\.16\.0\)/);
  assert.equal(view.upgrade.command, 'pi-omnigent repair');
  // a replacement that was going forward still says what it was
  const forward = managedFixture(t, OLD);
  installEnv(forward.loc.stateDir, OLD);
  setAside(forward.loc.stateDir, { from: OLD, to: NEW });
  const ahead = await status(forward.options());
  assert.deepEqual([ahead.upgrade.from, ahead.upgrade.to], [OLD, NEW]);
  assert.match(ahead.upgrade.hints.en, /Omnigent is being replaced \(0\.16\.0 to 0\.23\.0\)/);
});

// ---- a host that an earlier version of the plugin started, on a Mac ----

test('on a Mac a host that an earlier version started is not stopped by repair --update: the person is told to quit it by hand once, in all three languages', async t => {
  for (const [platform, mismatch] of [['darwin', true], ['linux', false]]) {
    const ctx = managedFixture(t);
    ctx.stop = { ok: false, error: { code: 'HOST_PROCESS_MISMATCH', message: 'x' } };
    const result = await runtime.repair(ctx.options({ update: true, platform }));
    assert.equal(result.ok, false, platform);
    assert.deepEqual(ctx.events, ['adapter:stop_host'], `${platform}: nothing was installed, nothing started`);
    if (!mismatch) {
      // elsewhere the answer is the one the adapter gave, with the generic text
      assert.equal(result.issue.code, 'HOST_PROCESS_MISMATCH');
      assert.ok(!/by hand|手動結束/.test(JSON.stringify(result.issue)), 'the Mac instruction is for a Mac');
      continue;
    }
    assert.equal(result.phase, 'error');
    assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
    assert.match(result.issue.details[0], /^Omnigent 0\.16\.0 is still installed and working, and nothing was stopped or changed\. The plugin's host on this Mac was started by an earlier version of the plugin/);
    assert.match(result.issue.details[0], /Quit it by hand once \(the "omnigent host" process, for example in Activity Monitor\), then run pi-omnigent repair --update again\. Run it in an ordinary terminal/);
    assert.match(result.issue.message, /這台 Mac 上的外掛主機是舊版外掛啟動的/, 'the message is the Traditional Chinese text');
    assert.match(result.issue.message, /請先手動結束它一次（名為 omnigent host 的程式，例如在「活動監視器」中），再重新執行 pi-omnigent repair --update。/);
    assert.ok(!/container|容器/.test(JSON.stringify(result.issue)), 'nothing about a container');
  }
});

test('on a Mac rollback says the same, with its own command, and changes nothing', async t => {
  for (const platform of ['darwin', 'linux']) {
    const ctx = await rollbackWorld(t);
    ctx.answers.stop_host = { ok: false, error: { code: 'HOST_PROCESS_MISMATCH', message: 'x' } };
    const result = await runtime.rollback(ctx.rollbackOptions({ platform }));
    assert.equal(result.ok, false, platform);
    assert.deepEqual(ctx.calls, ['adapter:stop_host'], platform);
    assert.equal(markerOf(toolDir(ctx.state)), NEW, platform);
    assert.equal(keptReplacement(ctx.state)?.from, OLD, platform);
    assert.equal(readAttempt(ctx.state), null, `${platform}: no request was recorded: nothing moved`);
    if (platform === 'linux') { assert.equal(result.issue.code, 'HOST_PROCESS_MISMATCH'); continue; }
    assert.equal(result.issue.code, 'OMNIGENT_UPGRADE_PENDING');
    assert.match(result.issue.details[0], new RegExp(`^Omnigent ${NEW} is still installed and working, and nothing was stopped or changed\\. The plugin's host on this Mac was started by an earlier version of the plugin`));
    assert.match(result.issue.details[0], /Quit it by hand once \(the "omnigent host" process, for example in Activity Monitor\), then run pi-omnigent repair --rollback again\. Run it in an ordinary terminal/);
    assert.match(result.issue.hints['zh-TW'], /請先手動結束它一次（名為 omnigent host 的程式，例如在「活動監視器」中），再重新執行 pi-omnigent repair --rollback。/);
    assert.match(result.issue.hints['zh-CN'], /请先手动结束它一次（名为 omnigent host 的进程，例如在“活动监视器”中），再重新执行 pi-omnigent repair --rollback。/);
    assert.match(result.issue.hints.en, /Quit it by hand once/);
  }
});

// ---- the way back, stopped at every change it makes ----

// What a start of the plugin makes of what was left: the installation step, with a uv that must not be needed.
async function startAfterwards(state) {
  const uv = standInUv(state);
  const result = await installDependencies(worldOptions(state, uv));
  return { result, uv };
}
const treeOf = state => fs.readdirSync(path.join(state, 'uv', 'tools')).filter(name => name.startsWith('omnigent')).sort();

test('rollback stopped at every change it makes: the next start ends with no change or with the requested rollback, never with an undone one', async t => {
  const KEPT_ISO = new Date(KEPT_AT).toISOString();
  const run = async at => {
    const ctx = await rollbackWorld(t);
    ctx.answers.resume = { ok: true, data: { server: 'https://omni.test', host: hostOf('plugin') } };
    const crash = crashPoint({ root: ctx.loc.root, at });
    let outcome;
    crash.arm();
    try { outcome = await runtime.rollback(ctx.rollbackOptions()); } catch (error) { outcome = { thrown: error }; } finally { crash.restore(); }
    return { ctx, crash, outcome };
  };
  // how many changes there are: one clean run, counted
  const clean = await run(Infinity);
  assert.equal(clean.outcome.ok, true, JSON.stringify(clean.outcome));
  const total = clean.crash.count;
  assert.ok(total >= 25, `the sweep covers ${total} changes`);
  const steps = clean.crash.trace.map(([, call, target]) => `${call} ${target}`);
  for (const wanted of [/replace\/attempt\.json/, /renameSync .*omnigent\.previous/, /renameSync .*omnigent\.aside/, /renameSync state\/uv\/tools\/omnigent$/, /replace\/journal\.json/]) {
    assert.ok(steps.some(step => wanted.test(step)), `the sweep includes ${wanted}: ${steps.join(' | ')}`);
  }
  const outcomes = [];
  for (let point = 1; point <= total; point++) {
    const { ctx, crash } = await run(point);
    assert.equal(crash.dead, true, `change ${point} is where the process died`);
    const state = ctx.state;
    const why = `died before change ${point} of ${total} (${crash.trace[point - 1].slice(1).join(' ')})`;
    const first = await startAfterwards(state);
    assert.equal(first.uv.calls.length, 0, `${why}: the start installs nothing and downloads nothing (an undone rollback would install the newer release again)`);
    const version = working(state).version;
    outcomes.push(version);
    if (version === NEW) {
      // no change: the new copy is live, the old one kept, as before and under its own record, and nothing holds the upgrade back
      assert.deepEqual(treeOf(state), ['omnigent', 'omnigent.previous'], why);
      assert.equal(markerOf(previousOf(state)), OLD, why);
      assert.deepEqual([previousRecord(state).from, previousRecord(state).to, previousRecord(state).keptAt], [OLD, NEW, KEPT_ISO], `${why}: the kept copy is the old release, replaced by the new one, with its own week`);
      assert.equal(readAttempt(state), null, `${why}: a request that nothing followed is cleared`);
      assert.equal(first.result.upgrade, undefined, why);
    } else {
      // the requested rollback: the old copy is live, nothing is kept, nothing waits, and the newer release is held back
      assert.equal(version, OLD, why);
      assert.deepEqual(treeOf(state), ['omnigent'], why);
      assert.equal(fs.existsSync(path.join(state, 'replace', 'previous.json')), false, why);
      assert.equal(fs.existsSync(path.join(state, 'replace', 'journal.json')), false, why);
      const hold = readAttempt(state);
      assert.deepEqual([hold?.reason, hold?.from, hold?.to], ['rollback-requested', OLD, NEW], why);
      assert.equal(first.result.upgrade?.reason, 'rollback-requested', why);
    }
    for (const name of ['omnigent', 'omni']) assert.equal(fs.readlinkSync(launcher(state, name)), path.join(toolDir(state), 'bin', name), `${why}: ${name} launcher`);
    assert.equal(working(state).resolves, true, why);
    // a second start changes nothing
    const second = await startAfterwards(state);
    assert.equal(second.uv.calls.length, 0, why);
    assert.equal(working(state).version, version, why);
    assert.deepEqual(treeOf(state), version === NEW ? ['omnigent', 'omnigent.previous'] : ['omnigent'], why);
  }
  // the swap is a single step: before it every point ends as it was, after it every point ends rolled back
  const flip = outcomes.indexOf(OLD);
  assert.ok(flip > 0, 'some points end with no change');
  assert.ok(outcomes.slice(0, flip).every(version => version === NEW) && outcomes.slice(flip).every(version => version === OLD), outcomes.join(' '));
  assert.equal(outcomes.length, total);
  t.diagnostic(`${total} places to stop: ${flip} end with no change, ${total - flip} with the requested rollback`);
});
