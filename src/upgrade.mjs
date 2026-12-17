import fs from 'node:fs';
import path from 'node:path';

/**
 * Version drift of the Omnigent this plugin manages (uv tool install under its own state
 * directory), and the conditions under which it may be replaced.
 *
 * Replacing the files of an Omnigent that a host runs from makes that host refuse new
 * conversations (its zygote notices the changed files) and can break imports of a running
 * process. So an install is replaced on its own only when nothing runs from it; otherwise the
 * old one keeps serving and the upgrade stays pending until `pi-omnigent repair --update`, which
 * stops the plugin's host first.
 */

// A fresh copy-mode environment of Omnigent is about 565 MB; leave room for the old one that
// exists until uv has replaced it, the wheel cache, and a margin.
export const UPGRADE_MIN_FREE_BYTES = 1024 ** 3;

/** The plugin's own uv tool directory: the only Omnigent it ever replaces. */
export function managedToolDir(stateDir) {
  return path.join(stateDir, 'uv', 'tools', 'omnigent');
}

/** An executable under the plugin's state directory (its launcher or the tool). */
export function isManaged(entry, stateDir) {
  if (!entry?.path) return false;
  const relative = path.relative(stateDir, path.resolve(entry.path));
  return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/** [MAJOR, MINOR, PATCH] of a version text, ignoring any pre-release suffix (the probe cannot read one). */
function release(version) {
  const found = /^(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? ''));
  return found ? found.slice(1, 4).map(Number) : null;
}

/**
 * The managed Omnigent that is not the pinned version: `{ from, to, newer }`, else null. `newer` is
 * true when the installed one is the later release (replacing it would be a downgrade, which only an
 * explicit `repair --update` does). An image or global Omnigent is never the plugin's to replace, and
 * a version that cannot be read is not drift (reinstalling on every start for an unreadable version
 * would never converge).
 */
export function omnigentDrift(entry, stateDir, wanted) {
  if (!entry?.available || !isManaged(entry, stateDir)) return null;
  const have = release(entry.version), want = release(wanted);
  if (!have || !want) return null;
  const order = have.map((part, index) => part - want[index]).find(difference => difference !== 0) ?? 0;
  return order === 0 ? null : { from: String(entry.version), to: String(wanted), newer: order > 0 };
}

/** The upgrade notice status and doctor show, or null. Same rule as the installer's drift test. */
export function pendingUpgrade(dependencies, stateDir, wanted) {
  const drift = omnigentDrift(dependencies?.omnigent, stateDir, wanted);
  return drift ? { ...drift, code: 'OMNIGENT_UPGRADE_PENDING' } : null;
}

/** Free bytes for an unprivileged writer at `directory` (or its nearest existing parent); null when unknown. */
export function freeBytes(directory, statfs = fs.statfsSync) {
  for (let current = path.resolve(directory); ; current = path.dirname(current)) {
    try {
      const info = statfs(current);
      return Number(info.bavail) * Number(info.bsize);
    } catch (error) {
      if (error?.code !== 'ENOENT' || current === path.dirname(current)) return null;
    }
  }
}

/** True only when the free space is known and below the minimum an in-place replacement needs. */
export function lowDisk(directory, { minimum = UPGRADE_MIN_FREE_BYTES, statfs } = {}) {
  const free = freeBytes(directory, statfs);
  return free !== null && free < minimum;
}

// The plugin's own helpers run from the tool's Python for a few seconds (a Settings status read, the
// guard). They hold no conversation, so one of them in flight does not block a replacement.
const HELPER = /[\\/]src[\\/](?:omnigent|maintenance_preservation)\.py$/;
const helperCommand = argv => argv.slice(1, 6).some(token => HELPER.test(token));

async function processes(procRoot) {
  let names;
  try { names = await fs.promises.readdir(procRoot); } catch { return null; }
  const pids = names.filter(name => /^[1-9][0-9]*$/.test(name));
  return pids.length ? pids : null;
}

/**
 * Is anything running out of this tool directory (a host, its runners and bridges, a user's CLI)?
 * Reads only command lines of the current user's view of /proc; where there is no /proc (macOS)
 * it asks pgrep and ps. When it cannot tell, it answers "in use": a replacement waits rather than
 * guesses. Never prints or returns a command line.
 */
export async function toolInUse(toolDir, { procRoot = '/proc', run, pid = process.pid } = {}) {
  // A process shows the path it was started with. The adapter starts the host from the tool's
  // real path (the launcher is a link), the state directory may be reached through a link, so
  // both spellings count.
  const prefixes = new Set([path.resolve(toolDir)]);
  try { prefixes.add(fs.realpathSync(toolDir)); } catch { /* not installed: nothing can run from it */ }
  const starts = argv0 => [...prefixes].some(prefix => argv0.startsWith(prefix + path.sep));
  const found = await processes(procRoot);
  if (found) {
    for (const name of found) {
      if (Number(name) === pid) continue;
      let raw;
      try { raw = await fs.promises.readFile(path.join(procRoot, name, 'cmdline')); } catch { continue; }
      const argv = raw.toString('utf8').split('\0');
      if (starts(argv[0]) && !helperCommand(argv)) return { inUse: true, known: true };
    }
    return { inUse: false, known: true };
  }
  if (typeof run !== 'function') return { inUse: true, known: false };
  const pattern = `^(?:${[...prefixes].map(prefix => `${prefix}${path.sep}`.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&')).join('|')})`;
  let listed;
  try { listed = await run('pgrep', ['-f', '--', pattern], { timeoutMs: 10_000 }); } catch { return { inUse: true, known: false }; }
  if (listed?.code === 1) return { inUse: false, known: true };
  const pids = listed?.code === 0 ? String(listed.stdout).split(/\s+/).filter(item => /^[1-9][0-9]*$/.test(item) && Number(item) !== pid) : null;
  if (!pids) return { inUse: true, known: false };
  if (!pids.length) return { inUse: false, known: true };
  let details;
  try { details = await run('ps', ['-ww', '-o', 'pid=,command=', '-p', pids.join(',')], { timeoutMs: 10_000 }); } catch { return { inUse: true, known: false }; }
  if (details?.code !== 0) return { inUse: true, known: false };
  const live = String(details.stdout).split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => line.replace(/^\d+\s+/, '').split(/\s+/));
  return { inUse: live.some(argv => !helperCommand(argv)), known: true };
}
