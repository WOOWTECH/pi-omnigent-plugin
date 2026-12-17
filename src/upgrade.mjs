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

// The floor: whatever a replacement needs, this much must still be free afterwards. The disk rule
// itself (replacementDisk) adds the old copy, which is kept until the new one is verified, and the
// new copy on top of it.
export const UPGRADE_MIN_FREE_BYTES = 1024 ** 3;
// A copy-mode environment of Omnigent: 564 to 579 MB measured for 0.16.0 and 0.23.0. Used when the old
// copy cannot be measured, and as the least a new copy is assumed to take.
export const ENV_ESTIMATE_BYTES = 600 * 1024 ** 2;
// How long a replacement waits for processes that are still on their way out (a host that was just
// stopped, its runners and bridges, helpers of the previous Pi Web) before it calls the copy in use.
export const SETTLE_MS = 30_000;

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

/**
 * The uv receipt of a tool directory: whether it names omnigent and the launchers uv made for it
 * ({ name, installPath }). null when there is no readable receipt. The receipt is a few lines of
 * TOML that uv writes itself, so two patterns read it; nothing else in it matters here.
 */
export function readReceipt(toolDir) {
  let text;
  try { text = fs.readFileSync(path.join(toolDir, 'uv-receipt.toml'), 'utf8'); } catch { return null; }
  if (text.length > 64 * 1024) return null;
  const requirements = /^requirements\s*=\s*([\s\S]*?)(?=^\S|(?![\s\S]))/m.exec(text)?.[1] ?? '';
  const entrypoints = [...text.matchAll(/\{\s*name\s*=\s*"([^"\\]+)"\s*,\s*install-path\s*=\s*"([^"\\]+)"/g)]
    .map(([, name, installPath]) => ({ name, installPath }));
  return { omnigent: /\bname\s*=\s*"omnigent"/.test(requirements), entrypoints };
}

function isDirectory(directory) {
  try { return fs.lstatSync(directory).isDirectory(); } catch { return false; }
}
function readableFile(file) {
  try {
    if (!fs.lstatSync(file).isFile()) return false;
    fs.accessSync(file, fs.constants.R_OK);
    return true;
  } catch { return false; }
}

/**
 * Whether the managed copy can still be read by the maintenance guard, judged from file names only
 * (the guard reads every *.dist-info in the interpreter's site-packages and needs exactly one core
 * omnigent-<version>.dist-info with a METADATA file):
 *   missing-core-distribution  no omnigent-<version>.dist-info with a readable METADATA
 *   unreadable-distribution    some other *.dist-info without one (a stray folder the guard stumbles on)
 * Both leave a working `omnigent` command and a permanent MAINTENANCE_PRESERVATION_REQUIRED, which
 * nothing short of a reinstall repairs. Other guard failures (wrong version, a hard-linked file) are
 * not damage: they stay fail-closed.
 */
function distributionDamage(toolDir) {
  let purelib = null;
  try {
    for (const name of fs.readdirSync(path.join(toolDir, 'lib')).sort()) {
      const candidate = path.join(toolDir, 'lib', name, 'site-packages');
      if (/^python3(?:\.\d+)?$/.test(name) && isDirectory(candidate)) { purelib = candidate; break; }
    }
  } catch { /* no lib directory */ }
  if (!purelib) return 'missing-core-distribution';
  let names;
  try { names = fs.readdirSync(purelib).filter(name => name.endsWith('.dist-info')); } catch { return 'missing-core-distribution'; }
  const readable = new Map(names.map(name => [name, readableFile(path.join(purelib, name, 'METADATA'))]));
  const core = names.filter(name => /^omnigent-\d[^/]*\.dist-info$/.test(name));
  if (!core.some(name => readable.get(name))) return 'missing-core-distribution';
  return names.some(name => !readable.get(name)) ? 'unreadable-distribution' : null;
}

/**
 * The plugin's own tool directory: { present, managed, damage }. `managed` means its uv receipt names
 * omnigent (it is the plugin's own install and not something put there by hand); only a managed copy is
 * ever called damaged. Reads a handful of small files and directory listings.
 */
export function inspectToolDir(toolDir) {
  if (!isDirectory(toolDir)) return { present: false, managed: false, damage: null };
  const managed = readReceipt(toolDir)?.omnigent === true;
  return { present: true, managed, damage: managed ? distributionDamage(toolDir) : null };
}

/** The damage of the managed copy `entry` runs from (see distributionDamage), or null. */
export function managedDamage(entry, stateDir) {
  if (!entry?.available || !isManaged(entry, stateDir)) return null;
  return inspectToolDir(managedToolDir(stateDir)).damage;
}

/**
 * The upgrade notice status and doctor show, or null: the version drift of the installer's drift test,
 * or a damaged managed copy (which is repaired the same way, by replacing it).
 */
export function pendingUpgrade(dependencies, stateDir, wanted) {
  const entry = dependencies?.omnigent;
  const drift = omnigentDrift(entry, stateDir, wanted);
  if (drift) return { ...drift, code: 'OMNIGENT_UPGRADE_PENDING' };
  const damage = managedDamage(entry, stateDir);
  return damage ? { from: String(entry.version ?? ''), to: String(wanted), newer: false, damage, code: 'OMNIGENT_UPGRADE_PENDING' } : null;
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

/** True only when the free space is known and below the floor (UPGRADE_MIN_FREE_BYTES). */
export function lowDisk(directory, { minimum = UPGRADE_MIN_FREE_BYTES, statfs } = {}) {
  const free = freeBytes(directory, statfs);
  return free !== null && free < minimum;
}

/** Bytes of a directory tree by `du -sk`; null when that cannot be asked or answered. */
async function measuredBytes(directory, run) {
  if (typeof run !== 'function') return null;
  try {
    const result = await run('du', ['-sk', directory], { timeoutMs: 20_000 });
    const kilobytes = result?.code === 0 ? Number(/^(\d+)\s/.exec(String(result.stdout))?.[1]) : NaN;
    return Number.isFinite(kilobytes) && kilobytes > 0 ? kilobytes * 1024 : null;
  } catch { return null; }
}

/**
 * The disk a replacement of the managed copy needs, and what there is. The old copy stays where it is
 * (set aside, not copied) until the new one has been verified, so at the peak both exist, and the floor
 * must still be free beside them:  needed = old copy + new copy + UPGRADE_MIN_FREE_BYTES.
 * The new copy is assumed to be as large as the old one, and at least ENV_ESTIMATE_BYTES. This counts
 * the old copy as if it needed free space; it does not (it is renamed), which leaves room for the uv
 * cache to grow by the new wheels. `short` is true only when the free space is known and below that.
 */
export async function replacementDisk(stateDir, { run, statfs } = {}) {
  const measured = await measuredBytes(managedToolDir(stateDir), run);
  const envBytes = measured ?? ENV_ESTIMATE_BYTES;
  const needed = envBytes + Math.max(envBytes, ENV_ESTIMATE_BYTES) + UPGRADE_MIN_FREE_BYTES;
  const free = freeBytes(stateDir, statfs);
  return { free, needed, envBytes, floor: UPGRADE_MIN_FREE_BYTES, short: free !== null && free < needed };
}

/** The shortage (the replacementDisk numbers) when the disk cannot take a replacement, else false. */
export async function replacementShortage(stateDir, options = {}) {
  const disk = await replacementDisk(stateDir, options);
  return disk.short ? disk : false;
}

// The plugin's own helpers run from the tool's Python for a few seconds (a Settings status read, the
// guard). They hold no conversation, so one of them in flight does not block a replacement.
const HELPER = /[\\/]src[\\/](?:omnigent|maintenance_preservation)\.py$/;
const helperCommand = argv => argv.slice(1, 6).some(token => HELPER.test(token));
// The long-lived process of a host: `<python> [-I -B] <tool>/bin/omnigent host ...`. Everything else that
// runs from the tool directory (runners, bridges, hooks, a person's own command) is its leftover or its
// user; only a host stays until somebody stops it.
const hostCommand = argv => argv.slice(1, 8).some((token, index) => /^omni(?:gent)?$/.test(path.basename(token)) && argv[index + 2] === 'host');
const BLOCKERS_SHOWN = 8;

async function processes(procRoot) {
  let names;
  try { names = await fs.promises.readdir(procRoot); } catch { return null; }
  const pids = names.filter(name => /^[1-9][0-9]*$/.test(name));
  return pids.length ? pids : null;
}

/** What is told about a process that runs from the tool directory: its pid and program path, never its arguments. */
function blocker(pid, argv, prefixes) {
  const prefix = [...prefixes].find(item => argv[0].startsWith(item + path.sep));
  return { pid, program: prefix ? path.relative(prefix, argv[0]) : argv[0], ...(hostCommand(argv) ? { host: true } : {}) };
}
function verdict(found) {
  if (!found.length) return { inUse: false, known: true };
  found.sort((a, b) => a.pid - b.pid);
  return { inUse: true, known: true, blockers: found.slice(0, BLOCKERS_SHOWN), blockerCount: found.length };
}

/**
 * Is anything running out of this tool directory (a host, its runners and bridges, a user's CLI)?
 * Reads only command lines of the current user's view of /proc; where there is no /proc (macOS)
 * it asks pgrep and ps. When it cannot tell, it answers "in use": a replacement waits rather than
 * guesses. When something runs it names it: `blockers` are up to eight { pid, program } (the program
 * relative to the tool directory, `host: true` for a host) and `blockerCount` counts all of them.
 * Never prints or returns a command line, an argument or an environment.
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
    const running = [];
    for (const name of found) {
      if (Number(name) === pid) continue;
      let raw;
      try { raw = await fs.promises.readFile(path.join(procRoot, name, 'cmdline')); } catch { continue; }
      const argv = raw.toString('utf8').split('\0');
      if (starts(argv[0]) && !helperCommand(argv)) running.push(blocker(Number(name), argv, prefixes));
    }
    return verdict(running);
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
  const running = String(details.stdout).split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => ({ pid: Number(/^\d+/.exec(line)?.[0]), argv: line.replace(/^\d+\s+/, '').split(/\s+/) }))
    .filter(item => Number.isInteger(item.pid) && starts(item.argv[0]) && !helperCommand(item.argv))
    .map(item => blocker(item.pid, item.argv, prefixes));
  return verdict(running);
}

/**
 * toolInUse, after giving what is on its way out time to leave. A host that was just stopped (or a Pi
 * Web that was just restarted) leaves its runners, bridges and hooks behind for a few seconds, and a scan
 * made at that moment would call the copy in use for good. So while something runs, look again every
 * `intervalMs` for up to `timeoutMs`. It does not wait for a live host (it does not leave by itself) nor
 * when the answer is "cannot tell" -- unless the caller has just stopped the host itself (`waitForHost`),
 * which is then on its way out too. Whatever is still there at the end is what blocks: a person's own
 * `omnigent` command, a host started by someone else, or a leftover that does not end.
 */
export async function settleToolIdle(toolDir, { timeoutMs = SETTLE_MS, intervalMs = 1_000, sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now, scan = toolInUse, waitForHost = false, ...options } = {}) {
  const started = now();
  let result = await scan(toolDir, options);
  while (result.inUse && result.known !== false && (waitForHost || !result.blockers?.some(item => item.host)) && now() - started < timeoutMs) {
    await sleep(Math.max(0, Math.min(intervalMs, timeoutMs - (now() - started))));
    result = await scan(toolDir, options);
  }
  return { ...result, waitedMs: now() - started };
}
