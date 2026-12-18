// A real process that was killed with SIGKILL and has not been collected by its parent: a zombie.
//
// Collecting a dead child is its parent's job, and Node does it from the event loop, so a test cannot make a zombie
// out of its own child. The parent here is a small Node process that starts the child and then stops its event loop
// for good (Atomics.wait), the way a shell that is busy with something else, or a supervisor that never calls wait(),
// leaves a killed child behind. The child is not the test's child, so nothing in the test collects it either.
// When the test is done the parent is killed too; the zombie then goes to init (or the nearest subreaper) and is gone.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const PARENT = `
const { spawn } = require('node:child_process');
const [command, ...args] = JSON.parse(process.argv[1]);
const child = spawn(command, args, { stdio: ['ignore', 'inherit', 'inherit'] });
process.stdout.write('CHILD ' + child.pid + '\\n');
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 120000);
// Only reached when the test that started this parent is gone: nothing is left running because of it.
try { process.kill(child.pid, 'SIGKILL'); } catch { /* gone already */ }
`;

export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
/** True where /proc/<pid>/stat exists, which these real-process tests read to see what state a process is in. */
export const hasProc = fs.existsSync('/proc/self/stat');

/** The state letter of a process from /proc, read here on purpose and not through the code under test; null if gone. */
export function stateOf(pid) {
  try {
    const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return text.slice(text.lastIndexOf(')') + 2).split(' ')[0];
  } catch { return null; }
}
/** { processStart, bootId } of a process as the lock records it on Linux, read here and not through the code under test. */
export function identityOf(pid) {
  const text = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  return { processStart: text.slice(text.lastIndexOf(')') + 2).split(' ')[19], bootId: fs.readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() };
}

/** Calls check() (it may be async) until it answers something that is not false, null or undefined, and returns that. */
export async function until(check, what, timeoutMs = 15_000) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(5);
  }
}

/**
 * Start `command args...` as the child of a parent that never collects it. Resolves when the child has a pid.
 *   pid        the child's pid
 *   output()   everything the child (and the parent) wrote to stdout so far
 *   waitFor    resolves with the match once the output has /pattern/ in it
 *   kill9()    SIGKILLs the child and resolves once it is a zombie (state Z); it stays one until stop()
 *   stop()     ends the parent (and the child, if it still runs) and waits for the pid to leave the process table
 * stop() also runs when the test ends.
 */
export async function startUnreaped(t, command, args = []) {
  const parent = spawn(process.execPath, ['-e', PARENT, JSON.stringify([command, ...args])], { stdio: ['ignore', 'pipe', 'inherit'] });
  let text = '', pid = null, stopping = null;
  parent.stdout.on('data', chunk => { text += chunk; });
  const exited = new Promise(resolve => parent.once('exit', resolve)); // not 'close': a process the child leaves behind may hold the pipe open
  const stop = () => {
    stopping ??= (async () => {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch { /* gone already */ } }
      parent.kill('SIGKILL');
      await exited;
      parent.stdout.destroy();
      // A subreaper that never collects (a container without an init) leaves it listed; that is not this test's failure.
      if (pid) await until(() => stateOf(pid) === null, `pid ${pid} to be collected`, 5_000).catch(() => t.diagnostic?.(`pid ${pid} is still listed after its parent ended`));
    })();
    return stopping;
  };
  t.after(stop);
  pid = Number((await until(() => /CHILD (\d+)/.exec(text), 'the child to start'))[1]);
  return {
    pid,
    output: () => text,
    waitFor: (pattern, timeoutMs) => until(() => pattern.exec(text), `${pattern} in the child's output (${JSON.stringify(text)})`, timeoutMs),
    async kill9() {
      process.kill(pid, 'SIGKILL');
      await until(() => stateOf(pid) === 'Z', `pid ${pid} to become a zombie`);
    },
    stop,
  };
}
