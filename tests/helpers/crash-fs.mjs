// A process that dies, simulated: the changes a piece of code makes to the file system below one directory are counted, and
// the Nth of them is the moment of death. That change and every later one throw (nothing is performed), so no `finally` or
// `catch` of the code under test can still change anything after the point where the process would have been gone; reads go
// on working, they cannot change the picture. Dying just before change N is dying just after change N-1, so one sweep over
// N = 1 .. total covers every boundary between two changes, and the temporary file an atomic write leaves behind when the
// process dies before the rename is one of them.
//
//   const crash = crashPoint({ root, at: 7 });
//   try { crash.arm(); await codeUnderTest(); } finally { crash.restore(); }
//   crash.count   how many changes were seen while armed (the total, when `at` is Infinity)
//   crash.dead    whether the process died (the Nth change was reached)
//   crash.trace   [[number, call, path], ...] of every change seen up to the death (the last one is the change that did not happen)
//
// What is counted is what the plugin's own state files and tool directories go through: mkdir, rename, unlink, rm, symlink,
// link, copy, write (to a path or to a descriptor) and an open for writing. Only paths below `root` are counted, so that
// nothing else in the process (the test runner, another test) is held back or counted.
import fs from 'node:fs';
import path from 'node:path';

export class Crash extends Error {
  constructor(point) { super(`simulated crash before change ${point}`); this.name = 'Crash'; this.code = 'SIMULATED_CRASH'; this.point = point; }
}

const SYNC = ['mkdirSync', 'writeFileSync', 'appendFileSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'symlinkSync', 'linkSync', 'copyFileSync', 'truncateSync', 'chmodSync', 'utimesSync'];
const PROMISES = ['mkdir', 'writeFile', 'appendFile', 'rename', 'unlink', 'rm', 'rmdir', 'symlink', 'link', 'copyFile', 'truncate', 'chmod', 'utimes'];
// Calls that name two paths: the second is where something is created.
const TWO_PATHS = new Set(['renameSync', 'symlinkSync', 'linkSync', 'copyFileSync', 'rename', 'symlink', 'link', 'copyFile']);

export function crashPoint({ root, at = Infinity }) {
  const base = path.resolve(root);
  const patched = [];
  const state = { armed: false, count: 0, dead: false, trace: [] };
  const inside = value => (typeof value === 'string' || value instanceof URL || Buffer.isBuffer(value))
    && (target => target === base || target.startsWith(base + path.sep))(path.resolve(String(value instanceof URL ? value.pathname : value)));
  // A descriptor (writeFileSync(fd, ...)) cannot be placed: while armed every write to one counts, as the open that made it did.
  const counts = (name, args) => {
    if (name === 'openSync') {
      const flags = args[1];
      const writing = typeof flags === 'number' ? (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_APPEND)) !== 0 : /[wa+]/.test(String(flags ?? 'r'));
      return writing && inside(args[0]);
    }
    if (typeof args[0] === 'number') return name === 'writeFileSync';
    return inside(args[0]) || (TWO_PATHS.has(name) && inside(args[1]));
  };
  const tick = (name, args) => {
    // What is attempted after the death is not a change the process made: it is refused, and neither counted nor traced.
    if (state.dead) throw new Crash(state.count);
    state.count++;
    state.trace.push([state.count, name, typeof args[0] === 'string' ? path.relative(base, args[0]) : typeof args[0]]);
    if (state.count >= at) { state.dead = true; throw new Crash(state.count); }
  };
  const patch = (owner, name, wrapper) => { patched.push([owner, name, owner[name]]); owner[name] = wrapper(owner[name]); };
  for (const name of [...SYNC, 'openSync']) {
    if (typeof fs[name] !== 'function') continue;
    patch(fs, name, original => function (...args) { if (state.armed && counts(name, args)) tick(name, args); return original.apply(this, args); });
  }
  for (const name of PROMISES) {
    if (typeof fs.promises[name] !== 'function') continue;
    patch(fs.promises, name, original => async function (...args) { if (state.armed && counts(name, args)) tick(name, args); return original.apply(this, args); });
  }
  return {
    arm() { state.armed = true; },
    disarm() { state.armed = false; },
    restore() { state.armed = false; for (const [owner, name, original] of patched.reverse()) owner[name] = original; patched.length = 0; },
    get count() { return state.count; },
    get dead() { return state.dead; },
    get trace() { return state.trace; },
  };
}
