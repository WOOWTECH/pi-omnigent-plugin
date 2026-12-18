import { spawn } from 'node:child_process';
import { access, mkdir, realpath, stat } from 'node:fs/promises';
import { constants } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { DEFAULT_OUTPUT_LIMIT, probeTimeoutMs } from './common.mjs';
import { ensureMaintenance, MAINTENANCE_REASON } from './maintenance.mjs';
import { isManaged, managedDamage, managedToolDir, omnigentDrift, replacementShortage, sameRelease, settleToolIdle } from './upgrade.mjs';
import { clearAttempt, recentFailure, recoverInterrupted, startReplacement, summarizeUvError, writeAttempt } from './replace.mjs';
import { smokeImport } from './smoke.mjs';
import { upgradeSentence } from './upgrade-text.mjs';

// Pinned releases are changed deliberately, never resolved through "latest" at runtime.
export const DEPENDENCY_VERSIONS = Object.freeze({
  omnigent: '0.23.0',
  uv: '0.12.10',
});

const VERSION_ENV = Object.freeze({
  omnigent: 'PI_OMNIGENT_VERSION',
  uv: 'PI_OMNIGENT_UV_VERSION',
});
/** The Omnigent version this plugin installs: the pin, or PI_OMNIGENT_VERSION when it is set. */
export function wantedOmnigentVersion(env = process.env) {
  return env?.[VERSION_ENV.omnigent] || DEPENDENCY_VERSIONS.omnigent;
}
const SIMPLE_SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?$/;
const VERSION = /(?:^|[^0-9])(\d+\.\d+(?:\.\d+)?[a-z]?)(?=$|[^0-9])/i;
const ENGINE_NAMES = ['claude', 'codex', 'pi'];
const DISCOVERY_NAMES = ['omnigent', 'claude', 'codex', 'pi', 'uv', 'python', 'tmux', 'bwrap', 'node', 'npm'];

function environment(env) {
  return Object.fromEntries(Object.entries(env ?? {}).filter(([, value]) => value !== undefined && value !== null).map(([key, value]) => [key, String(value)]));
}

function defaultStateDir(env, home) {
  const agentDir = env.PI_CODING_AGENT_DIR || env.PI_AGENT_DATA_DIR || path.join(home, '.pi', 'agent');
  return path.join(agentDir, 'omnigent-plugin');
}

function managedPaths(stateDir) {
  return [path.join(stateDir, 'bin'), path.join(stateDir, 'bootstrap', 'bin')];
}

async function executable(candidate) {
  try {
    await access(candidate, constants.X_OK);
    return (await stat(candidate)).isFile() ? candidate : null;
  } catch {
    return null;
  }
}

async function locate(name, env, candidates = []) {
  const directories = (env.PATH ?? '').split(path.delimiter).filter(Boolean);
  // Resolve only explicit executable paths, never a command through a shell.
  for (const candidate of [...candidates, ...directories.map(directory => path.resolve(directory, name))]) {
    const found = await executable(candidate);
    if (found) return found;
  }
  return null;
}

/**
 * Executes an argv array. Raw output is never included in installation status. Each stream keeps its first
 * `maxOutputChars` characters (DEFAULT_OUTPUT_LIMIT unless asked for more); a result whose output was cut
 * says `truncated: true`, so a caller that needs all of it (the process list) can refuse a part.
 */
export async function runCommand(command, args, { env = process.env, cwd, timeoutMs = 600_000, maxOutputChars = DEFAULT_OUTPUT_LIMIT } = {}) {
  return new Promise(resolve => {
    let child;
    let settled = false;
    let stdout = '';
    let stderr = '';
    let truncated = false;
    let timer;
    let killTimer;
    const finish = result => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(killTimer);
      resolve({ stdout, stderr, ...result, ...(truncated ? { truncated: true } : {}) });
    };
    const keep = (text, chunk) => {
      const piece = String(chunk);
      if (text.length + piece.length > maxOutputChars) truncated = true;
      return text.length < maxOutputChars ? text + piece.slice(0, maxOutputChars - text.length) : text;
    };
    try {
      child = spawn(command, args, { env: environment(env), cwd, shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      finish({ code: null, error: error.code ?? 'SPAWN_FAILED' });
      return;
    }
    child.stdout.on('data', chunk => { stdout = keep(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = keep(stderr, chunk); });
    child.on('error', error => finish({ code: null, error: error.code ?? 'SPAWN_FAILED' }));
    child.on('close', (code, signal) => finish({ code, signal }));
    timer = setTimeout(() => {
      child.kill('SIGTERM');
      killTimer = setTimeout(() => {
        child.kill('SIGKILL');
        finish({ code: null, error: 'TIMEOUT' });
      }, 2_000);
      killTimer.unref();
    }, timeoutMs);
    timer.unref();
  });
}

const probeCaches = new WeakMap();
async function probe(name, command, env, { run, now, cacheMs, fresh = false }) {
  if (!command) return { available: false, path: null };
  // Re-stat the binary on every lookup. Updating/removing an engine invalidates
  // the version immediately; authentication and host status are never cached.
  let identity;
  try {
    const metadata = await stat(command);
    identity = [metadata.dev, metadata.ino, metadata.size, metadata.mtimeMs, metadata.ctimeMs].join(':');
  } catch { return { available: false, path: null }; }
  let cache = probeCaches.get(run);
  if (!cache) { cache = new Map(); probeCaches.set(run, cache); }
  const key = JSON.stringify([name, command, env.HOME, env.PATH, env.PI_CODING_AGENT_DIR, identity]);
  const previous = cache.get(key);
  if (!fresh && cacheMs > 0 && previous && (previous.pending || now() < previous.expires)) return { ...await previous.promise };
  const args = name === 'tmux' ? ['-V'] : ['--version'];
  const entry = { pending: true, expires: 0 };
  entry.promise = (async () => {
    try {
      const result = await run(command, args, { env, timeoutMs: probeTimeoutMs(env) });
      const version = `${result.stdout} ${result.stderr}`.match(VERSION)?.[1];
      if (result.code !== 0) cache.delete(key);
      return { available: result.code === 0, path: command, ...(version ? { version } : {}) };
    } catch (error) { cache.delete(key); throw error; }
    finally { entry.pending = false; entry.expires = now() + cacheMs; }
  })();
  // Bound a long-running Pi Web process even after repeated engine upgrades.
  if (cache.size >= 128) cache.delete(cache.keys().next().value);
  cache.set(key, entry);
  return { ...await entry.promise };
}

/** Read-only CLI discovery. No login state or account configuration is opened. */
// The cache key carries the identity of the file that is run, so a replaced or
// removed engine binary is noticed at once. A wrapper script (pi, codex) keeps its
// identity when the program behind it is upgraded in place, so reads may show the
// old version for up to cacheMs; `fresh` re-probes (verify and setup use it, so a
// receipt always records the version that actually answered). `pi --version` alone
// costs about 1.3 s, and Settings → Omnigent used to pay it on almost every open.
export async function discover(env = process.env, { run = runCommand, now = Date.now, cacheMs = 600_000, fresh = false } = {}) {
  env = environment(env);
  const home = env.HOME || homedir();
  const stateDir = env.PI_OMNIGENT_STATE_DIR || defaultStateDir(env, home);
  const discoveryEnv = { ...env, PATH: [...managedPaths(stateDir), env.PATH ?? '', path.join(home, '.local', 'bin')].filter(Boolean).join(path.delimiter) };
  const paths = await Promise.all(DISCOVERY_NAMES.map(async name => {
    if (name === 'omnigent') {
      // An explicit override is useful for testing or a custom container image.
      return locate(name, discoveryEnv, env.PI_OMNIGENT_BIN ? [env.PI_OMNIGENT_BIN] : ['/usr/local/bin/omnigent']);
    }
    if (name === 'python') return await locate('python3', discoveryEnv) || await locate('python', discoveryEnv);
    if (name === 'node') return locate(name, discoveryEnv, [process.execPath]);
    return locate(name, discoveryEnv);
  }));
  const entries = await Promise.all(DISCOVERY_NAMES.map((name, index) => probe(name, paths[index], discoveryEnv, { run, now, cacheMs, fresh })));
  const result = Object.fromEntries(DISCOVERY_NAMES.map((name, index) => [name, entries[index]]));
  if (result.omnigent.available) {
    try {
      const resolved = await realpath(result.omnigent.path);
      const python = await executable(path.join(path.dirname(resolved), 'python'));
      if (python) result.omnigent.python = python;
    } catch {
      // CLI availability is separate from optional embedded Python discovery.
    }
  }
  return result;
}

/** Build child-process environment without changing process.env or user settings. */
export function runtimeEnv(discovery, env = process.env) {
  const result = environment(env);
  // Discovery deliberately selects the image Omnigent SDK by absolute path.
  // Prepending its directory also used to replace a user's Claude/Codex/Pi
  // with another image version. The adapter's Python and host binary are
  // already explicit; preserve the engine PATH and append missing tool dirs.
  const directories = (result.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const name of DISCOVERY_NAMES) {
    const entry = discovery?.[name];
    if (entry?.available && entry.path) directories.push(path.dirname(entry.path));
  }
  if (result.PI_OMNIGENT_STATE_DIR) directories.push(...managedPaths(result.PI_OMNIGENT_STATE_DIR));
  result.PATH = [...new Set(directories)].join(path.delimiter);
  if (discovery?.omnigent?.available && discovery.omnigent.python) result.PI_OMNIGENT_PYTHON = discovery.omnigent.python;
  return result;
}

function versionAtLeast(actual, minimum) {
  const left = String(actual ?? '').match(/\d+/g)?.slice(0, 3).map(Number) ?? [];
  const right = minimum.split('.').map(Number);
  for (let index = 0; index < 3; index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return true;
}

function blankDiscovery() {
  return Object.fromEntries(DISCOVERY_NAMES.map(name => [name, { available: false, path: null }]));
}

/**
 * Install missing Omnigent and its uv bootstrap into this plugin's state directory.
 * Agent engines are discovered as installed; they are never installed or updated.
 * update refreshes managed Omnigent and preserves image/global CLIs.
 * Inject run/discover in tests; neither performs shell interpolation.
 */
// The guard's reason token goes into the issue text, so status and logs show
// why the SDK was refused instead of only "dependencies missing".
export function maintenanceIssue(reason) {
  const base = `Omnigent maintenance preservation could not be verified (reason: ${reason}).`;
  if (reason === 'unsafe-source-file') return `${base} A file the guard reads is hard-linked, not a regular file, or too large. The usual cause is a managed Omnigent installed by plugin 0.3.34 or earlier on Linux, which shares its files with the uv cache; reinstall it with pi-omnigent repair --update (or rerun a native installer that repairs hard links), then retry.`;
  return `${base} Use the reviewed SDK source and retry.`;
}

// What is said when the old copy of an accepted replacement could not be settled (kept as the way back, or deleted when it is no
// way back) and so still waits beside the tool folder: the new copy works, the next start (or `pi-omnigent repair`) tries again,
// and `pi-omnigent repair --rollback` is not available meanwhile (it says a replacement is unfinished).
export function keepWarning(from, to, detail) {
  return `Omnigent ${to} is installed and working, but the old copy${from ? ` (${from})` : ''} still waits beside the tool folder: ${detail || 'it could not be moved'}. `
    + 'The next start of Pi Web, or pi-omnigent repair, tries again; pi-omnigent repair --rollback is not available until then.';
}

export async function installDependencies(options = {}) {
  // An exception that nobody expected, between setting the old copy aside and judging the new one, must not
  // leave the host without an Omnigent either: the old copy goes back before the exception goes on.
  const hold = { swap: null };
  try { return await installOnce(options, hold); }
  catch (error) {
    if (hold.swap) { try { await hold.swap.rollback(); } catch { /* the next start's recovery finishes it */ } }
    throw error;
  }
}

async function installOnce({ update = false, env = process.env, home, stateDir, run = runCommand, discover: find = discover, platform = process.platform, arch = process.arch, onProgress, fresh = false, maintenance = ensureMaintenance, inUse = settleToolIdle, diskLow = replacementShortage, hostStopped = false, smoke = smokeImport, recovery: recoveryOptions = {} } = {}, hold) {
  env = environment(env);
  home = path.resolve(home || env.HOME || homedir());
  stateDir = path.resolve(stateDir || env.PI_OMNIGENT_STATE_DIR || defaultStateDir(env, home));
  env = { ...env, HOME: home, PI_OMNIGENT_STATE_DIR: stateDir };
  env.PATH = [...managedPaths(stateDir), env.PATH ?? ''].filter(Boolean).join(path.delimiter);
  const issues = [];
  const installed = [];
  const warnings = [];
  const steps = [];
  let changed = false;
  let discovery = blankDiscovery();
  let maintenancePreservation = { ok: false, state: 'not-checked' };
  // Set when a managed Omnigent of another version than the pin was found: applied, or pending.
  let upgrade = null;
  // Set when the pending state is only the record of an earlier failed attempt, read back: that record keeps its
  // own time. Writing it again at every start would move the end of its back-off window with each start.
  let replayed = false;
  const report = (dependency, action, status) => {
    const step = { dependency, action, status };
    steps.push(step);
    if (onProgress) onProgress(step);
  };
  const result = () => ({ ...discovery, ok: issues.length === 0, changed, issues, warnings, installed, installedEngines: ENGINE_NAMES.filter(name => discovery[name]?.available), steps, maintenancePreservation, ...(upgrade ? { upgrade } : {}) });
  if (!['linux', 'darwin'].includes(platform) || !['x64', 'arm64'].includes(arch)) {
    issues.push(`This plugin requires Linux or macOS on x64 or arm64 (received ${platform}/${arch}).`);
    return result();
  }
  const versions = {};
  for (const [name, key] of Object.entries(VERSION_ENV)) {
    versions[name] = env[key] || DEPENDENCY_VERSIONS[name];
    if (!SIMPLE_SEMVER.test(versions[name])) issues.push(`${key} must be an exact version such as ${DEPENDENCY_VERSIONS[name]}.`);
  }
  if (issues.length) return result();
  // A replacement that was interrupted (the process was killed, the machine restarted) left the old copy
  // beside the tool directory: finish it before anything else looks at the installation.
  const recovery = await recoverInterrupted({ stateDir, run, env, ...recoveryOptions, verifyLive: async () => {
    const found = { ...blankDiscovery(), ...await find(env, { fresh: true }) };
    if (!found.omnigent?.available || !sameRelease(found.omnigent.version, versions.omnigent)) return false;
    if ((await maintenance(found.omnigent, { stateDir, env, run }))?.ok !== true) return false;
    // The process that was killed may not have got as far as importing what a host needs: a copy is accepted here on the same terms.
    return (await smoke(found.omnigent, { stateDir, env, run }))?.ok === true;
  } });
  if (recovery.state === 'busy') {
    issues.push(recovery.unknown
      ? 'Omnigent was being replaced when the last start ended, and it cannot be told whether uv is still working in the plugin\'s tool folder: no flock command was found (util-linux flock on Linux; on a Mac the Pi Agent kit provides one, or run brew install flock). Make flock available, then run pi-omnigent repair, which finishes or undoes the interrupted replacement.'
      : 'Omnigent is being replaced by another process (uv is still working in the plugin\'s tool folder). Try again in a minute; pi-omnigent repair finishes or undoes an interrupted replacement.');
    return result();
  }
  if (recovery.state === 'failed') {
    issues.push(`An interrupted replacement of Omnigent could not be undone (${recovery.detail}). The old copy is kept beside the tool folder; fix the cause, then run pi-omnigent repair.`);
    return result();
  }
  if (recovery.state !== 'none') report('omnigent', 'recovery', recovery.state);
  // The interrupted replacement was finished in favour of the live copy, but its old copy could not be kept: say so.
  if (recovery.state === 'committed' && recovery.kept === false && recovery.detail) {
    warnings.push(keepWarning('', versions.omnigent, recovery.detail));
    report('omnigent', 'keep', 'failed');
  }
  discovery = { ...blankDiscovery(), ...await find(env, { fresh }) };
  const needs = name => !discovery[name]?.available || (update && isManaged(discovery[name], stateDir));
  let needsOmnigent = needs('omnigent');
  // The plugin's own Omnigent that is not the pinned version -- or whose copy is damaged -- is replaced (uv
  // --force, copy mode) so that hosts run the version the server runs and the maintenance guard can read
  // it. It is replaced only when nothing runs from it: a running host keeps serving the old files and the
  // upgrade stays pending (OMNIGENT_UPGRADE_PENDING) until `pi-omnigent repair --update`, which stops the
  // plugin's host first. An explicit update follows the same rule, and a refusal there is an issue,
  // because the person asked for the change. A newer managed Omnigent than the pin is never replaced
  // without that explicit update. The replacement itself cannot leave the host without an Omnigent
  // (replace.mjs): the packages are fetched first, the old copy is set aside and only dropped once the
  // new one passed the guard and reports the wanted version.
  const drift = omnigentDrift(discovery.omnigent, stateDir, versions.omnigent);
  const damage = managedDamage(discovery.omnigent, stateDir);
  const before = String(discovery.omnigent?.version ?? '');
  if (discovery.omnigent?.available && isManaged(discovery.omnigent, stateDir) && (update || drift || damage)) {
    let blocked = null, why = {};
    const failed = !update && recentFailure(stateDir, { from: before, to: versions.omnigent });
    if (drift?.newer && !update) blocked = 'newer-installed';
    else if (failed) { blocked = failed.reason; why = { detail: failed.detail }; replayed = true; }
    else {
      const shortage = await diskLow(stateDir, { run });
      if (shortage) { blocked = 'low-disk'; why = typeof shortage === 'object' ? { free: shortage.free, needed: shortage.needed } : {}; }
      else {
        const busy = await inUse(managedToolDir(stateDir), { run, waitForHost: hostStopped });
        if (busy?.inUse) {
          blocked = 'in-use';
          why = { ...(busy.blockers ? { blockers: busy.blockers } : {}), ...(busy.blockerCount ? { blockerCount: busy.blockerCount } : {}), ...(busy.known === false ? { known: false } : {}) };
        }
      }
    }
    if (blocked) {
      needsOmnigent = false;
      upgrade = { state: 'pending', from: before, to: versions.omnigent, reason: blocked, ...(damage ? { damage } : {}), ...why };
      report('omnigent', 'update', 'blocked');
      if (update) issues.push(upgradeSentence(upgrade));
    } else {
      needsOmnigent = true;
    }
  }
  if (needsOmnigent) {
    try {
      await mkdir(stateDir, { recursive: true, mode: 0o700 });
    } catch {
      issues.push('Cannot create the plugin dependency directory; check its ownership and write permissions.');
      return result();
    }
  }
  if (needsOmnigent && !discovery.uv?.available) {
    if (!discovery.python?.available || !versionAtLeast(discovery.python.version, '3.8.0')) {
      issues.push('Omnigent and uv are missing. Python >=3.8 with pip is required to bootstrap uv; add Python/pip or uv to the container image, then retry.');
      report('uv', 'bootstrap', 'blocked');
    } else {
      const bootstrapEnv = { ...runtimeEnv(discovery, env), PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1' };
      let pip;
      try {
        pip = await run(discovery.python.path, ['-m', 'pip', '--version'], { env: bootstrapEnv, cwd: stateDir, timeoutMs: 10_000 });
      } catch {
        pip = { code: null };
      }
      if (pip?.code !== 0) {
        issues.push('Omnigent and uv are missing, and Python pip is unavailable. Add pip or uv to the container image, then retry.');
        report('uv', 'bootstrap', 'blocked');
      } else {
        report('uv', 'bootstrap', 'started');
        let execution;
        try {
          execution = await run(discovery.python.path, ['-m', 'pip', 'install', '--target', path.join(stateDir, 'bootstrap'), '--no-cache-dir', '--disable-pip-version-check', `uv==${versions.uv}`], { env: bootstrapEnv, cwd: stateDir, timeoutMs: 600_000 });
        } catch {
          execution = { code: null };
        }
        if (execution?.code !== 0) {
          issues.push('The managed uv bootstrap failed. Check container network and PyPI access, then retry.');
          report('uv', 'bootstrap', 'failed');
        } else {
          changed = true;
          discovery = { ...blankDiscovery(), ...await find(env, { fresh }) };
          if (discovery.uv?.available) {
            installed.push('uv');
            report('uv', 'bootstrap', 'completed');
          } else {
            issues.push('pip finished, but the managed uv executable is unavailable. Check the plugin bootstrap directory.');
            report('uv', 'bootstrap', 'failed');
          }
        }
      }
    }
  }
  // The replacement of an existing managed copy (replace.mjs): { swap } while the old copy waits beside the
  // tool directory, { refused } when it was not even started, and what to undo if it has to be undone.
  let replacement = null, replacementIssues = 0, replacementChanged = false, uvFailure = '';
  if (needsOmnigent) {
    if (!discovery.uv?.available) {
      report('omnigent', 'install', 'blocked');
    } else {
      const action = discovery.omnigent?.available ? 'update' : 'install';
      const installEnv = {
        ...runtimeEnv(discovery, env),
        // Strict preservation rejects shared cache inodes; isolate fresh/force installs.
        UV_LINK_MODE: 'copy',
        UV_CACHE_DIR: path.join(stateDir, 'uv-cache'),
        UV_TOOL_DIR: path.join(stateDir, 'uv', 'tools'),
        UV_TOOL_BIN_DIR: path.join(stateDir, 'bin'),
        UV_PYTHON_INSTALL_DIR: path.join(stateDir, 'python'),
      };
      const args = ['tool', 'install', '--python', '3.12'];
      if (action === 'update') args.push('--force');
      args.push(`omnigent==${versions.omnigent}`);
      // An existing managed copy is not replaced in place: its packages are fetched first (a failure there
      // changes nothing) and the old copy is set aside, so that uv installs offline and any failure after
      // that can put the old copy back. A running copy that is not the plugin's own is installed over as before.
      if (action === 'update') {
        const started = await startReplacement({ stateDir, run, uv: discovery.uv.path, env: installEnv, pinned: versions.omnigent, from: before,
          constraints: env.PI_OMNIGENT_UV_CONSTRAINTS, inUse: directory => inUse(directory, { run, timeoutMs: 0 }) });
        replacement = started.ok ? (started.swap ? { swap: started.swap } : null) : { refused: started };
        hold.swap = replacement?.swap ?? null;
      }
      replacementIssues = issues.length;
      replacementChanged = changed;
      if (!replacement?.refused) report('omnigent', action, 'started');
      let execution = { code: null };
      if (!replacement?.refused) {
        try {
          execution = await run(discovery.uv.path, args, { env: replacement ? { ...installEnv, UV_OFFLINE: '1' } : installEnv, cwd: stateDir, timeoutMs: 600_000 });
        } catch {
          execution = { code: null };
        }
      }
      if (execution?.code !== 0) {
        issues.push('Omnigent dependency installation failed. Check container network access, uv, and registry access, then retry.');
        report('omnigent', action, 'failed');
        // The replacement reports its own reason below, and puts the old copy back.
        if (replacement) {
          issues.length = replacementIssues;
          uvFailure = replacement.refused ? '' : execution?.error === 'TIMEOUT' ? 'uv timed out' : summarizeUvError(execution?.stderr) || 'uv did not finish';
        }
      } else {
        changed = true;
        discovery = { ...blankDiscovery(), ...await find(env, { fresh }) };
        if (discovery.omnigent?.available) {
          installed.push('omnigent');
          report('omnigent', action, 'completed');
        } else {
          issues.push('uv finished, but the managed Omnigent executable is unavailable. Check the plugin dependency directory.');
          report('omnigent', action, 'failed');
        }
      }
    }
  }
  // Strict preservation runs after any native convenience install hooks and
  // on existing image/global installs too. Unknown source is never ready.
  const guard = async () => {
    if (!discovery.omnigent?.available) return;
    try { maintenancePreservation = await maintenance(discovery.omnigent, { stateDir, env, run }); }
    catch { maintenancePreservation = { ok: false }; }
    if (maintenancePreservation?.ok !== true) {
      const reason = MAINTENANCE_REASON.test(maintenancePreservation?.reason ?? '') ? maintenancePreservation.reason : 'guard-run-failed';
      maintenancePreservation = { ok: false, code: 'MAINTENANCE_PRESERVATION_REQUIRED', reason };
      issues.push(maintenanceIssue(reason));
      // A copy that is damaged and could not be replaced yet says so next to the guard's refusal.
      if (upgrade?.damage) issues.push(upgradeSentence(upgrade));
      report('omnigent', 'maintenance-preservation', 'blocked');
    }
  };
  await guard();
  if (replacement) {
    // The new copy counts only when the guard accepts it and it reports the wanted version; then the old copy
    // is dropped. Anything else -- uv failed, the copy is not usable, the replacement was refused -- leaves
    // (or puts back) the old copy, which is checked again.
    const refused = replacement.refused;
    let reason = refused?.reason ?? null, detail = refused?.detail ?? '';
    let accepted = !refused && installed.includes('omnigent') && maintenancePreservation?.ok === true && sameRelease(discovery.omnigent?.version, versions.omnigent);
    // The guard reads files and --version reads one line. Whether the host starts is only known when the new
    // interpreter has imported what the host runs (smoke.mjs); a copy that cannot is not worth keeping.
    let smoked = { ok: true };
    if (accepted) {
      try { smoked = await smoke(discovery.omnigent, { stateDir, env, run }); } catch { smoked = { ok: false, detail: 'the import check could not be run' }; }
      accepted = smoked?.ok === true;
    }
    // The old copy is not deleted: it is kept as the way back (pi-omnigent repair --rollback) until a host has connected from the new one,
    // unless it is no way back (the same release, or damaged: replace.mjs says). The new copy is accepted either way; when the old
    // one could not be kept it waits beside the tool folder, and the result says so (the next start tries again).
    if (accepted) {
      const settled = await replacement.swap.keep();
      hold.swap = null;
      if (settled?.ok !== true) {
        warnings.push(keepWarning(before, versions.omnigent, settled?.detail));
        report('omnigent', 'keep', 'failed');
      }
    }
    else {
      if (!refused) {
        reason = uvFailure ? 'rolled-back' : 'verify-failed';
        detail = uvFailure || (!discovery.omnigent?.available ? 'the new Omnigent does not answer --version'
          : maintenancePreservation?.ok !== true ? `the maintenance guard refused it (${maintenancePreservation?.reason ?? 'unknown'})`
          : smoked?.ok === false ? `the new copy does not start: ${smoked.detail ?? 'the import check failed'}`
          : `it reports ${discovery.omnigent.version}`);
        const back = await replacement.swap.rollback();
        hold.swap = null;
        issues.length = replacementIssues;
        installed.splice(0, installed.length, ...installed.filter(name => name !== 'omnigent'));
        changed = replacementChanged;
        if (!back.ok) { reason = 'rollback-failed'; detail = back.detail ?? ''; }
        report('omnigent', 'update', back.ok ? 'rolled-back' : 'rollback-failed');
        discovery = { ...blankDiscovery(), ...await find(env, { fresh: true }) };
        maintenancePreservation = { ok: false, state: 'not-checked' };
      }
      upgrade = { state: 'pending', from: before, to: versions.omnigent, reason, ...(detail ? { detail } : {}), ...(damage ? { damage } : {}),
        ...(refused?.reason === 'in-use' ? { blockers: refused.blockers, blockerCount: refused.blockerCount, known: refused.known } : {}) };
      if (!refused) await guard();
      if (update || reason === 'rollback-failed') issues.push(upgradeSentence(upgrade));
    }
  }
  if (upgrade === null && (drift || damage) && installed.includes('omnigent')) {
    upgrade = { state: 'applied', from: before, to: String(discovery.omnigent?.version ?? versions.omnigent), ...(damage ? { damage } : {}) };
  }
  // What status shows about a pending upgrade (why it is pending), and not trying a failed one again at once.
  if (upgrade?.state === 'pending') { if (!replayed) writeAttempt(stateDir, upgrade); }
  else clearAttempt(stateDir);
  if (ENGINE_NAMES.some(name => discovery[name]?.available)) {
    if (!discovery.tmux?.available) issues.push(platform === 'darwin'
      ? 'tmux >=3.3 is required for the installed native engines. Install it (brew install tmux) and make sure its directory is on PATH, then retry. A non-login shell does not have Homebrew on PATH even when it is installed.'
      : 'tmux >=3.3 is required for the installed native engines. Add it to the container image, then retry.');
    else if (!versionAtLeast(discovery.tmux.version, '3.3.0')) issues.push('tmux >=3.3 is required for the installed native engines. Upgrade tmux in the container image, then retry.');
    // bwrap is a Linux namespace tool: it cannot exist on macOS, so warning about
    // it there -- and advising a container image -- is noise on a laptop.
    if (platform !== 'darwin' && !discovery.bwrap?.available) warnings.push('bubblewrap (bwrap) is unavailable. Sessions configured to use a bubblewrap sandbox need it in the container image with the required namespaces; native sessions can use their existing sandbox configuration.');
  }
  return result();
}
