import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../src/installer.mjs';
import { SMOKE_MODULES, smokeImport, smokeModules } from '../src/smoke.mjs';

function scratch(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-smoke-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}
const PYTHON = '/stand-in/omnigent/bin/python';

test('the import check asks the new copy\'s own interpreter, isolated, for the modules the host and the plugin\'s helper use', async t => {
  const state = scratch(t);
  const asked = [];
  const run = async (command, args, options) => {
    asked.push({ command, args, options, existed: fs.existsSync(options.cwd) });
    return { code: 0, stdout: '{"ok": true, "modules": 13}\n', stderr: '' };
  };
  const environment = { PATH: '/usr/bin', HOME: '/home/someone', OMNIGENT_CONFIG_HOME: '/home/someone/.omnigent', OMNIGENT_DATA_DIR: '/home/someone/.omnigent-data', KEEP: 'yes' };
  assert.deepEqual(await smokeImport({ python: PYTHON, version: '0.23.0' }, { stateDir: state, env: environment, run }), { ok: true });
  const [call] = asked;
  assert.equal(call.command, PYTHON);
  assert.deepEqual(call.args.slice(0, 3), ['-I', '-B', '-c']);
  assert.deepEqual(call.args.slice(4), [...SMOKE_MODULES]);
  assert.equal(call.existed, true, 'the throwaway folder exists while the check runs');
  const scratchDir = call.options.cwd;
  assert.equal(path.dirname(scratchDir), path.join(state, 'replace'));
  assert.match(path.basename(scratchDir), /^warm-smoke-/, 'a name recovery sweeps if the process is killed');
  assert.deepEqual([call.options.env.HOME, call.options.env.OMNIGENT_CONFIG_HOME, call.options.env.OMNIGENT_DATA_DIR], [scratchDir, scratchDir, scratchDir],
    'nothing of the person\'s own home, configuration or data is read or written');
  assert.equal(call.options.env.KEEP, 'yes');
  assert.equal(call.options.env.PATH, '/usr/bin');
  assert.ok(call.options.timeoutMs >= 60_000);
  assert.equal(fs.existsSync(scratchDir), false, 'and it is gone afterwards');
  assert.deepEqual(environment.HOME, '/home/someone', 'the caller\'s environment is not changed');
});

test('the modules are the host\'s, the runner\'s and the helper\'s for the audited core, and only the entry point for any other release', () => {
  assert.deepEqual(smokeModules('0.23.0'), SMOKE_MODULES);
  assert.deepEqual(smokeModules('0.23.0+local'), SMOKE_MODULES);
  assert.deepEqual(smokeModules('0.16.0'), ['omnigent.cli']);
  assert.deepEqual(smokeModules(undefined), ['omnigent.cli']);
  for (const name of ['omnigent.cli', 'omnigent.host.connect', 'omnigent.runtime.harnesses.process_manager', 'omnigent.cli_auth', 'omnigent.onboarding.provider_config'])
    assert.ok(SMOKE_MODULES.includes(name), name);
  assert.equal(new Set(SMOKE_MODULES).size, SMOKE_MODULES.length);
  assert.ok(Object.isFrozen(SMOKE_MODULES));
});

test('a failure is reported from the module and the exception class only, and what the interpreter prints cannot reach the text', async t => {
  const state = scratch(t);
  const answer = stdout => ({ run: async () => ({ code: 1, stdout, stderr: 'Traceback ... token=hunter2' }) });
  const detail = async stdout => (await smokeImport({ python: PYTHON, version: '0.23.0' }, { stateDir: state, env: {}, ...answer(stdout) })).detail;
  assert.equal(await detail('{"ok": false, "module": "omnigent.host.connect", "error": "ModuleNotFoundError", "missing": "websockets"}\n'),
    'omnigent.host.connect cannot be imported (ModuleNotFoundError: websockets)');
  assert.equal(await detail('noise before\n{"ok": false, "module": "omnigent.cli", "error": "ImportError", "missing": null}\n'), 'omnigent.cli cannot be imported (ImportError)');
  assert.equal(await detail('{"ok": false, "module": "omnigent.cli", "error": "SystemExit", "missing": "a.b"}'), 'omnigent.cli cannot be imported (SystemExit: a.b)');
  // anything that is not a module name or a class name is dropped, so a hostile or accidental output is not repeated
  assert.equal(await detail('{"ok": false, "module": "omnigent.cli token=hunter2", "error": "ModuleNotFoundError"}'), 'the import check failed');
  assert.equal(await detail('{"ok": false, "module": "omnigent.cli", "error": "Boom: token=hunter2"}'), 'the import check failed');
  assert.equal(await detail('{"ok": false, "module": "omnigent.cli", "error": "ImportError", "missing": "x; rm -rf /"}'), 'omnigent.cli cannot be imported (ImportError)');
  assert.equal(await detail('not json at all'), 'the import check failed');
  assert.equal(await detail(''), 'the import check failed');
  assert.equal(await detail('{"ok": true}'), 'the import check failed', 'an exit code of 1 is a failure even when the report says ok');
  for (const text of [await detail('{"ok": false, "module": "omnigent.cli token=hunter2", "error": "ImportError"}'), await detail('Traceback token=hunter2')])
    assert.ok(!text.includes('hunter2'));
});

test('a check that cannot start, throws, is cut off or is killed is a failure, and says which', async t => {
  const state = scratch(t);
  const entry = { python: PYTHON, version: '0.23.0' };
  const detail = async (run, over = entry) => (await smokeImport(over, { stateDir: state, env: {}, run })).detail;
  assert.equal(await detail(async () => { throw new Error('boom'); }), 'the import check could not be run');
  assert.equal(await detail(async () => ({ code: null, error: 'TIMEOUT', stdout: '', stderr: '' })), 'the import check did not finish');
  assert.equal(await detail(async () => ({ code: null, signal: 'SIGTERM', stdout: '', stderr: '' })), 'the import check did not finish');
  assert.equal(await detail(async () => ({ code: 0, stdout: 'garbage', stderr: '' })), 'the import check failed', 'exit 0 without a report is no pass');
  assert.equal(await detail(async () => ({ code: 0, stdout: '{"ok": true}', stderr: '' }), { python: 'python3', version: '0.23.0' }), 'the import check could not be started', 'a relative interpreter is not run');
  assert.equal(await detail(undefined, entry), 'the import check could not be started');
  assert.equal((await smokeImport(null, { stateDir: state, env: {}, run: async () => ({ code: 0, stdout: '{"ok": true}' }) })).ok, false);
  assert.deepEqual(fs.readdirSync(path.join(state, 'replace')), [], 'no scratch folder is left behind, whichever way it ended');
});

test('the interpreter of this machine runs the check for real: a missing module is named, nothing is written to the home it was given', async t => {
  const python = ['/usr/bin/python3', '/usr/local/bin/python3'].find(candidate => fs.existsSync(candidate));
  if (!python) { t.skip('no python3 in the usual places'); return; }
  const state = scratch(t), home = path.join(state, 'home');
  fs.mkdirSync(home);
  const result = await smokeImport({ python, version: '0.23.0' }, { stateDir: state, env: { PATH: '/usr/bin:/bin', HOME: home }, run: runCommand });
  assert.equal(result.ok, false);
  assert.equal(result.detail, 'omnigent.cli cannot be imported (ModuleNotFoundError: omnigent)', 'an interpreter with no Omnigent in it');
  assert.deepEqual(fs.readdirSync(home), [], 'the home it was handed is untouched');
  assert.deepEqual(fs.readdirSync(path.join(state, 'replace')), []);
});

test('the real Omnigent of the test environment imports every module in the list', { skip: !process.env.PI_OMNIGENT_TEST_PYTHON && 'PI_OMNIGENT_TEST_PYTHON is not set' }, async t => {
  const python = process.env.PI_OMNIGENT_TEST_PYTHON;
  const state = scratch(t), home = path.join(state, 'home');
  fs.mkdirSync(home);
  const result = await smokeImport({ python, version: '0.23.0' }, { stateDir: state, env: { PATH: '/usr/bin:/bin', HOME: home }, run: runCommand });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(fs.readdirSync(home), [], 'importing wrote nothing into the home it was handed');
});
