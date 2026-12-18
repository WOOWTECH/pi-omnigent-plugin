import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// What runCommand (installer.mjs) keeps of each output stream, in characters, unless the caller asks for more.
export const DEFAULT_OUTPUT_LIMIT = 65_536;
/**
 * Omnigent 0.23.0 keeps its native bridges (codex-native, antigravity-native, ...) below
 * OMNIGENT_DATA_DIR and refuses to use that directory when it is a symlink ("refusing to use
 * <dir>: is a symlink"), a directory of another user, or not a directory at all. So the directory
 * the plugin hands the host must be real. This looks at one candidate without touching it:
 *   ok       a real directory (`linked` says the configured path was a symlink to it; `path` is the
 *            directory it points at, which is what the host gets)
 *   missing  does not exist yet; Omnigent creates it, so the configured path is kept
 *   unsafe   dangling link, not a directory, or owned by another user (`reason`); the configured
 *            path is kept so nothing is silently redirected
 */
export function inspectDataDir(dir) {
  const configured = String(dir);
  const result = (state, extra = {}) => ({ state, configured, path: configured, linked: false, ...extra });
  let info;
  try { info = fs.lstatSync(configured); }
  catch (error) { return error?.code === 'ENOENT' ? result('missing') : result('unsafe', { reason: 'unreadable' }); }
  let real = configured, linked = false;
  if (info.isSymbolicLink()) {
    linked = true;
    try { real = fs.realpathSync(configured); info = fs.lstatSync(real); }
    catch { return result('unsafe', { linked, reason: 'dangling-link' }); }
  }
  if (!info.isDirectory()) return result('unsafe', { linked, reason: 'not-directory' });
  if (typeof process.getuid === 'function' && info.uid !== process.getuid()) return result('unsafe', { linked, reason: 'foreign-owner' });
  return result('ok', { path: real, linked });
}
/** The data directory as configured, before any link is resolved (OMNIGENT_DATA_DIR, else the config home). */
export function configuredDataDir(env = process.env) {
  return env.OMNIGENT_DATA_DIR || env.OMNIGENT_CONFIG_HOME || path.join(env.HOME || os.homedir(), '.omnigent');
}
export function locations(env = process.env) {
  const home = env.HOME || os.homedir();
  const agentDir = env.PI_CODING_AGENT_DIR || env.PI_AGENT_DATA_DIR || path.join(home, '.pi', 'agent');
  // The host gets the real data directory, never a symlink to it (see inspectDataDir).
  const dataDir = inspectDataDir(configuredDataDir(env));
  return { root: ROOT, home, agentDir,
    stateDir: env.PI_OMNIGENT_STATE_DIR || path.join(agentDir, 'omnigent-plugin'),
    omniDir: env.OMNIGENT_CONFIG_HOME || path.join(home, '.omnigent'),
    omniDataDir: dataDir.path };
}
// How long a short-lived helper may take to answer: each `--version` probe in
// installer.mjs, the lock helper below, and the adapter's engine probe
// (PROBE_TIMEOUT_SECONDS in omnigent.py). Right after boot a slow board
// (Allwinner H618, 2–4 GB, eMMC) can need more than the former 5 s for a cold
// `omnigent --version` or a new Node process, so an installed Omnigent was
// reported as DEPENDENCIES_MISSING, or the lock as LOCK_UNAVAILABLE, every boot.
export const PROBE_TIMEOUT_MS = 30_000;
/** PI_OMNIGENT_PROBE_TIMEOUT_SECONDS: whole seconds from 1 to 300; any other value keeps the default. */
export function probeTimeoutMs(env = process.env) {
  const value = env?.PI_OMNIGENT_PROBE_TIMEOUT_SECONDS;
  const seconds = /^[0-9]{1,3}$/.test(value ?? '') ? Number(value) : 0;
  return seconds >= 1 && seconds <= 300 ? seconds * 1_000 : PROBE_TIMEOUT_MS;
}
export function readJSON(file, fallback = {}) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') return fallback; throw new Error('Plugin state could not be read; inspect or restore the state file.'); }
}
export function atomic(file, contents, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    const descriptor = fs.openSync(temp, 'wx', mode);
    try { fs.writeFileSync(descriptor, contents); fs.fsyncSync(descriptor); } finally { fs.closeSync(descriptor); }
    fs.renameSync(temp, file);
    const directory = fs.openSync(path.dirname(file), 'r');
    try { fs.fsyncSync(directory); } finally { fs.closeSync(directory); }
  }
  finally { try { fs.unlinkSync(temp); } catch (error) { if (error.code !== 'ENOENT') throw error; } }
}
export function saveJSON(file, data) { atomic(file, JSON.stringify(data, null, 2) + '\n'); }
export function normalizeServer(value) {
  let url;
  try { url = new URL(value); } catch { throw new Error('請輸入完整的 Omnigent Server URL。'); }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Server URL 必須是 HTTP(S)，且不能含帳密、查詢參數或 fragment。');
  }
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) {
    throw new Error('遠端 Server 請使用 HTTPS。');
  }
  return url.href.replace(/\/+$/, '');
}
export function safeError(error) {
  const code = error?.code;
  return code && /^[A-Z_0-9]+$/.test(code) ? `Operation failed (${code}).` : '操作未完成；請檢查插件狀態與登入／模型設定。';
}
// `ps -p <pid>` answers in a few milliseconds; it is asked synchronously, so it is not waited for for long.
const PS_TIMEOUT_MS = 5_000;
/**
 * What the system says about one process: { state, start } (a field is left out when it cannot be read), or null
 * when neither can be read.
 *   state  one letter. R, S, D, T and I are a process that exists; Z is a zombie, killed or finished and only
 *          waiting for its parent to collect it; X is dead.
 *   start  text that is the same for the whole life of a process and differs for a later process that is given
 *          the same pid.
 * Linux reads /proc/<pid>/stat: the state is the first field after the last ")" (the command name inside the
 * parentheses may hold spaces and ")"), the start is the 20th, the start time in clock ticks since boot.
 * Elsewhere (macOS has no /proc) `ps -o stat=,lstart=` answers, with TZ and LC_ALL fixed so that one process
 * always prints the same text.
 */
export function processInfo(pid, { platform = process.platform, readFile = fs.readFileSync, ps = spawnSync, timeoutMs = PS_TIMEOUT_MS } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  let state, start;
  if (platform === 'linux') {
    let text;
    try { text = String(readFile(`/proc/${pid}/stat`, 'utf8')); } catch { return null; }
    const close = text.lastIndexOf(')');
    if (close < 0) return null;
    const fields = text.slice(close + 2).split(' ');
    state = fields[0]; start = fields[19];
  } else {
    let answer;
    try {
      answer = ps('ps', ['-o', 'stat=,lstart=', '-p', String(pid)],
        { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, TZ: 'UTC', LC_ALL: 'C' } });
    } catch { return null; }
    if (!answer || answer.error || answer.status !== 0) return null;
    const [first, ...date] = String(answer.stdout ?? '').trim().split(/\s+/);
    state = first?.[0]; start = date.join(' ');
  }
  const info = {};
  if (/^[A-Za-z]$/.test(state ?? '')) info.state = state;
  if (/^[0-9A-Za-z][0-9A-Za-z :.-]{0,63}$/.test(start ?? '')) info.start = start;
  return Object.keys(info).length ? info : null;
}
/**
 * Can this pid still run something? No when no such process exists, and no when it is a zombie: kill(pid, 0)
 * and the /proc entry both go on answering for a process that was killed and not yet collected by its parent,
 * though it runs nothing and holds no lock and no file. A process whose state cannot be read counts as running:
 * the answer fails closed, so nothing is taken from a process that may still hold it.
 */
export function processAlive(pid, { kill = process.kill.bind(process), info = processInfo } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try { kill(pid, 0); } catch (error) { if (error?.code === 'ESRCH') return false; } // EPERM: it exists, under another user
  return !/^[ZX]$/.test(info(pid)?.state ?? '');
}
/** What a lock records about its owner so that a later process can tell the owner from another one with the same pid. */
function processIdentity(pid = process.pid, options) {
  const start = processInfo(pid, options)?.start;
  let bootId;
  try { bootId = fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim(); } catch { /* no boot id on this system */ }
  return { ...(start ? { processStart: start } : {}), ...(bootId ? { bootId } : {}) };
}
/**
 * Does the owner recorded in a lock directory (<lock>/owner.json: pid, start, boot) still run? The kernel lock in
 * locked() is what keeps processes apart; this keeps out the one kind it cannot see, a process of an earlier
 * release that wrote the marker without taking the kernel lock. A marker is stale when its process is gone, is a
 * zombie (a lock owner killed with SIGKILL stays one for seconds while its parent is busy, and holds nothing),
 * or was replaced by another process that got the pid (another start time, or another boot). A marker that cannot
 * be read and a process whose state cannot be read count as live: this fails closed.
 */
export function legacyLockAlive(file, { identity = processIdentity, alive = processAlive, now = Date.now } = {}) {
  if (!fs.existsSync(file)) return false;
  // No usable owner: the directory itself is the only sign of life, for as long as it was touched recently.
  const recent = () => { try { return now() - fs.statSync(file).mtimeMs < 60_000; } catch { return false; } };
  try {
    const owner = readJSON(path.join(file, 'owner.json'));
    if (!Number.isInteger(owner.pid) || owner.pid <= 1) return recent();
    const current = identity(owner.pid);
    if (owner.bootId && current.bootId && owner.bootId !== current.bootId) return false;
    if (owner.processStart && current.processStart && owner.processStart !== current.processStart) return false;
    return alive(owner.pid);
  } catch { return recent(); }
}
/** Kernel lock: pipe closure on parent exit releases it, regardless of PID reuse. */
export async function locked(file, callback) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const executable = ['/usr/bin/flock', '/bin/flock'].find(candidate => fs.existsSync(candidate));
  if (!executable) throw Object.assign(new Error('Linux util-linux flock is required.'), { code: 'LOCK_UNAVAILABLE' });
  const kernelFile = `${file}.flock`;
  const descriptor = fs.openSync(kernelFile, 'a', 0o600); fs.closeSync(descriptor);
  // This inode must never be removed: deleting it would permit two kernel locks.
  const helper = spawn(executable, ['-n', '-E', '75', kernelFile, process.execPath, '-e',
    "process.stdout.write('LOCKED\\n'); process.stdin.resume();"], { stdio: ['pipe', 'pipe', 'ignore'] });
  const closed = new Promise(resolve => helper.once('close', resolve));
  helper.stdin.on('error', () => {});
  const timeoutMs = probeTimeoutMs();
  let acquired;
  try {
    acquired = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => { helper.kill('SIGTERM'); reject(Object.assign(new Error('Lock helper timed out.'), { code: 'LOCK_UNAVAILABLE' })); }, timeoutMs);
      helper.once('error', error => { clearTimeout(timer); reject(error); });
      helper.stdout.once('data', chunk => { clearTimeout(timer); resolve(String(chunk).startsWith('LOCKED')); });
      helper.once('close', code => { clearTimeout(timer); code === 75 ? resolve(false) : reject(Object.assign(new Error('Lock helper failed.'), { code: 'LOCK_UNAVAILABLE' })); });
    });
    if (!acquired || legacyLockAlive(file)) return { busy: true };
    fs.rmSync(file, { recursive: true, force: true });
    saveJSON(path.join(file, 'owner.json'), { pid: process.pid, ...processIdentity() });
    try { return await callback(); } finally { fs.rmSync(file, { recursive: true, force: true }); }
  } finally { helper.stdin.end(); await closed; }
}
export function runJSON(command, args, input, { env = process.env, timeout = 120_000, killGraceMs = 2_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const output = []; let bytes = 0; let settled = false, terminationError, killTimer;
    const finish = (error, result) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(killTimer); error ? reject(error) : resolve(result); };
    const terminate = error => {
      if (terminationError || settled) return;
      terminationError = error;
      child.kill('SIGTERM');
      killTimer = setTimeout(() => child.kill('SIGKILL'), killGraceMs);
    };
    // Do not release the operation lock while an expired adapter is still alive.
    const timer = setTimeout(() => terminate(Object.assign(new Error('Adapter timed out.'), { code: 'ETIMEDOUT' })), timeout);
    child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 1024 * 1024) terminate(Object.assign(new Error('Adapter result exceeded limit.'), { code: 'RESULT_TOO_LARGE' })); else output.push(chunk); });
    child.stderr.resume(); // Adapter logs and raw failures never enter the chat or CLI output.
    child.on('error', error => finish(error));
    child.on('close', code => {
      if (terminationError) return finish(terminationError);
      if (code !== 0) return finish(Object.assign(new Error('Omnigent adapter failed.'), { code: 'ADAPTER_FAILED' }));
      try { finish(null, JSON.parse(Buffer.concat(output).toString('utf8'))); }
      catch { finish(new Error('Invalid adapter response.')); }
    });
    child.stdin.on('error', () => {});
    child.stdin.end(JSON.stringify(input));
  });
}
