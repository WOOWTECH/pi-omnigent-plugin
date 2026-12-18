import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_OUTPUT_LIMIT } from './common.mjs';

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

/** Where the copy that was replaced waits as a way back, until a host has connected from the new one (replace.mjs). */
export function previousToolDir(stateDir) {
  return path.join(stateDir, 'uv', 'tools', 'omnigent.previous');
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

/** The same MAJOR.MINOR.PATCH (the probe reads no pre-release suffix, so neither side's is compared). */
export function sameRelease(actual, wanted) {
  const left = /^(\d+)\.(\d+)\.(\d+)/.exec(String(actual ?? ''))?.slice(1, 4).join('.');
  return left !== undefined && left === /^(\d+)\.(\d+)\.(\d+)/.exec(String(wanted ?? ''))?.slice(1, 4).join('.');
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

/** The interpreter's site-packages folder of a tool directory (lib/python3.x/site-packages), or null. */
function sitePackages(toolDir) {
  try {
    for (const name of fs.readdirSync(path.join(toolDir, 'lib')).sort()) {
      const candidate = path.join(toolDir, 'lib', name, 'site-packages');
      if (/^python3(?:\.\d+)?$/.test(name) && isDirectory(candidate)) return candidate;
    }
  } catch { /* no lib directory */ }
  return null;
}

/**
 * The release a copy of Omnigent is, read from the copy itself: its one core `omnigent-<version>.dist-info` that has a
 * readable METADATA. '' when that cannot be told (no such folder, two of them). The folder is the witness a record
 * can be checked against (the one a copy kept as the way back has), and the answer when the record is lost.
 */
export function copyVersion(toolDir) {
  const purelib = sitePackages(toolDir);
  if (!purelib) return '';
  let names;
  try { names = fs.readdirSync(purelib); } catch { return ''; }
  const found = names.map(name => /^omnigent-(\d[^/]*)\.dist-info$/.exec(name)?.[1])
    .filter(version => version && readableFile(path.join(purelib, `omnigent-${version}.dist-info`, 'METADATA')));
  return found.length === 1 ? found[0] : '';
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
  const purelib = sitePackages(toolDir);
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
 * An earlier old copy that is still kept as a way back (previousToolDir) is on the disk too, until the
 * new copy is accepted and takes its place: it is counted as well.
 */
export async function replacementDisk(stateDir, { run, statfs } = {}) {
  const measured = await measuredBytes(managedToolDir(stateDir), run);
  const envBytes = measured ?? ENV_ESTIMATE_BYTES;
  const keptBytes = isDirectory(previousToolDir(stateDir)) ? (await measuredBytes(previousToolDir(stateDir), run) ?? ENV_ESTIMATE_BYTES) : 0;
  const needed = envBytes + Math.max(envBytes, ENV_ESTIMATE_BYTES) + keptBytes + UPGRADE_MIN_FREE_BYTES;
  const free = freeBytes(stateDir, statfs);
  return { free, needed, envBytes, ...(keptBytes ? { keptBytes } : {}), floor: UPGRADE_MIN_FREE_BYTES, short: free !== null && free < needed };
}

/** The shortage (the replacementDisk numbers) when the disk cannot take a replacement, else false. */
export async function replacementShortage(stateDir, options = {}) {
  const disk = await replacementDisk(stateDir, options);
  return disk.short ? disk : false;
}

// The plugin's own helpers run from the tool's Python for a few seconds (a Settings status read, the
// guard). They hold no conversation, so one of them in flight does not block a replacement.
const HELPER = /[\\/]src[\\/](?:omnigent|maintenance_preservation)\.py$/;
const helperCommand = argv => argv.slice(1, 10).some(token => HELPER.test(token));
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

/**
 * What is told about a process that runs from the tool directory: its pid and program path, never its arguments.
 * `program` is the path that places the process in the tool: argv[0], or the script of a Python that is not the tool's own.
 */
function blocker(pid, argv, prefixes, program = argv[0]) {
  const prefix = [...prefixes].find(item => program.startsWith(item + path.sep));
  return { pid, program: prefix ? path.relative(prefix, program) : program, ...(hostCommand(argv) ? { host: true } : {}) };
}
function verdict(found, shown = BLOCKERS_SHOWN) {
  if (!found.length) return { inUse: false, known: true };
  found.sort((a, b) => a.pid - b.pid);
  return { inUse: true, known: true, blockers: found.slice(0, shown), blockerCount: found.length };
}

// Where there is no /proc (macOS) the processes come from `ps`. BSD and procps both take this spelling: every
// process (-ax), a command line as long as it is (-ww), no header line (the `=`).
const PS_ARGS = ['-axww', '-o', 'pid=,command='];
// A whole process list is long: 90 KB on a quiet Linux machine, several times that on a Mac with a browser open.
const PS_MAX_CHARS = 16 * 1024 * 1024;

/**
 * The processes `ps` lists: [{ pid, command }], or null when the list cannot be trusted to be all of them (no
 * ps, it failed or timed out, its output was cut short or capped at the size a command's output is normally
 * kept at, or has no process line at all, which no working ps ever prints).
 */
async function listProcesses(run) {
  let listed;
  try { listed = await run('ps', PS_ARGS, { timeoutMs: 10_000, maxOutputChars: PS_MAX_CHARS }); } catch { return null; }
  const text = String(listed?.stdout ?? '');
  if (listed?.code !== 0 || listed.error || listed.signal || listed.truncated || text.length === DEFAULT_OUTPUT_LIMIT) return null;
  const rows = [];
  for (const line of text.split('\n')) {
    const found = /^\s*([1-9][0-9]*)\s+(\S.*)$/.exec(line);
    if (found) rows.push({ pid: Number(found[1]), command: found[2].trimEnd() });
  }
  return rows.length ? rows : null;
}

/**
 * The words of a command line `ps` printed as one string: its arguments are joined by single spaces, so where
 * one began cannot be told. The tool directory is the one path that must stay in one piece (it can hold spaces and
 * the program and the host's own script are named after it), so every spelling of it is kept whole.
 */
function words(command, prefixes) {
  const kept = [...prefixes].sort((a, b) => b.length - a.length);
  let text = command;
  kept.forEach((prefix, index) => { text = text.split(prefix).join(`\0${index}\0`); });
  return text.split(/\s+/).filter(Boolean).map(word => word.replace(/\0(\d+)\0/g, (_, index) => kept[Number(index)]));
}

// A Python that is not the tool's own can still run the tool's script. On macOS the interpreter of a framework build
// (python.org, Homebrew, the Xcode tools) starts again as Python.app/Contents/MacOS/Python, so `ps` does not show
// <tool>/bin/python as the first word but ".../Python.app/Contents/MacOS/Python -I -B <tool>/bin/omnigent host ...";
// a Python that uv manages (<state>/python/cpython-*/bin/python3.12) or any other can be named as the first word too.
const PYTHON_PROGRAM = /^python(?:w)?\d*(?:\.\d+)*$/i;
// Options of the interpreter that take their value as the next word (-W ignore, -X dev, -Q old).
const VALUE_OPTIONS = new Set(['W', 'X', 'Q']);

/**
 * The script a `python [options] script args...` line runs: its first word that is not an option, or null when the
 * line runs a command (-c), a module (-m), standard input (-) or no program at all.
 */
function pythonScript(argv) {
  for (let index = 1; index < argv.length; index++) {
    const word = argv[index];
    if (word === '--') return argv[index + 1] ?? null;
    if (word === '-') return null;
    if (!word.startsWith('-')) return word;
    if (word.startsWith('--')) { if (word === '--check-hash-based-pycs') index++; continue; }
    for (let at = 1; at < word.length; at++) {
      if (word[at] === 'c' || word[at] === 'm') return null;
      if (VALUE_OPTIONS.has(word[at])) { if (at === word.length - 1) index++; break; }
    }
  }
  return null;
}

/**
 * The path that places a `ps` line in the tool directory, or null when it runs from elsewhere. Its first word is under
 * the tool (the tool's own Python, a launcher), or it is a Python whose script is: the script itself, or a link that
 * leads to the tool (the launcher in <state>/bin is one). A tool path that only appears further along (`vim <tool>/x`,
 * `python /elsewhere.py <tool>/bin/omnigent`, `grep -r <tool>`) is an argument, not the program, and does not count.
 */
function placedInTool(argv, starts) {
  if (starts(argv[0])) return argv[0];
  if (!PYTHON_PROGRAM.test(path.basename(argv[0]))) return null;
  const script = pythonScript(argv);
  if (script === null || !path.isAbsolute(script)) return null;
  if (starts(script)) return script;
  try { const real = fs.realpathSync(script); return starts(real) ? real : null; } catch { return null; }
}

/** The directories that must stay in one piece when a `ps` line is cut into words: the tool and the state directory above it. */
function keptWhole(prefixes) {
  const kept = new Set(prefixes);
  for (const prefix of prefixes) {
    const parts = prefix.split(path.sep);
    if (parts.slice(-3).join('/') === 'uv/tools/omnigent' && parts.length > 4) kept.add(parts.slice(0, -3).join(path.sep));
  }
  return kept;
}

/**
 * Is anything running out of this tool directory (a host, its runners and bridges, a user's CLI)?
 * Reads only command lines. On Linux that is /proc/<pid>/cmdline, whose first word is exact; where there is
 * no /proc (macOS) it is the one line `ps` prints per process, read here and not searched with pgrep: a
 * command counts when the line STARTS with `<tool directory>/`, or when it is a Python that is not the tool's own
 * (a framework build, one that uv manages) whose script is under the tool directory (placedInTool), so a path with
 * spaces, `+` or `(` in it means what it says (pgrep and grep -E read a pattern, and POSIX ERE rejects the `(?:` that
 * a pattern for several spellings needed). When it cannot tell, it answers "in use": a replacement waits rather
 * than guesses. When something runs it names it: `blockers` are up to eight { pid, program } (the program
 * relative to the tool directory, `host: true` for a host) and `blockerCount` counts all of them (`limit` is
 * how many are listed). Never prints or returns a command line, an argument or an environment.
 */
export async function toolInUse(toolDir, { procRoot = '/proc', run, pid = process.pid, limit = BLOCKERS_SHOWN } = {}) {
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
    return verdict(running, limit);
  }
  if (typeof run !== 'function') return { inUse: true, known: false };
  const listed = await listProcesses(run);
  if (!listed) return { inUse: true, known: false };
  const whole = keptWhole(prefixes);
  const running = [];
  for (const item of listed) {
    if (item.pid === pid) continue;
    const argv = words(item.command, whole);
    const program = placedInTool(argv, starts);
    if (program !== null && !helperCommand(argv)) running.push(blocker(item.pid, argv, prefixes, program));
  }
  return verdict(running, limit);
}

// ---- what stopping the host does not end ---------------------------------------------------------------------

/** The parent of a process from /proc/<pid>/stat: the second field after the last ")" (the command name may hold ")"). */
async function procParent(procRoot, pid) {
  try {
    const text = await fs.promises.readFile(path.join(procRoot, String(pid), 'stat'), 'utf8');
    const parent = Number(text.slice(text.lastIndexOf(')') + 2).split(' ')[1]);
    return Number.isSafeInteger(parent) && parent >= 0 ? parent : null;
  } catch { return null; }
}

/**
 * `parentOf(pid)` for the processes of this machine: /proc where there is one, else one `ps` table read now
 * (macOS). A function that answers null for a process it cannot place.
 */
async function parentLookup({ procRoot, run }) {
  if (await processes(procRoot)) return pid => procParent(procRoot, pid);
  const table = new Map();
  try {
    const listed = typeof run === 'function' ? await run('ps', ['-axww', '-o', 'pid=,ppid='], { timeoutMs: 10_000, maxOutputChars: PS_MAX_CHARS }) : null;
    if (listed?.code === 0 && !listed.error && !listed.signal && !listed.truncated) {
      for (const line of String(listed.stdout).split('\n')) {
        const found = /^\s*([1-9][0-9]*)\s+([0-9]+)\s*$/.exec(line);
        if (found) table.set(Number(found[1]), Number(found[2]));
      }
    }
  } catch { /* an empty table places nothing */ }
  return async pid => table.get(pid) ?? null;
}

/** True when `pid` is below one of `ancestors` (a host): its parent chain leads to it. A chain that breaks off leads nowhere. */
async function descendsFrom(pid, ancestors, parentOf) {
  let current = pid;
  for (let step = 0; step < 64; step++) {
    const parent = await parentOf(current);
    if (parent === null || parent <= 1 || parent === current) return false;
    if (ancestors.has(parent)) return true;
    current = parent;
  }
  return false;
}

/**
 * What would still run from the tool directory after the plugin's host is stopped: the answer of toolInUse
 * without the host and without everything below it (its conversations' runners, bridges and hooks end with
 * it: a runner stops itself when its parent goes). What stays is what the person has to deal with first (a
 * person's own `omnigent` command, a leftover of an earlier host, the MCP bridge of a native-terminal
 * conversation, which lives in a tmux scope of its own and counts as running from the old copy): stopping the
 * host would end every conversation and still not free the copy. Answers as toolInUse does; "cannot tell" is
 * kept, and a process whose parents cannot be followed counts as staying.
 * `hostPids` says which hosts are the plugin's own (the pid its receipt names): the stop ends those and
 * nothing else, so another host stays and is named. Without it every host counts as the one to be stopped.
 */
export async function survivesHostStop(toolDir, { procRoot = '/proc', run, pid, scan = toolInUse, parents, hostPids } = {}) {
  const found = await scan(toolDir, { procRoot, run, ...(pid === undefined ? {} : { pid }), limit: Infinity });
  if (!found.inUse || found.known === false) return found;
  const own = Array.isArray(hostPids) ? new Set(hostPids) : null;
  const hosts = new Set(found.blockers.filter(item => item.host && (!own || own.has(item.pid))).map(item => item.pid));
  const parentOf = parents ?? await parentLookup({ procRoot, run });
  const staying = [];
  for (const item of found.blockers) {
    if (hosts.has(item.pid) || await descendsFrom(item.pid, hosts, parentOf)) continue;
    staying.push(item);
  }
  return verdict(staying);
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
