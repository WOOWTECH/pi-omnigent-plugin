import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { saveJSON } from './common.mjs';
import { inspectToolDir, managedToolDir, previousToolDir, readReceipt } from './upgrade.mjs';

/**
 * Replacing the plugin's own Omnigent so that no failure, timeout or kill leaves the host without one.
 *
 * `uv tool install --force` removes the old environment and its launcher links before it downloads the
 * new packages. A wheel that answers 404 after the resolution, a network that goes away, a kill during
 * the install each left no Omnigent at all (measured with uv 0.12.10; see tests/replace-uv.test.mjs).
 * So the replacement is done in three steps that cannot leave the host without a working copy:
 *
 *   1. warmCache   Fetch everything the new copy needs into the plugin's own uv cache, with the old
 *                  copy untouched, and (when the kit passes its hash-locked requirements) check the
 *                  hashes. A failure here changes nothing and can simply be retried.
 *   2. setAside    Rename the old tool directory to a sibling name (same parent, same file system: a
 *                  rename, no copy, no extra space). uv then installs offline from the warm cache,
 *                  which cannot fail on the network.
 *   3. keep / putBack
 *                  Only a copy that passed the maintenance guard, imports its host modules and answers
 *                  with the wanted version is accepted, and then the old one is not deleted but renamed to
 *                  a third name and kept as the way back (`pi-omnigent repair --rollback`) until a host
 *                  has connected from the new copy once (releasePrevious), a week has passed, or the
 *                  next replacement is accepted. Any other outcome removes what uv left and renames the
 *                  old copy back, and restores the launcher links.
 *
 * A process that dies between the steps leaves the old copy under its sibling name and a journal;
 * recoverInterrupted (run by every start and repair, under the plugin's operation lock) finishes the
 * job: a live copy that verifies wins and the old one is kept, anything else is replaced by the old one.
 */

const toolsDir = stateDir => path.join(stateDir, 'uv', 'tools');
export const asideDir = stateDir => path.join(toolsDir(stateDir), 'omnigent.aside');
const discardDir = stateDir => path.join(toolsDir(stateDir), 'omnigent.discard');
const workDir = stateDir => path.join(stateDir, 'replace');
const journalFile = stateDir => path.join(workDir(stateDir), 'journal.json');
const previousFile = stateDir => path.join(workDir(stateDir), 'previous.json');
// How long the copy that was replaced is kept when no host ever connects from the new one. It costs the disk
// space of a whole environment (about 565 MiB for Omnigent 0.16.0) for as long as it is kept.
export const KEPT_MAX_AGE_MS = 7 * 24 * 3_600_000;
const exists = target => { try { fs.lstatSync(target); return true; } catch { return false; } };
const sleepFor = ms => new Promise(resolve => setTimeout(resolve, ms));
const remove = async target => { try { await fs.promises.rm(target, { recursive: true, force: true }); } catch { /* best effort */ } };

/** True while an old copy waits beside the tool directory: a replacement is running or was interrupted. */
export function replacementInProgress(stateDir) { return exists(asideDir(stateDir)); }

// ---- what uv says -------------------------------------------------------------------------------

/**
 * One line about why uv failed: its headline and its last cause, URLs reduced to their origin, nothing else.
 * uv writes two shapes: "error: headline" with "  Caused by: cause" lines, and a boxed one ("  × headline",
 * "  ├─▶ cause", "  ╰─▶ last cause", wrapped over several lines, ended by a blank line). Progress lines
 * ("Resolved 2 packages") come first and are skipped; hints and warnings after the error are not read.
 */
export function summarizeUvError(text, limit = 200) {
  const lines = String(text ?? '').replace(/\x1b\[[0-9;]*[A-Za-z]/g, '').split('\n').map(line => line.trimEnd());
  const first = lines.findIndex(line => /^\s*(?:error:|×)/i.test(line));
  const tidy = value => value.replace(/\s+/g, ' ').replace(/[:\s]+$/, '').trim();
  let headline = '', causes = [], open = false;
  if (first < 0) headline = tidy(lines.filter(Boolean).at(-1) ?? '');
  else {
    headline = tidy(lines[first].replace(/^\s*(?:error:|×)\s*/i, ''));
    for (const line of lines.slice(first + 1)) {
      if (/^\s*(?:hint|help|warning|note)\b/i.test(line)) break;
      const cause = /^\s*(?:[├╰]─▶|Caused by:)\s*(.*)$/.exec(line);
      if (cause) { causes.push(cause[1]); open = true; continue; }
      if (!line.trim()) { open = false; continue; }
      if (open && /^\s*│?\s{2,}\S/.test(line.replace(/^(\s*)│/, '$1 '))) causes[causes.length - 1] += ` ${line.replace(/^\s*│?\s*/, '')}`;
    }
  }
  const last = causes.length ? tidy(causes.at(-1)) : '';
  if (!headline && !last) return '';
  const origin = url => { try { return new URL(url).origin; } catch { return '<url>'; } };
  const summary = [headline, last !== headline ? last : ''].filter(Boolean).join(': ')
    .replace(/https?:\/\/[^\s)`'"]+/g, origin).replace(/`/g, "'").replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim();
  return summary.length > limit ? `${summary.slice(0, limit - 1)}…` : summary;
}

// ---- 1. warm the cache --------------------------------------------------------------------------

/**
 * How the new release is fetched ahead of the replacement:
 *   hashed       the kit's lock is hash-locked and pins this release: `uv pip install --require-hashes -r lock`
 *   constrained  a constraints file without usable hashes, or one that does not pin this release
 *   plain        no constraints
 */
export function warmupMode(constraints, pinned) {
  if (!constraints) return 'plain';
  let text;
  try {
    const info = fs.statSync(constraints);
    if (!info.isFile() || info.size > 4 * 1024 * 1024) return 'constrained';
    text = fs.readFileSync(constraints, 'utf8');
  } catch { return 'constrained'; } // unreadable: let uv say so
  const pins = new RegExp(`^\\s*omnigent==${pinned.replace(/[.+*?^$()[\]{}|\\]/g, '\\$&')}(?=[\\s\\\\;]|$)`, 'mi').test(text);
  return pins && /--hash=sha256:[0-9a-f]{64}/.test(text) ? 'hashed' : 'constrained';
}

/**
 * Download the new copy into the uv cache without touching the old one. `uv pip install --target` into a
 * scratch folder (hard links to the cache, so it costs no space, removed afterwards) fetches every wheel
 * the replacement will install; `uv tool install --offline` then finds them all. Returns { ok, mode } or
 * { ok: false, mode, detail } with uv's failure summarized. Nothing but the cache and the scratch folder is written.
 */
export async function warmCache({ run, uv, env, stateDir, pinned, constraints, timeoutMs = 600_000 }) {
  const mode = warmupMode(constraints, pinned);
  const scratch = path.join(workDir(stateDir), `warm-${process.pid}-${randomBytes(4).toString('hex')}`);
  try { fs.mkdirSync(scratch, { recursive: true, mode: 0o700 }); }
  catch (error) { return { ok: false, mode, detail: `the scratch folder could not be created (${error.code ?? 'error'})` }; }
  const args = ['pip', 'install', '--target', scratch, '--python', '3.12', '--link-mode', 'hardlink'];
  if (mode === 'hashed') args.push('--require-hashes', '--requirement', constraints);
  else if (mode === 'constrained') args.push('--constraints', constraints, `omnigent==${pinned}`);
  else args.push(`omnigent==${pinned}`);
  try {
    let result;
    try { result = await run(uv, args, { env: { ...env, UV_LINK_MODE: 'hardlink' }, cwd: stateDir, timeoutMs }); }
    catch { result = { code: null }; }
    if (result?.code === 0) return { ok: true, mode };
    const detail = result?.error === 'TIMEOUT' ? 'the download timed out' : summarizeUvError(result?.stderr) || 'uv did not finish';
    return { ok: false, mode, detail };
  } finally { await remove(scratch); }
}

// ---- 2. set aside, and 3. put back or drop ------------------------------------------------------

const readLink = link => { try { return fs.readlinkSync(link); } catch { return null; } };

/** The launcher links uv made for the managed copy ({ path, target, name }), read before anything moves. */
function snapshotLinks(stateDir, toolDir) {
  const bin = path.join(stateDir, 'bin');
  return (readReceipt(toolDir)?.entrypoints ?? []).filter(item => path.dirname(item.installPath) === bin)
    .map(item => ({ path: item.installPath, name: item.name, target: readLink(item.installPath) }));
}

/** Make each launcher link point where it did (or where uv puts it), by replacing the link in one step. */
function restoreLinks(links, toolDir) {
  for (const link of links) {
    const want = link.target ?? path.join(toolDir, 'bin', link.name);
    try {
      if (readLink(link.path) === want) continue;
      const temporary = `${link.path}.restore-${process.pid}`;
      try { fs.unlinkSync(temporary); } catch { /* none */ }
      fs.symlinkSync(want, temporary);
      fs.renameSync(temporary, link.path);
    } catch { /* the next start's recovery tries again */ }
  }
}

/** The record of the replacement in progress or interrupted ({ from, to, phase, ... }), or null. */
export function replacementJournal(stateDir) { return readJournal(stateDir); }

function readJournal(stateDir) {
  try { return JSON.parse(fs.readFileSync(journalFile(stateDir), 'utf8')); } catch { return null; }
}
const clearJournal = stateDir => { try { fs.unlinkSync(journalFile(stateDir)); } catch { /* none */ } };

/** Rename the old tool directory aside. Returns { ok, links } or { ok: false, detail } with nothing moved. */
export function setAside(stateDir, { from, to }) {
  const tool = managedToolDir(stateDir), aside = asideDir(stateDir);
  if (exists(aside)) return { ok: false, detail: 'an earlier old copy is still waiting to be put back or removed' };
  const links = snapshotLinks(stateDir, tool);
  try {
    saveJSON(journalFile(stateDir), { schema: 1, phase: 'aside', startedAt: new Date().toISOString(), from, to, links });
    fs.renameSync(tool, aside);
  } catch (error) {
    clearJournal(stateDir);
    return { ok: false, detail: `the old copy could not be set aside (${error.code ?? 'error'}); nothing was changed` };
  }
  try { saveJSON(journalFile(stateDir), { schema: 1, phase: 'installing', startedAt: new Date().toISOString(), from, to, links }); } catch { /* the aside copy alone is enough to recover */ }
  return { ok: true, links };
}

/**
 * Put the old copy back at the tool directory: what is there now (a partial or rejected new copy) is
 * renamed away first, so the live path is never half-deleted, then the old copy is renamed in and the
 * launcher links are restored. { ok } or { ok: false, detail }; the old copy is not removed unless it was put back.
 */
export async function putBack(stateDir) {
  const tool = managedToolDir(stateDir), aside = asideDir(stateDir), discard = discardDir(stateDir);
  if (!exists(aside)) return { ok: false, detail: 'there is no old copy to put back' };
  const links = readJournal(stateDir)?.links ?? snapshotLinks(stateDir, aside).map(item => ({ ...item, target: null }));
  try {
    await remove(discard);
    if (exists(tool)) fs.renameSync(tool, discard);
    fs.renameSync(aside, tool);
  } catch (error) {
    return { ok: false, detail: `the old copy could not be put back (${error.code ?? 'error'})` };
  }
  restoreLinks(Array.isArray(links) ? links.filter(item => item && typeof item.path === 'string' && typeof item.name === 'string') : [], tool);
  clearJournal(stateDir);
  await remove(discard);
  return { ok: true };
}

/** The new copy is verified: the old one is renamed to a name that is only ever deleted, then deleted. */
export async function dropAside(stateDir) {
  const aside = asideDir(stateDir), discard = discardDir(stateDir);
  await remove(discard);
  try { if (exists(aside)) fs.renameSync(aside, discard); } catch { return { ok: false }; }
  clearJournal(stateDir);
  await remove(discard);
  return { ok: true };
}

// ---- the old copy kept as the way back ------------------------------------------------------------

/**
 * The new copy is verified, and the old one is kept: renamed (no copy, no extra space) from beside the tool
 * directory to `omnigent.previous`, with a record of what it was and where its launcher links pointed.
 * It stays until releasePrevious (a host connected from the new copy), KEPT_MAX_AGE_MS, or the next accepted
 * replacement, which takes the place of the one it replaced. `{ ok: false }` leaves the old copy where it is
 * (still set aside, journal intact): the next start's recovery finds the live copy verified and does this again.
 */
export async function keepAside(stateDir, { now = Date.now } = {}) {
  const aside = asideDir(stateDir), previous = previousToolDir(stateDir), discard = discardDir(stateDir);
  if (!exists(aside)) return { ok: false };
  const journal = readJournal(stateDir);
  await remove(discard);
  try {
    if (exists(previous)) fs.renameSync(previous, discard);
    saveJSON(previousFile(stateDir), { schema: 1, keptAt: new Date(now()).toISOString(), from: String(journal?.from ?? ''), to: String(journal?.to ?? ''),
      links: Array.isArray(journal?.links) ? journal.links : [] });
    fs.renameSync(aside, previous);
  } catch { return { ok: false }; }
  clearJournal(stateDir);
  await remove(discard);
  return { ok: true };
}

/** The old copy kept as the way back: `{ from, to, keptAt }` (the version it is, the version that replaced it, epoch ms), or null. */
export function keptReplacement(stateDir) {
  if (!exists(previousToolDir(stateDir))) return null;
  let record = null;
  try { record = JSON.parse(fs.readFileSync(previousFile(stateDir), 'utf8')); } catch { /* the folder alone is enough */ }
  let keptAt = Date.parse(record?.keptAt);
  if (!Number.isFinite(keptAt)) { try { keptAt = fs.statSync(previousToolDir(stateDir)).ctimeMs; } catch { keptAt = 0; } }
  return { from: typeof record?.from === 'string' ? record.from : '', to: typeof record?.to === 'string' ? record.to : '', keptAt };
}

/** A host has connected from the new copy once (or the kept copy is too old to matter): delete the kept old copy. */
export async function releasePrevious(stateDir) {
  const previous = previousToolDir(stateDir), discard = discardDir(stateDir);
  if (!exists(previous)) { try { fs.unlinkSync(previousFile(stateDir)); } catch { /* none */ } return { ok: true, released: false }; }
  await remove(discard);
  try { fs.renameSync(previous, discard); } catch { return { ok: false, released: false }; }
  try { fs.unlinkSync(previousFile(stateDir)); } catch { /* none */ }
  await remove(discard);
  return { ok: true, released: true };
}

/**
 * Go back to the kept copy. It becomes the set-aside copy again, with a journal, so that an interruption is
 * finished by the ordinary recovery (the live copy that verifies is kept as it was, or the kept copy is put
 * back), and putBack then swaps it in for what is live now and restores the launcher links.
 * { ok } or { ok: false, detail }; nothing has changed when it is not ok because there was nothing to go back to.
 */
export async function restorePrevious(stateDir) {
  const kept = keptReplacement(stateDir);
  if (!kept) return { ok: false, detail: 'there is no earlier copy to go back to' };
  if (exists(asideDir(stateDir))) return { ok: false, detail: 'a replacement is still waiting to be put back or removed' };
  let links = [];
  try { const stored = JSON.parse(fs.readFileSync(previousFile(stateDir), 'utf8'))?.links; if (Array.isArray(stored)) links = stored; } catch { /* the launchers are rebuilt from the copy */ }
  try {
    saveJSON(journalFile(stateDir), { schema: 1, phase: 'installing', startedAt: new Date().toISOString(), from: kept.to, to: kept.from, links });
    fs.renameSync(previousToolDir(stateDir), asideDir(stateDir));
  } catch (error) {
    clearJournal(stateDir);
    return { ok: false, detail: `the earlier copy could not be moved back (${error.code ?? 'error'}); nothing was changed` };
  }
  try { fs.unlinkSync(previousFile(stateDir)); } catch { /* none */ }
  return putBack(stateDir);
}

// ---- the last attempt, for status and for not trying again at once -------------------------------

const attemptFile = stateDir => path.join(workDir(stateDir), 'attempt.json');
// An automatic attempt that failed is not repeated at every start of Pi Web: each one downloads, installs
// and rolls back, and the host is only resumed after it. `pi-omnigent repair --update` always tries.
export const RETRY_AFTER_MS = Object.freeze({ 'download-failed': 10 * 60_000, 'verify-failed': 6 * 3_600_000, 'rolled-back': 6 * 3_600_000 });
const KEYS = ['state', 'from', 'to', 'reason', 'detail', 'damage'];
const NUMBERS = ['free', 'needed', 'blockerCount'];

/** Remember why the Omnigent upgrade is pending (the installer's `upgrade` object, whitelisted). */
export function writeAttempt(stateDir, upgrade, now = Date.now) {
  const kept = Object.fromEntries([
    ...KEYS.filter(key => typeof upgrade?.[key] === 'string').map(key => [key, upgrade[key].slice(0, 300)]),
    ...NUMBERS.filter(key => Number.isFinite(upgrade?.[key])).map(key => [key, upgrade[key]]),
    ...(upgrade?.known === false ? [['known', false]] : []),
    ...(Array.isArray(upgrade?.blockers) ? [['blockers', upgrade.blockers.slice(0, 8).filter(item => Number.isInteger(item?.pid) && typeof item.program === 'string')
      .map(item => ({ pid: item.pid, program: item.program.slice(0, 120), ...(item.host ? { host: true } : {}) }))]] : []),
  ]);
  try { saveJSON(attemptFile(stateDir), { schema: 1, at: new Date(now()).toISOString(), upgrade: kept }); } catch { /* status just lacks the reason */ }
}

/** The recorded upgrade { ...upgrade, at } or null. A missing, malformed or foreign file is no record. */
export function readAttempt(stateDir) {
  try {
    const record = JSON.parse(fs.readFileSync(attemptFile(stateDir), 'utf8'));
    const at = Date.parse(record?.at);
    if (record?.schema !== 1 || !Number.isFinite(at) || typeof record.upgrade !== 'object' || record.upgrade === null) return null;
    return { ...record.upgrade, at };
  } catch { return null; }
}

export function clearAttempt(stateDir) { try { fs.unlinkSync(attemptFile(stateDir)); } catch { /* none */ } }

// Not a failure and not a time: the person asked to go back (`pi-omnigent repair --rollback`), and the upgrade
// that was rolled back is not tried again by itself, however long ago that was. `repair --update` does it.
export const HELD_REASONS = Object.freeze(['rollback-requested']);

/** The recorded failure when an automatic attempt for this very upgrade failed too recently to repeat (or was put on hold); else null. */
export function recentFailure(stateDir, { from, to }, now = Date.now) {
  const record = readAttempt(stateDir);
  if (!record || record.from !== from || record.to !== to) return null;
  if (HELD_REASONS.includes(record.reason)) return record;
  const wait = RETRY_AFTER_MS[record.reason];
  return wait && now() - record.at >= 0 && now() - record.at < wait ? record : null;
}

// ---- uv's own lock ------------------------------------------------------------------------------

// Where flock(1) is when PATH does not say: util-linux's, Homebrew's on both kinds of Mac.
const FLOCK_DIRECTORIES = ['/usr/bin', '/bin', '/opt/homebrew/bin', '/usr/local/bin'];

/**
 * The flock(1) command, or null. Looked for the way the shell would (PATH, absolute entries only: a relative
 * entry would run whatever sits in the current directory), then in the Pi Agent kit's own bin directory (its
 * stand-in for the Mac, which has no flock: $PI_AGENT_HOME/bin/flock, taking `-n -E code file command`), then
 * in the usual places. PATH comes first, so the command found is the one the rest of the installation uses.
 */
export function findFlock(env = process.env) {
  const directories = [...String(env?.PATH ?? '').split(path.delimiter), ...(env?.PI_AGENT_HOME ? [path.join(String(env.PI_AGENT_HOME), 'bin')] : []), ...FLOCK_DIRECTORIES]
    .filter(directory => directory && path.isAbsolute(directory));
  for (const directory of directories) {
    const candidate = path.join(directory, 'flock');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch { /* not here */ }
  }
  return null;
}

/**
 * Is uv at work in the plugin's tool directory? uv holds an exclusive flock on <tools>/.lock for the
 * whole of `tool install`, so an installation that outlived the process that started it (a killed boot
 * leaves uv running) shows up here. Answers true (held), false (free, or uv never ran here: no lock file)
 * or null (cannot tell: there is a lock file but no flock command, or it did not answer). Callers treat
 * null like true: an unanswered question is not an answer of "nobody works here".
 */
export async function toolLockHeld(stateDir, run, { env = process.env, flock = findFlock(env) } = {}) {
  const lock = path.join(toolsDir(stateDir), '.lock');
  if (!exists(lock)) return false;
  if (!flock || typeof run !== 'function') return null;
  try {
    const code = (await run(flock, ['-n', '-E', '75', lock, 'true'], { timeoutMs: 10_000 }))?.code;
    return code === 75 ? true : code === 0 ? false : null;
  } catch { return null; }
}

/** 'free', 'held' (uv works there for longer than the wait) or 'unknown' (still no answer when the wait ended). */
async function waitToolLock({ stateDir, run, env, flock, timeoutMs, intervalMs = 1_000, sleep = sleepFor }) {
  const deadline = Date.now() + timeoutMs;
  const ask = () => toolLockHeld(stateDir, run, { env, ...(flock === undefined ? {} : { flock }) });
  let answer = await ask();
  while (answer !== false) {
    if (Date.now() >= deadline) return answer === null ? 'unknown' : 'held';
    await sleep(intervalMs);
    answer = await ask();
  }
  return 'free';
}

// ---- the whole replacement, and its recovery ----------------------------------------------------

/**
 * Prepare to replace the managed copy: warm the cache, make sure nothing started to run from the old
 * copy meanwhile, set it aside. Returns
 *   { ok: true, swap }                a handle ({ keep, commit, rollback }: keep the old copy as the way back, drop it,
 *                                     or put it back) when the managed copy was set aside;
 *   { ok: true, swap: null }          when there is no managed copy to protect (the plain forced install runs);
 *   { ok: false, reason, ... }        download-failed, in-use or rolled-back (could not set aside); nothing changed.
 */
export async function startReplacement({ stateDir, run, uv, env, pinned, from, constraints, inUse, timeoutMs }) {
  if (!inspectToolDir(managedToolDir(stateDir)).managed) return { ok: true, swap: null };
  const warm = await warmCache({ run, uv, env, stateDir, pinned, constraints, timeoutMs });
  if (!warm.ok) return { ok: false, reason: 'download-failed', detail: warm.detail };
  // A host or a command may have started while the packages were downloading.
  const busy = typeof inUse === 'function' ? await inUse(managedToolDir(stateDir), { run }) : { inUse: false };
  if (busy.inUse) return { ok: false, reason: 'in-use', blockers: busy.blockers, blockerCount: busy.blockerCount, known: busy.known };
  const aside = setAside(stateDir, { from, to: pinned });
  if (!aside.ok) return { ok: false, reason: 'rolled-back', detail: aside.detail };
  return { ok: true, swap: { commit: () => dropAside(stateDir), keep: () => keepAside(stateDir), rollback: () => putBack(stateDir) } };
}

/** Delete scratch folders of warm-ups that never finished. */
async function sweepScratch(stateDir) {
  try {
    for (const name of fs.readdirSync(workDir(stateDir))) if (name.startsWith('warm-')) await remove(path.join(workDir(stateDir), name));
  } catch { /* no scratch */ }
}

/**
 * Finish a replacement that was interrupted (the process was killed, the machine restarted). Call it with
 * the plugin's operation lock held. With an old copy waiting beside the tool directory:
 *   - uv may still be working in it (the process that started uv is gone, uv is not): wait for its lock;
 *   - the live copy answers `verifyLive` (guard passes, wanted version): it wins, the old one is kept as the way back;
 *   - anything else (nothing there, half installed, fails the guard): the old copy is put back.
 * An interrupted replacement is not a failed one, so it leaves no record that would hold back the next try:
 * the start that finds it goes on and replaces again if nothing stands in the way.
 * Returns { state }: none, committed, restored, busy (uv still working, or no way to tell: `unknown`) or
 * failed (the old copy could not be put back).
 */
export async function recoverInterrupted({ stateDir, run, verifyLive, env, flock, lockWaitMs = 180_000, sleep, now = Date.now }) {
  await remove(discardDir(stateDir));
  if (!exists(asideDir(stateDir))) {
    await sweepScratch(stateDir);
    if (exists(journalFile(stateDir))) clearJournal(stateDir);
    // A kept copy that nothing ever connected from is not a way back for ever.
    const kept = keptReplacement(stateDir);
    if (kept && now() - kept.keptAt >= KEPT_MAX_AGE_MS) await releasePrevious(stateDir);
    return { state: 'none' };
  }
  const lock = await waitToolLock({ stateDir, run, env, flock, timeoutMs: lockWaitMs, sleep });
  if (lock !== 'free') {
    return lock === 'unknown'
      ? { state: 'busy', unknown: true, detail: 'it cannot be told whether uv is still working in the plugin\'s tool folder (no flock command answered)' }
      : { state: 'busy', detail: 'uv is still working in the plugin\'s tool folder' };
  }
  let live = false;
  if (inspectToolDir(managedToolDir(stateDir)).present) { try { live = await verifyLive() === true; } catch { live = false; } }
  if (live) { await keepAside(stateDir, { now }); await sweepScratch(stateDir); return { state: 'committed' }; }
  const back = await putBack(stateDir);
  await sweepScratch(stateDir);
  return back.ok ? { state: 'restored' } : { state: 'failed', detail: back.detail };
}
