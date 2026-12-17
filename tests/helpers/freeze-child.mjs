// Run by tests/replace-uv.test.mjs and killed there: the plugin's installer with the real uv, in a process of
// its own. With "freeze", uv is stopped (SIGSTOP) as soon as it has begun to write the new environment, so the
// test can end the process, with or without uv, at a moment that is in the middle of the install every time.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { installDependencies } from '../../src/installer.mjs';
import { guardReal, toolDir } from './real-uv.mjs';

// scratch: a folder of the test's (it removes it; this process may be killed at any moment).
const { state, home, env, freeze, scratch } = JSON.parse(process.argv[2]);

// uv writes to files, not pipes: an orphan of this process must not be hurt by the pipes closing.
function run(command, args, { env: childEnv, cwd } = {}) {
  return new Promise(resolve => {
    const out = path.join(scratch, `out-${Math.random().toString(16).slice(2)}`), err = `${out}.err`;
    const stdout = fs.openSync(out, 'w'), stderr = fs.openSync(err, 'w');
    const child = spawn(command, args, { env: childEnv, cwd, stdio: ['ignore', stdout, stderr] });
    let frozen = false;
    const watch = args[0] === 'tool' && freeze ? setInterval(() => {
      if (frozen || !fs.existsSync(toolDir(state))) return;
      frozen = true; clearInterval(watch);
      try { process.kill(child.pid, 'SIGSTOP'); } catch { return; } // uv was already done: the test then reports that it never stopped
      process.stdout.write(`STOPPED ${child.pid}\n`);
    }, 2) : null;
    child.on('close', (code, signal) => {
      if (watch) clearInterval(watch);
      resolve({ code, signal, stdout: fs.readFileSync(out, 'utf8'), stderr: fs.readFileSync(err, 'utf8') });
    });
    child.on('error', error => resolve({ code: null, error: error.code, stdout: '', stderr: '' }));
  });
}

const result = await installDependencies({ stateDir: state, home, env, update: false, run, maintenance: guardReal(state),
  inUse: async () => ({ inUse: false, known: true }), diskLow: async () => false });
process.stdout.write(`FINISHED ${JSON.stringify({ ok: result.ok, upgrade: result.upgrade ?? null })}\n`);
