import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// `pi-omnigent repair --rollback` as a person runs it: the arguments it takes and the answer when there is nothing
// to go back to. The swap itself, and everything around it, is tests/runtime.test.mjs and tests/replace.test.mjs.
const cli = fileURLToPath(new URL('../bin/cli.mjs', import.meta.url));

function home(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const agentDir = path.join(root, 'agent');
  fs.mkdirSync(agentDir);
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: 'utf8', timeout: 60_000,
    env: { HOME: root, PI_CODING_AGENT_DIR: agentDir, PATH: '/usr/bin:/bin' } });
  return { root, agentDir, stateDir: path.join(agentDir, 'omnigent-plugin'), run };
}

test('repair --rollback takes no other argument, and refuses before it touches anything', t => {
  const { agentDir, run } = home(t);
  for (const args of [['--rollback', '--update'], ['--update', '--rollback'], ['--rollback', 'now'], ['--rollback', '--verify'], ['--rollback', '--rollback']]) {
    const result = run('repair', ...args);
    assert.equal(result.status, 1, args.join(' '));
    assert.deepEqual(JSON.parse(result.stdout), { phase: 'error', error: 'Operation failed (INVALID_ARGUMENTS).' }, args.join(' '));
    assert.deepEqual(fs.readdirSync(agentDir), [], `${args.join(' ')}: nothing was created`);
  }
});

test('repair --rollback with nothing kept says so, in the shape of the other repair answers, and exits 1', t => {
  const { run, stateDir } = home(t);
  const result = run('repair', '--rollback');
  assert.equal(result.status, 1, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.ok, false);
  assert.equal(printed.issue.code, 'ROLLBACK_UNAVAILABLE');
  assert.match(printed.issue.hints.en, /There is no earlier Omnigent copy to go back to/);
  assert.equal(fs.existsSync(path.join(stateDir, 'state.json')), false, 'no state was written');
  assert.equal(fs.existsSync(path.join(stateDir, 'uv')), false);
});

test('the usage line lists both flags of repair', t => {
  const { run } = home(t);
  const result = run('no-such-command');
  assert.equal(result.status, 2);
  assert.match(JSON.parse(result.stdout).usage, /repair \[--update \| --rollback\]/);
});
