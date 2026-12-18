import path from 'node:path';
import fs from 'node:fs';
import { randomBytes } from 'node:crypto';
import { locations, readJSON, saveJSON, normalizeServer, locked, runJSON } from './common.mjs';
import { discover, installDependencies, maintenanceIssue, runCommand, runtimeEnv, wantedOmnigentVersion } from './installer.mjs';
import { isManaged, managedToolDir, pendingUpgrade, replacementShortage, settleToolIdle, survivesHostStop } from './upgrade.mjs';
import { KEPT_MAX_AGE_MS, holdForRollback, keptReplacement, readAttempt, releasePrevious, replacementInProgress, replacementJournal, restorePrevious, writeAttempt } from './replace.mjs';
import { ensureMaintenance } from './maintenance.mjs';
import { upgradeNotice } from './upgrade-text.mjs';
import { DEFAULT_PACKAGE_NAME, ownPackageName } from './locate.mjs';
import { describeIssue } from './issues.mjs';

const ENGINES = ['claude', 'codex', 'pi'];
// How long a catalog read waits for `pi update --models` when the Pi model list is
// empty: the Settings page (the default) versus verify, acceptance and the CLI.
const PI_REFRESH_WAIT_MS = 5_000;
export const FULL_CATALOG_WAIT_MS = 35_000;
const piRefreshes = new Map();
const statePath = loc => path.join(loc.stateDir, 'state.json');
const stateOf = loc => readJSON(statePath(loc), { phase: 'new', enabled: true });
function writeState(loc, changes) {
  const next = { ...stateOf(loc), ...changes, updatedAt: new Date().toISOString() };
  saveJSON(statePath(loc), next); return next;
}
function hostEnvironment(loc, env) {
  const next = { ...env, OMNIGENT_CONFIG_HOME: loc.omniDir, OMNIGENT_DATA_DIR: loc.omniDataDir };
  for (const key of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR']) {
    if (next[key]?.startsWith(path.join(loc.omniDataDir, 'codex-native') + path.sep)
      || next[key]?.startsWith(path.join(loc.omniDataDir, 'claude-native') + path.sep)) delete next[key];
  }
  return next;
}
async function context(options = {}) {
  const loc = { ...locations(options.env || process.env), ...(options.loc || {}) };
  const env = hostEnvironment(loc, options.env || process.env);
  env.PATH = [path.join(loc.stateDir, 'bin'), path.join(loc.stateDir, 'node', 'node_modules', '.bin'), env.PATH].filter(Boolean).join(path.delimiter);
  const dependencies = options.dependencies || await (options.discover || discover)(env, { fresh: options.freshDependencies === true });
  const execute = options.callAdapter || (async input => {
    const python = dependencies.omnigent?.python;
    if (!python) return { ok: false, error: { code: 'DEPENDENCIES_MISSING', message: 'Omnigent Python 尚未安裝；請執行設定／修復。' } };
    return runJSON(python, ['-I', '-B', path.join(loc.root, 'src', 'omnigent.py')], input,
      { env: runtimeEnv(dependencies, env), timeout: input.action === 'verify' ? 300_000 : 120_000 });
  });
  const call = async (action, input = {}) => {
    try { return await execute({ action, configHome: loc.omniDir, dataDir: loc.omniDataDir,
      stateDir: loc.stateDir, workspace: loc.home, omnigentBin: dependencies.omnigent?.path,
      engineInventory: Object.fromEntries(ENGINES.map(name => [name, {
        installed: dependencies[name]?.available === true, version: dependencies[name]?.version || null,
      }])), ...input }); }
    catch (error) { return { ok: false, error: { code: /^[A-Z_0-9]+$/.test(error?.code || '') ? error.code : 'ADAPTER_FAILED',
      message: 'Omnigent 程序未完成；請查看狀態並重試修復。' } }; }
  };
  return { loc, env, dependencies, call, runPiModelRefresh: options.runPiModelRefresh };
}
function successfulReceipt(receipt, state, host, dependency) {
  return receipt?.ok === true && receipt.cleanup === 'stopped' && receipt.server === state.server && receipt.hostId === host?.id
    && (!receipt.cliVersion || receipt.cliVersion === dependency?.version);
}
async function operation(ctx, callback) {
  const result = await locked(path.join(ctx.loc.stateDir, 'initialize.lock'), callback);
  return result?.busy ? { ok: false, busy: true, phase: 'busy', error: { code: 'OPERATION_BUSY', message: '另一個 Omnigent 操作正在執行，請稍後重試。' } } : result;
}
export async function status(options = {}) {
  const ctx = await context(options); const { loc, call, dependencies } = ctx;
  const state = stateOf(loc);
  // A signed-in Settings page asks for the catalog right after this; start it
  // now so the two server round trips overlap instead of adding up.
  if (options.prefetchCatalog !== false && state.enabled !== false && state.loginConfirmed === true) startCatalog(ctx, state, options);
  const response = await call('status', { ...(state.server ? { server: state.server } : {}) });
  const data = response.ok ? response.data : {};
  const server = state.server || data.server;
  const host = data.host || { connected: false, managed: false };
  const verification = readJSON(path.join(loc.stateDir, 'verification.json'), {});
  const effective = { ...state, server };
  const installed = ENGINES.filter(engine => dependencies[engine]?.available === true);
  const verified = installed.length > 0 && installed.every(engine => successfulReceipt(verification[engine], effective, host, dependencies[engine]));
  const ready = state.loginConfirmed === true && verified && host.connected === true && response.ok === true
    && installed.every(engine => data.engines?.[engine]?.ready === true
      && (!verification[engine].cliVersion || verification[engine].cliVersion === dependencies[engine]?.version));
  const phase = state.enabled === false ? 'disabled' : ['installing', 'connecting', 'verifying', 'disconnecting', 'error', 'needs-login'].includes(state.phase)
    ? state.phase : ready ? 'ready' : state.phase === 'ready' ? 'needs-verification' : state.phase;
  // A managed Omnigent that is not the pinned version, or damaged, or being replaced. Only a notice: the old
  // one keeps serving, and `pi-omnigent repair --update` replaces it (see upgrade.mjs). The notice says why
  // it is pending and what finishes it; with no other issue it is also the `issue` the Settings page shows.
  const pending = upgradeView(ctx);
  const previous = previousView(loc);
  const issue = state.issue ? describeIssue(state.issue) : null;
  if (issue?.code === 'OMNIGENT_UPGRADE_PENDING' && pending) issue.hints = pending.upgrade.hints;
  return { phase,
    enabled: state.enabled !== false, loginConfirmed: state.loginConfirmed === true, server, host,
    ...(dependencies.omnigent?.version ? { omnigentVersion: String(dependencies.omnigent.version) } : {}),
    ...(pending ? { upgrade: pending.upgrade } : {}),
    ...(previous ? { previousOmnigent: previous } : {}),
    installedEngines: installed,
    engines: Object.fromEntries(ENGINES.map(engine => [engine, { ...dependencies[engine], ...(data.engines?.[engine] || {}) }])),
    verification, ...(response.ok ? {} : { error: describeIssue(response.error) ?? response.error }),
    ...(issue ? { issue } : pending ? { issue: pending.issue } : {}) };
}

const ROLLBACK_COMMAND = 'pi-omnigent repair --rollback';
/**
 * The Omnigent copy that the last replacement kept as the way back, or null: its version, the one that replaced
 * it, since when, until when at the latest, and the command that goes back. It is deleted when a host has
 * connected from the new copy, so while it is shown the new copy has not yet been seen to work.
 */
function previousView(loc) {
  const kept = keptReplacement(loc.stateDir);
  if (!kept) return null;
  const since = Number.isFinite(kept.keptAt) && kept.keptAt > 0 ? kept.keptAt : null;
  return { version: kept.from || null, replacedBy: kept.to || null, ...(since ? { since: new Date(since).toISOString(), until: new Date(since + KEPT_MAX_AGE_MS).toISOString() } : {}),
    command: ROLLBACK_COMMAND };
}
// What a failed start of the new copy's host adds to its error while the old copy is still kept.
function withRollbackHint(loc, error) {
  const kept = keptReplacement(loc.stateDir);
  if (!kept || !error || typeof error !== 'object') return error;
  const hint = `Omnigent ${kept.to || 'was replaced'} replaced ${kept.from || 'the earlier copy'}, and that copy is kept. If the new one is the cause, ${ROLLBACK_COMMAND} puts it back.`;
  return { ...error, details: [...(Array.isArray(error.details) ? error.details : []), hint] };
}
// A host of the plugin connected: when it runs from a copy that replaced another, that one is no longer needed.
// Only the plugin's own host counts (a host a supervisor of the kit runs is not started from this copy).
const releaseAfter = async (loc, host) => {
  if (host?.connected === true && host.manager === 'plugin') await releasePrevious(loc.stateDir);
};

// The fields of a recorded attempt that the notice may use.
const NOTICE_FIELDS = ['reason', 'detail', 'blockers', 'blockerCount', 'known', 'free', 'needed'];
/**
 * What status says about the Omnigent upgrade: { upgrade, issue } or null. Due when the managed copy is not the
 * wanted version or is damaged (pendingUpgrade), or while a replacement is running or was interrupted. The
 * reason comes from the installer's record of its last attempt, if that was about this very upgrade.
 */
function upgradeView(ctx) {
  const { loc, dependencies } = ctx;
  const due = pendingUpgrade(dependencies, loc.stateDir, wantedOmnigentVersion(ctx.env));
  const replacing = replacementInProgress(loc.stateDir);
  if (!due && !replacing) return null;
  const recorded = readAttempt(loc.stateDir);
  // A swap that waits says which way it was going: a replacement from the old release to the pin, or the way back from the pin to the kept release.
  const waiting = replacing ? replacementJournal(loc.stateDir) : null;
  const from = due?.from ?? String(waiting?.from ?? recorded?.from ?? '');
  const to = String(waiting?.to || '') || (due?.to ?? wantedOmnigentVersion(ctx.env));
  const known = !replacing && recorded && recorded.from === from && recorded.to === to ? Object.fromEntries(NOTICE_FIELDS.filter(key => recorded[key] !== undefined).map(key => [key, recorded[key]])) : {};
  const input = { from, to, ...known, ...(due?.damage ? { damage: due.damage } : {}), ...(replacing ? { reason: 'replacing' } : {}) };
  const notice = upgradeNotice(input);
  const base = { ...describeIssue({ code: 'OMNIGENT_UPGRADE_PENDING', message: notice.hints['zh-TW'] }), hints: notice.hints };
  return {
    upgrade: { ...base, from, to, ...(notice.reason ? { reason: notice.reason } : {}), ...(due?.damage ? { damage: due.damage } : {}),
      command: notice.command, ...(known.detail ? { detail: known.detail } : {}), ...(known.blockers ? { blockers: known.blockers } : {}),
      ...(Number.isFinite(known.free) ? { free: known.free, needed: known.needed } : {}) },
    issue: { ...base, derived: true },
  };
}
function nativePiLoginFingerprint(loc) {
  try {
    const file = path.join(loc.agentDir, 'auth.json');
    const metadata = fs.lstatSync(file);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.size > 1024 * 1024) return null;
    const credentials = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)
      || !Object.keys(credentials).length) return null;
    return `${metadata.mtimeMs}:${metadata.size}`;
  } catch { return null; }
}

async function queryCatalog(ctx, state, options = {}) {
  const input = { ...(state.server ? { server: state.server } : {}) };
  const response = await ctx.call('catalog', input);
  const pi = response.data?.engines?.pi;
  if (!response.ok || !response.data?.host?.connected || pi?.installed !== true || pi.configured !== true
    || !Array.isArray(pi.models) || pi.models.length || pi.modelError || !ctx.dependencies.pi?.path
    || ctx.env.PI_OFFLINE) return response;
  const login = nativePiLoginFingerprint(ctx.loc);
  if (!login) return response;
  const marker = path.join(ctx.loc.stateDir, 'pi-model-refresh.json');
  const recent = () => {
    const last = readJSON(marker, {});
    return last.login === login && Number.isFinite(last.at) && Date.now() - last.at < 15 * 60_000;
  };
  const dir = ctx.loc.stateDir;
  let refresh = piRefreshes.get(dir);
  if (!refresh) {
    if (recent()) return response;
    const running = locked(path.join(dir, 'pi-model-refresh.lock'), async () => {
      if (recent()) return null;
      saveJSON(marker, { login, at: Date.now() });
      const env = { ...ctx.env, HOME: ctx.loc.home, PI_CODING_AGENT_DIR: ctx.loc.agentDir };
      const result = ctx.runPiModelRefresh
        ? await ctx.runPiModelRefresh(ctx.dependencies.pi.path, env)
        : await runCommand(ctx.dependencies.pi.path, ['update', '--models'], { env, timeoutMs: 30_000 });
      return result?.code === 0 ? await ctx.call('catalog', input) : null;
    }).catch(() => null);
    refresh = running.finally(() => { if (piRefreshes.get(dir) === refresh) piRefreshes.delete(dir); });
    piRefreshes.set(dir, refresh);
  }
  // `pi update --models` can take up to 30 s. The Settings page waits a few
  // seconds, then shows the current catalog and the next read has the models.
  // verify, acceptance and the CLI wait for the whole refresh, and a read that
  // finds a refresh already running waits for that one instead of returning.
  let timer;
  const waited = new Promise(resolve => { timer = setTimeout(resolve, options.piRefreshWaitMs ?? PI_REFRESH_WAIT_MS, null); timer.unref?.(); });
  const refreshed = await Promise.race([refresh, waited]);
  clearTimeout(timer);
  return refreshed?.ok === true ? refreshed : response;
}

// Settings → Omnigent calls status() and then catalog(). status() starts the
// catalog read early (startCatalog), and catalog() takes over a read that is
// still running or finished within CATALOG_REUSE_MS; anything older is read again.
const CATALOG_REUSE_MS = 10_000;
const catalogReads = new Map();
const catalogKey = state => JSON.stringify([state.server || null, state.loginConfirmed === true]);
async function readCatalog(ctx, state, options) {
  const response = await queryCatalog(ctx, state, options);
  // A disconnect or another login while this read ran must not get the old catalog written back.
  if (response.ok && catalogKey(stateOf(ctx.loc)) === catalogKey(state)) saveJSON(path.join(ctx.loc.stateDir, 'catalog.json'), response.data);
  return response;
}
function startCatalog(ctx, state, options) {
  const key = catalogKey(state), at = (options.now || Date.now)();
  const running = catalogReads.get(ctx.loc.stateDir);
  if (running && running.key === key && at - running.at < CATALOG_REUSE_MS) return running.promise;
  const promise = readCatalog(ctx, state, options).catch(() => ({ ok: false,
    error: { code: 'ADAPTER_FAILED', message: 'Omnigent 程序未完成；請查看狀態並重試修復。' } }));
  catalogReads.set(ctx.loc.stateDir, { key, at, promise });
  return promise;
}

export async function catalog(options = {}) {
  const ctx = await context(options); const { loc } = ctx; const state = stateOf(loc);
  const started = catalogReads.get(loc.stateDir);
  catalogReads.delete(loc.stateDir);
  if (started && started.key === catalogKey(state) && (options.now || Date.now)() - started.at < CATALOG_REUSE_MS) return started.promise;
  return readCatalog(ctx, state, options);
}
// The installation is named by a random id kept in state.json and the package
// name, so moving the plugin (git pin <-> image bundle) or its paths changes
// nothing. The path fields are what 0.3.16–0.3.29 compare; they stay in each
// receipt only so a rollback can still resume, and are never compared here.
const INSTALLATION_ID = /^[0-9a-f]{32}$/;
const PACKAGE = ownPackageName();
function installationId(state) {
  return INSTALLATION_ID.test(state?.installationId || '') ? state.installationId : randomBytes(16).toString('hex');
}
function installation(loc, id) {
  return { schema: 2, id, package: PACKAGE,
    home: path.resolve(loc.home), configHome: path.resolve(loc.omniDir), dataDir: path.resolve(loc.omniDataDir) };
}
function sameInstallation(recorded, state) {
  // Receipts from 0.3.16–0.3.29 (paths) and earlier (none) were written only by
  // this package. They migrate when server, workspace and host match; the
  // adapter still proves the token and that /v1/me is the host owner.
  const legacy = PACKAGE === DEFAULT_PACKAGE_NAME;
  if (recorded === undefined) return legacy;
  if (!recorded || typeof recorded !== 'object' || Array.isArray(recorded)) return false;
  if (recorded.schema === undefined) return legacy;
  return recorded.schema === 2 && recorded.package === PACKAGE
    && INSTALLATION_ID.test(recorded.id || '') && recorded.id === state.installationId;
}
function privateReceipt(file) {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o777) !== 0o600
      || (process.getuid && stat.uid !== process.getuid())) return null;
    return readJSON(file);
  } catch { return null; }
}
/** Resume this installation's recorded consent; SDK credentials alone are never consent. */
export async function resumeAuthorizedHost(options = {}) {
  const ctx = await context(options);
  const { loc } = ctx;
  return operation(ctx, async () => {
    const lifecycle = typeof options.lifecycle === 'function' ? await options.lifecycle()
      : options.lifecycle || await (await import('./web.mjs')).packageLifecycle({ ...options, loc });
    const skip = reason => ({ ok: true, resumed: false, reason });
    // The copy Pi loads resumes the host; a superseded copy stays out of it.
    if (lifecycle.superseded === true) return skip('superseded');
    if (!lifecycle.active || lifecycle.registered !== true) return skip('inactive');
    return resumeFromReceipts(ctx);
  });
}
/**
 * Start the host this installation was connected with, from its receipts (state and connection record) and
 * without credentials. The caller holds the operation lock and has decided that the host may run.
 */
async function resumeFromReceipts(ctx) {
  const { loc, call } = ctx;
  const skip = reason => ({ ok: true, resumed: false, reason });
  const state = privateReceipt(statePath(loc));
  if (state?.enabled !== true || state.nativeActive === false || state.loginConfirmed !== true) return skip('fresh-login-required');
  const proof = privateReceipt(path.join(loc.stateDir, 'connection.json'));
  const mismatch = () => {
    const error = { code: 'CONNECTION_IDENTITY_MISMATCH' };
    writeState(loc, { phase: 'error', issue: error });
    return { ok: false, resumed: false, error };
  };
  // Server, workspace, host and installation must all match the receipt.
  // Never manufacture consent from SDK config or a token.
  if (!proof?.host?.id || !state.server || proof.server !== state.server || proof.workspace !== loc.home
    || !sameInstallation(proof.installation, state)) {
    return mismatch();
  }
  let server;
  try { server = normalizeServer(state.server); }
  catch { return mismatch(); }
  if (server !== state.server) return mismatch();
  const result = await call('resume', { server, resumeHostId: proof.host.id, allowManagedHost: true });
  if (!result.ok) {
    const loginRequired = ['NEEDS_LOGIN', 'UNAUTHORIZED', 'HTTP_401'].includes(result.error?.code);
    const error = loginRequired ? result.error : withRollbackHint(loc, result.error);
    writeState(loc, { phase: loginRequired ? 'needs-login' : 'error', issue: error,
      ...(loginRequired ? { loginConfirmed: false } : {}) });
    return { ok: false, resumed: false, error };
  }
  if (result.data?.host?.id !== proof.host.id || result.data?.server !== server || result.data?.host?.connected !== true) {
    return mismatch();
  }
  // A host that is started again after a refused rollback does not use up the way back that was asked for.
  if (!ctx.keepPrevious) await releaseAfter(loc, result.data.host);
  const id = installationId(state);
  writeState(loc, { phase: 'needs-verification', issue: null, installationId: id });
  saveJSON(path.join(loc.stateDir, 'connection.json'), { ...proof, installation: installation(loc, id) });
  return { ok: true, resumed: true, server, host: { id: proof.host.id, connected: true } };
}
function terminalDiagnostic(proof, engine) {
  const value = proof.terminalDiagnostic;
  if (proof.ok === true || !['pi', 'claude'].includes(engine) || !value
    || value.resourceId !== `terminal_${engine}_main` || value.event !== 'session.resource.deleted'
    || value.phase !== 'before_cleanup') return {};
  return { terminalDiagnostic: { resourceId: value.resourceId, event: value.event, phase: value.phase,
    exitCode: Number.isInteger(value.exitCode) && value.exitCode >= -(2 ** 31) && value.exitCode < 2 ** 31 ? value.exitCode : null } };
}
async function verifyInternal(ctx, { engine, model } = {}) {
  const { loc, call } = ctx; const state = stateOf(loc);
  if (state.enabled === false) return { ok: false, phase: 'disabled' };
  if (state.loginConfirmed !== true) return { ok: false, phase: 'needs-login', error: { code: 'FRESH_LOGIN_REQUIRED', message: '請在 Settings → Omnigent 重新輸入網址、帳號與密碼。' } };
  if (!state.server) return { ok: false, phase: 'needs-setup', error: { code: 'SERVER_REQUIRED', message: '請先設定 Omnigent Server。' } };
  if (engine && !ENGINES.includes(engine)) throw new Error('Unknown engine.');
  const installed = ENGINES.filter(name => ctx.dependencies[name]?.available === true);
  if (!installed.length || (engine && !installed.includes(engine))) {
    writeState(loc, { phase: 'needs-engine', issue: { code: 'NO_AVAILABLE_ENGINE', message: '此環境沒有可連結的指定引擎。插件只連結當下已有的引擎。' } });
    return { ok: false, phase: 'needs-engine', error: stateOf(loc).issue };
  }
  writeState(loc, { phase: 'verifying', issue: null });
  const summary = await queryCatalog(ctx, state, { piRefreshWaitMs: FULL_CATALOG_WAIT_MS });
  if (!summary.ok) {
    writeState(loc, { phase: summary.error?.code === 'NEEDS_LOGIN' ? 'needs-login' : 'error', issue: summary.error });
    return { ok: false, phase: stateOf(loc).phase, error: summary.error };
  }
  const hostId = summary.data.host?.id || summary.data.host?.host_id || summary.data.hostId;
  const receiptPath = path.join(loc.stateDir, 'verification.json');
  const receipts = readJSON(receiptPath, {});
  for (const name of engine ? [engine] : installed) {
    const result = await call('verify', { server: state.server, engine: name, ...(model ? { model } : {}), timeoutSeconds: 120 });
    const proof = result.ok ? result.data : { ok: false, reason: result.error?.code || 'VERIFY_FAILED' };
    receipts[name] = { engine: name, ok: proof.ok === true && proof.reply === 'OMNIGENT_CONNECTION_OK',
      server: state.server, hostId, checkedAt: new Date().toISOString(),
      ...(ctx.dependencies[name]?.version ? { cliVersion: ctx.dependencies[name].version } : {}),
      ...(proof.sessionId ? { sessionId: proof.sessionId, url: proof.url } : {}),
      ...(proof.model ? { model: proof.model } : {}),
      ...(typeof proof.resolvedModel === 'string' && /^[A-Za-z0-9][A-Za-z0-9_./:+-]{0,255}$/.test(proof.resolvedModel)
        ? { resolvedModel: proof.resolvedModel } : {}),
      ...terminalDiagnostic(proof, name),
      ...(proof.cleanup ? { cleanup: proof.cleanup } : {}),
      ...(proof.nativeSubmitRecovered === true ? { nativeSubmitRecovered: true } : {}),
      ...(proof.reply === 'OMNIGENT_CONNECTION_OK' ? { reply: proof.reply } : {}),
      ...(proof.ok !== true || proof.cleanup !== 'stopped' ? { reason: proof.sessionId && proof.cleanup !== 'stopped' ? 'SESSION_STOP_FAILED' : proof.reason || result.error?.code || 'NO_REPLY' } : {}) };
    saveJSON(receiptPath, receipts);
  }
  const ok = !!hostId && installed.every(name => successfulReceipt(receipts[name], state, { id: hostId }, ctx.dependencies[name]));
  writeState(loc, { phase: ok ? 'ready' : 'needs-verification', issue: ok ? null : { code: 'INCOMPLETE_CHAT_VERIFICATION', message: '目前已安裝的引擎必須都收到實際回覆，才能完成設定。' } });
  return { ok, phase: stateOf(loc).phase, server: state.server, installedEngines: installed, verification: receipts };
}
export async function verify(options = {}) {
  // A receipt records the CLI version that answered, so read it now, not from the cache.
  const ctx = await context({ ...options, freshDependencies: true });
  return operation(ctx, () => verifyInternal(ctx, options));
}
// The pid the plugin's receipt names as its own host (the adapter proves it before it signals anything).
function ownHostPids(loc) {
  const pid = readJSON(path.join(loc.stateDir, 'host-process.json'), {})?.pid;
  return Number.isSafeInteger(pid) && pid > 1 ? [pid] : [];
}
/**
 * Stop the host the plugin started, for a command that replaces the tool directory (`repair --update`, `repair
 * --rollback`), unless something would stop it from working. Looked at first, before anything is stopped:
 *  - what stopping the host does not end (a person's own omnigent command, the MCP bridge of a native terminal,
 *    which lives in a tmux scope of its own): the copy would stay in use, the host would be stopped for nothing;
 *  - a command that runs inside a conversation of that host (the adapter says so, HOST_RUNS_THIS_COMMAND): stopping
 *    the host ends the command half way.
 *  - on a Mac, a host that an earlier version of the plugin started: its receipt has no process start time, so the adapter
 *    cannot prove the process is the plugin's own and refuses to signal it (HOST_PROCESS_MISMATCH). The generic text of that
 *    code speaks of a container; here the person is told to quit the host by hand once.
 * `refuse(error, hints)` turns a refusal into what the caller gives back. Returns { refusal } or { stopped }.
 */
async function stopHostFor(ctx, loc, { from, to, back = false, survivors = survivesHostStop, platform = process.platform, refuse }) {
  const refusal = upgrade => {
    const notice = upgradeNotice({ from, to, ...(back ? { back: true } : {}), ...upgrade });
    return refuse({ code: 'OMNIGENT_UPGRADE_PENDING', message: notice.hints['zh-TW'], details: [notice.hints.en] }, notice.hints);
  };
  let left;
  try { left = await survivors(managedToolDir(loc.stateDir), { run: runCommand, hostPids: ownHostPids(loc) }); }
  catch { left = { inUse: true, known: false }; }
  if (left?.inUse) {
    return refusal({ reason: 'in-use', ...(left.blockers ? { blockers: left.blockers } : {}), ...(left.blockerCount ? { blockerCount: left.blockerCount } : {}), ...(left.known === false ? { known: false } : {}) });
  }
  const stopped = await ctx.call('stop_host', {});
  if (!stopped.ok) {
    if (stopped.error?.code === 'HOST_RUNS_THIS_COMMAND') return refusal({ reason: 'own-conversation' });
    if (stopped.error?.code === 'HOST_PROCESS_MISMATCH' && platform === 'darwin') return refusal({ reason: 'quit-by-hand' });
    // A host that was asked to exit and has not left yet may still go; nothing is replaced, and what starts it again is said.
    return refuse(stopped.error?.code === 'HOST_STOP_TIMEOUT'
      ? { ...stopped.error, details: [...(Array.isArray(stopped.error.details) ? stopped.error.details : []), 'The host was asked to exit and may still stop by itself. If it does, start it again with: pi-omnigent repair'] }
      : stopped.error);
  }
  // A host that was not there, or that someone else manages, was not stopped by this plugin: nothing to start again.
  return { stopped: stopped.data?.stopped === true };
}

// What `repair --update` does before it replaces the plugin's Omnigent: refuse when the disk could not take the
// replacement or something would keep the old copy in use or the command is run from the host's own conversation
// (nothing is stopped then), otherwise stop the host the plugin started. Returns { refusal } with a failed result
// to give back, or { stopped } (true when a host of this plugin was stopped and has to be started again).
async function prepareReplacement(ctx, loc, { diskLow = replacementShortage, survivors, platform } = {}) {
  const entry = ctx.dependencies.omnigent;
  if (!entry?.available || !isManaged(entry, loc.stateDir)) return { stopped: false };
  const from = String(entry.version ?? ''), to = wantedOmnigentVersion(ctx.env);
  const fail = error => {
    writeState(loc, { phase: 'error', issue: error });
    return { refusal: { ok: false, ...stateOf(loc) }, stopped: false };
  };
  const shortage = await diskLow(loc.stateDir, { run: runCommand });
  if (shortage) {
    const notice = upgradeNotice({ from, to, reason: 'low-disk', ...(typeof shortage === 'object' ? { free: shortage.free, needed: shortage.needed } : {}) });
    return fail({ code: 'OMNIGENT_UPGRADE_PENDING', message: notice.hints['zh-TW'], details: [notice.hints.en] });
  }
  return stopHostFor(ctx, loc, { from, to, survivors, ...(platform ? { platform } : {}), refuse: error => fail(error) });
}

// `repair --update` (or `--rollback`) stopped the plugin's host and then did not replace Omnigent (it was refused, or
// failed and the old copy is back): start the old host again from the receipts, or say plainly that it is stopped
// and what starts it. `keepPrevious`: that host connecting is no reason to give up the copy kept as the way back.
async function restartStoppedHost(options, dependencies, loc, { keepPrevious = false } = {}) {
  const stoppedMessage = 'The plugin\'s Omnigent host was stopped for the update and is not running. Start it again with: pi-omnigent repair';
  if (!dependencies?.omnigent?.available) return { restarted: false, detail: stoppedMessage };
  try {
    const ctx = await context({ ...options, dependencies });
    const resumed = await resumeFromReceipts({ ...ctx, keepPrevious });
    if (resumed.ok === true && resumed.resumed === true) return { restarted: true };
    return { restarted: false, detail: stoppedMessage };
  } catch { return { restarted: false, detail: stoppedMessage }; }
}
export async function initialize(options = {}) {
  const initial = await context(options); const { loc, env } = initial;
  return operation(initial, async () => {
    const previous = stateOf(loc);
    if (previous.enabled === false && !options.enable) return { ok: false, phase: 'disabled' };
    // Never persist login inputs: only the normalized non-secret server is state.
    const serverInput = options.server || previous.server;
    const server = serverInput ? normalizeServer(serverInput) : undefined;
    const submittedLogin = options.username !== undefined || options.password !== undefined;
    const requireFresh = submittedLogin || (server && server !== previous.server);
    writeState(loc, { phase: 'installing', ...(server ? { server } : {}), issue: null, enabled: true,
      ...(requireFresh ? { loginConfirmed: false } : {}) });
    if (requireFresh) saveJSON(path.join(loc.stateDir, 'verification.json'), {});
    const install = options.install || installDependencies;
    // `repair --update` is the consent to replace the Omnigent a host may be running from, so the
    // plugin's own host is stopped first (login and registration stay) and started again below.
    let stopped = false;
    if (options.update === true && !options.dependencies) {
      const prepared = await prepareReplacement(initial, loc, { diskLow: options.diskLow, survivors: options.survivors, platform: options.platform });
      if (prepared.refusal) return prepared.refusal;
      stopped = prepared.stopped;
    }
    let dependencies;
    try {
      dependencies = options.dependencies || await install({ env, home: loc.home, stateDir: loc.stateDir, update: options.update === true, fresh: true, hostStopped: stopped });
    } catch (error) {
      // The host this command stopped is not left stopped by a failure nobody expected.
      if (stopped) await restartStoppedHost(options, initial.dependencies, loc);
      throw error;
    }
    if (dependencies.ok === false || !dependencies.omnigent?.available) {
      const pending = dependencies.upgrade?.state === 'pending';
      const notice = pending ? upgradeNotice(dependencies.upgrade) : null;
      const details = [...(dependencies.issues || [])];
      // The host this command stopped is started again whatever went wrong: the old Omnigent is still (or again) there.
      const back = stopped ? await restartStoppedHost(options, dependencies, loc) : null;
      if (back && !back.restarted) details.push(back.detail);
      const issue = pending
        ? { code: 'OMNIGENT_UPGRADE_PENDING', message: notice.hints['zh-TW'], details }
        : { code: 'DEPENDENCIES_MISSING', message: '依賴安裝未完成。', details };
      // A host that is running again leaves the phase `resumeFromReceipts` set; otherwise this is an error state.
      if (!back?.restarted) writeState(loc, { phase: 'error', issue });
      return { ok: false, ...stateOf(loc), issue, dependencies, ...(back ? { hostRestarted: back.restarted === true } : {}) };
    }
    const ctx = await context({ ...options, dependencies });
    const local = await ctx.call('status', { ...(server ? { server } : {}) });
    const target = server || local.data?.server;
    if (!target) {
      writeState(loc, { phase: 'needs-setup' });
      return { ok: false, phase: 'needs-setup', message: '請在 Settings → Omnigent 輸入 Omnigent Server。' };
    }
    const normalized = normalizeServer(target);
    const freshLogin = typeof options.username === 'string' && options.username.trim()
      && typeof options.password === 'string' && options.password;
    if (!freshLogin && (requireFresh || previous.loginConfirmed !== true)) {
      writeState(loc, { phase: 'needs-login', server: normalized, loginConfirmed: false });
      return { ok: false, phase: 'needs-login', server: normalized, error: { code: 'FRESH_LOGIN_REQUIRED', message: '請在 Settings → Omnigent 重新輸入網址、帳號與密碼。' } };
    }
    writeState(loc, { phase: 'connecting', server: normalized });
    const connected = await ctx.call('connect', { server: normalized,
      ...(options.username ? { username: options.username } : {}),
      ...(options.password ? { password: options.password } : {}), allowManagedHost: true });
    if (!connected.ok) {
      const phase = ['NEEDS_LOGIN', 'NEEDS_BROWSER_AUTH', 'needs_login', 'needs_browser_auth'].includes(connected.error?.code) ? 'needs-login' : 'error';
      // While the copy that was replaced is still kept, a host that does not come up says how to go back to it.
      const error = phase === 'error' ? withRollbackHint(loc, connected.error) : connected.error;
      writeState(loc, { phase, issue: error, ...(phase === 'needs-login' ? { loginConfirmed: false } : {}) });
      return { ok: false, phase, server: normalized, error };
    }
    await releaseAfter(loc, connected.data?.host);
    const id = installationId(stateOf(loc));
    writeState(loc, { phase: 'needs-verification', loginConfirmed: true, issue: null, installationId: id });
    if (freshLogin) saveJSON(path.join(loc.stateDir, 'verification.json'), {});
    saveJSON(path.join(loc.stateDir, 'connection.json'), { ...connected.data, installation: installation(loc, id) });
    if (options.verify !== true) return { ok: true, phase: 'needs-verification', server: normalized, connection: connected.data };
    return verifyInternal(ctx);
  });
}
export async function repair(options = {}) { return initialize({ ...options, enable: true }); }

/**
 * `pi-omnigent repair --rollback`: put back the Omnigent that the last replacement set aside. replace.mjs keeps that
 * copy until a host has connected from the new one (and 7 days at most), so there is one only for that time; without
 * it nothing is changed and the answer says so. The plugin's own host is stopped first, with the refusals of
 * `repair --update` (nothing is stopped when something would keep the copy in use, or when this command runs inside a
 * conversation of the host), the copies are swapped by replace.mjs (an interruption is finished by the next start),
 * the copy put back is checked, and the host is started again. The newer copy is then on hold: nothing installs it
 * again by itself, `repair --update` does. A refusal changes no state of the installation: the answer carries it.
 * The hold is written BEFORE the copies move (holdForRollback) and taken back by every refusal and failure that
 * changed nothing: a process that dies in between leaves either the copy that was live (the next start finds nothing to
 * hold against and goes on as before) or the older release with the hold (the next start leaves it alone), never an
 * older release that the next start replaces again as if nobody had asked.
 */
export async function rollback(options = {}) {
  const ctx = await context({ ...options, freshDependencies: true });
  const { loc, env } = ctx;
  return operation(ctx, async () => {
    const kept = keptReplacement(loc.stateDir);
    const live = ctx.dependencies.omnigent;
    const wanted = wantedOmnigentVersion(env);
    const from = String(live?.version ?? kept?.to ?? ''), to = kept?.from || '?';
    // What a refusal gives back: the notice in the text of the Settings page, like the update's refusals.
    const refuse = (error, hints) => ({ ok: false, phase: stateOf(loc).phase, issue: { ...describeIssue(error), ...(hints ? { hints } : {}) } });
    const refusePending = (upgrade, extra = []) => {
      const notice = upgradeNotice({ from, to, back: true, ...upgrade });
      return refuse({ code: 'OMNIGENT_UPGRADE_PENDING', message: notice.hints['zh-TW'], details: [notice.hints.en, ...extra] }, notice.hints);
    };
    // A replacement that is running or was interrupted comes first: its old copy waits beside the tool folder and is not (yet)
    // the kept copy, so "there is nothing to go back to" would be the wrong answer while it waits (a copy that could not be kept
    // is finished by the next start). The notice names the swap that waits, the direction it was going.
    if (replacementInProgress(loc.stateDir)) {
      const waiting = replacementJournal(loc.stateDir);
      return refusePending({ reason: 'replacing', ...(waiting?.from ? { from: String(waiting.from) } : {}), ...(waiting?.to ? { to: String(waiting.to) } : {}) });
    }
    if (!kept) return refuse({ code: 'ROLLBACK_UNAVAILABLE' });
    let stopped = false;
    // Without a working copy there is no adapter to ask, and nothing of this plugin can be running from it.
    if (live?.available && isManaged(live, loc.stateDir)) {
      const prepared = await stopHostFor(ctx, loc, { from, to, back: true, survivors: options.survivors, ...(options.platform ? { platform: options.platform } : {}),
        refuse: (error, hints) => ({ refusal: refuse(error, hints) }) });
      if (prepared.refusal) return prepared.refusal;
      stopped = prepared.stopped;
    }
    // The host this command stopped is not left stopped by a refusal: it is started again, from the copy that is live.
    const startAgain = async (dependencies, keepPrevious = false) => stopped ? restartStoppedHost(options, dependencies, loc, { keepPrevious }) : null;
    const refuseAfterStop = async upgrade => {
      const back = await startAgain(ctx.dependencies, true);
      return { ...refusePending(upgrade, back && !back.restarted ? [back.detail] : []), ...(back ? { hostRestarted: back.restarted === true } : {}) };
    };
    const idle = await (options.settle || settleToolIdle)(managedToolDir(loc.stateDir), { run: runCommand, waitForHost: stopped });
    if (idle?.inUse) {
      return refuseAfterStop({ reason: 'in-use', ...(idle.blockers ? { blockers: idle.blockers } : {}),
        ...(idle.blockerCount ? { blockerCount: idle.blockerCount } : {}), ...(idle.known === false ? { known: false } : {}) });
    }
    // The request comes first (see above), under the release the kept copy is (keptReplacement reads it from the record, or from
    // the copy itself when the record is lost). A copy that names no release at all gets its request right after the swap, under the
    // version found there (below); the guard would refuse a copy without metadata anyway.
    const request = kept.from ? holdForRollback(loc.stateDir, { from: kept.from, to: wanted }) : null;
    if (request && !request.ok) {
      request.undo();
      return refuseAfterStop({ reason: 'back-failed', detail: 'the request could not be recorded; nothing was changed' });
    }
    let done;
    try { done = await (options.restore || restorePrevious)(loc.stateDir); }
    catch (error) {
      // Nobody expected this. When no copy was moved it was no request, and the host that was stopped is not left stopped.
      if (!replacementInProgress(loc.stateDir)) { request?.undo(); await startAgain(ctx.dependencies, true); }
      throw error;
    }
    if (!done.ok) {
      // Nothing moved: it was no request after all. When the swap did start (the old copy waits beside the tool folder) the
      // request stays: the next start puts that copy back, or finds the live one good and keeps the old copy again, and a request
      // that finds nothing to hold against is cleared by the start that sees it.
      if (!replacementInProgress(loc.stateDir)) request?.undo();
      return refuseAfterStop({ reason: 'back-failed', detail: done.detail });
    }
    // The copy that is back is what runs now: look at it afresh, and hold the newer one back until it is asked for.
    const found = await (options.discover || discover)(env, { fresh: true });
    const entry = found?.omnigent;
    const version = String(entry?.version ?? to);
    writeAttempt(loc.stateDir, { state: 'pending', from: version, to: wanted, reason: 'rollback-requested' });
    const notice = upgradeNotice({ from: version, to: wanted, reason: 'rollback-requested' });
    let guard = { ok: false, reason: 'not-checked' };
    if (entry?.available) {
      try { guard = await (options.guard || ensureMaintenance)(entry, { stateDir: loc.stateDir, env, run: runCommand }) ?? guard; }
      catch { guard = { ok: false, reason: 'guard-run-failed' }; }
    }
    const rolledBack = { from, to: version };
    if (!entry?.available || guard.ok !== true) {
      // The copy is back but cannot be used as it is (the plugin's guard refuses it, or nothing answers): the host stays
      // stopped, and the way forward is the pinned release.
      const error = describeIssue(!entry?.available ? { code: 'MISSING_OMNIGENT' } : { code: 'MAINTENANCE_PRESERVATION_REQUIRED' });
      const issue = { code: error.code, message: error.message, details: [...(entry?.available ? [maintenanceIssue(guard.reason)] : []),
        `Omnigent ${version} is back, but it cannot be used as it is${stopped ? ' and the host was not started again' : ''}. ${notice.hints.en}`] };
      writeState(loc, { phase: 'error', issue });
      return { ok: false, ...stateOf(loc), rolledBack };
    }
    const back = await startAgain(found);
    return { ok: true, phase: stateOf(loc).phase, rolledBack, version,
      upgrade: { reason: 'rollback-requested', command: notice.command, hints: notice.hints },
      ...(back ? { hostRestarted: back.restarted === true, ...(back.restarted ? {} : { detail: back.detail }) } : {}) };
  });
}
/**
 * `pi-omnigent install-dependencies`: the installation step of repair on its own, under the lock every other
 * operation takes. Two replacements of the same tool directory at once would take it away from each other.
 */
export async function installDependenciesLocked(options = {}) {
  const loc = { ...locations(options.env || process.env), ...(options.loc || {}) };
  return operation({ loc }, () => (options.install || installDependencies)({ home: loc.home, stateDir: loc.stateDir, update: options.update === true }));
}
/** Remove only this server's local login and wait for this host to go offline. */
export async function disconnect(options = {}) {
  const ctx = await context(options); const { loc, call } = ctx;
  return operation(ctx, async () => {
    const previous = stateOf(loc);
    writeState(loc, { phase: 'disconnecting', loginConfirmed: false, issue: null });
    saveJSON(path.join(loc.stateDir, 'verification.json'), {});
    for (const name of ['connection.json', 'catalog.json']) {
      try { fs.unlinkSync(path.join(loc.stateDir, name)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    const result = await call('disconnect', { ...(previous.server ? { server: previous.server } : {}) });
    writeState(loc, { phase: 'needs-login', issue: result.ok ? null : result.error });
    if (!result.ok) return { ok: false, phase: 'needs-login', error: result.error };
    const receipt = { ...result.data, checkedAt: new Date().toISOString() };
    saveJSON(path.join(loc.stateDir, 'disconnection.json'), receipt);
    return { ok: true, phase: 'needs-login', ...receipt };
  });
}
/** Startup installs dependencies only. An existing host login is never consent. */
export async function prepare(options = {}) {
  const ctx = await context(options); const { loc, env } = ctx;
  return operation(ctx, async () => {
    if (stateOf(loc).enabled === false) return { ok: false, phase: 'disabled' };
    const install = options.install || installDependencies;
    const dependencies = options.dependencies || await install({ env, home: loc.home, stateDir: loc.stateDir });
    if (dependencies.ok === false || !dependencies.omnigent?.available) {
      writeState(loc, { phase: 'error', issue: { code: 'DEPENDENCIES_MISSING', message: '依賴安裝未完成。', details: dependencies.issues || [] } });
      return { ok: false, phase: 'error', issues: dependencies.issues || [] };
    }
    const current = stateOf(loc);
    writeState(loc, { phase: current.loginConfirmed === true ? 'needs-verification' : 'needs-login', issue: null });
    return { ok: true, phase: stateOf(loc).phase, dependencies: { changed: dependencies.changed, installed: dependencies.installed || [], warnings: dependencies.warnings || [],
      ...(dependencies.upgrade ? { upgrade: dependencies.upgrade } : {}) } };
  });
}
export async function setEnabled(value, options = {}) {
  const loc = { ...locations(options.env || process.env), ...(options.loc || {}) };
  return operation({ loc }, async () => {
    saveJSON(path.join(loc.stateDir, 'verification.json'), {});
    return writeState(loc, { enabled: value === true, loginConfirmed: false, phase: value === true ? 'needs-login' : 'disabled' });
  });
}
export function enabled(options = {}) { return stateOf(options.loc || locations()).enabled !== false; }
/** Native package visibility is independent of the explicit CLI enabled flag.
 *  A superseded copy (Pi loads another copy of this package) records nothing:
 *  switching the package source is not a disable, so login and receipts stay. */
export async function observeLifecycle(lifecycle, options = {}) {
  const loc = { ...locations(options.env || process.env), ...(options.loc || {}) };
  if (lifecycle.superseded === true || !fs.existsSync(statePath(loc))
    || !['native-plugin-enabled', 'native-plugin-disabled', 'package-removed-or-unregistered'].includes(lifecycle.reason)) return lifecycle;
  return operation({ loc }, async () => {
    const state = stateOf(loc);
    const changed = state.nativeActive !== lifecycle.active;
    const reset = lifecycle.active === false || state.nativeActive === false;
    if (changed) {
      writeState(loc, { nativeActive: lifecycle.active, ...(reset ? { loginConfirmed: false,
        phase: state.enabled === false ? 'disabled' : 'needs-login', issue: null } : {}) });
      if (reset) saveJSON(path.join(loc.stateDir, 'verification.json'), {});
    }
    return { ...lifecycle, changed, reset: changed && reset };
  });
}
