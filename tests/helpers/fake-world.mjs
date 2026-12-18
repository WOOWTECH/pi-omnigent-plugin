// A stand-in for the plugin's state directory with a managed Omnigent in it, and for the uv that replaces it.
// Everything is on disk (a uv receipt, launcher links, a dist-info with METADATA, a marker saying which
// release a copy is), so the tests look at what a replacement really leaves behind. The stand-in uv does what
// the measured uv 0.12.10 does (tests/replace-uv.test.mjs holds the evidence): `tool install --force`
// removes the old launcher links and the old environment before it can fail.
import fs from 'node:fs';
import path from 'node:path';

export const OLD = '0.16.0';
export const NEW = '0.23.0';
export const toolDir = state => path.join(state, 'uv', 'tools', 'omnigent');
export const launcher = (state, name = 'omnigent') => path.join(state, 'bin', name);
export const asideOf = state => path.join(state, 'uv', 'tools', 'omnigent.aside');
export const discardOf = state => path.join(state, 'uv', 'tools', 'omnigent.discard');
export const previousOf = state => path.join(state, 'uv', 'tools', 'omnigent.previous');
const site = state => path.join(toolDir(state), 'lib', 'python3.12', 'site-packages');

/** What a copy of `version` has on disk. `damaged` removes or breaks the metadata the guard reads. */
export function installEnv(state, version, { damaged = null, receipt = true } = {}) {
  const tool = toolDir(state);
  fs.mkdirSync(path.join(tool, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(state, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(site(state), `omnigent-${version}.dist-info`), { recursive: true });
  fs.writeFileSync(path.join(tool, 'marker'), `${version}\n`);
  for (const name of ['python', 'omnigent', 'omni']) fs.writeFileSync(path.join(tool, 'bin', name), `#!/bin/sh\n# ${version}\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(site(state), `omnigent-${version}.dist-info`, 'METADATA'), `Metadata-Version: 2.1\nName: omnigent\nVersion: ${version}\n`);
  if (receipt) {
    fs.writeFileSync(path.join(tool, 'uv-receipt.toml'), [
      '[tool]', `requirements = [{ name = "omnigent", specifier = "==${version}" }]`, 'python = "3.12"',
      'entrypoints = [',
      `    { name = "omni", install-path = "${launcher(state, 'omni')}", from = "omnigent" },`,
      `    { name = "omnigent", install-path = "${launcher(state)}", from = "omnigent" },`,
      ']', '', '[tool.options]', 'exclude-newer = "2026-01-01T00:00:00Z"', ''].join('\n'));
  }
  for (const name of ['omnigent', 'omni']) {
    try { fs.unlinkSync(launcher(state, name)); } catch { /* none */ }
    fs.symlinkSync(path.join(tool, 'bin', name), launcher(state, name));
  }
  if (damaged === 'missing-core-distribution') fs.rmSync(path.join(site(state), `omnigent-${version}.dist-info`), { recursive: true });
  if (damaged === 'no-metadata') fs.rmSync(path.join(site(state), `omnigent-${version}.dist-info`, 'METADATA'));
  if (damaged === 'unreadable-distribution') fs.mkdirSync(path.join(site(state), 'stray-1.0.dist-info'));
}

/** The release a tool directory holds, from its marker, or null. */
export function markerOf(directory) { try { return fs.readFileSync(path.join(directory, 'marker'), 'utf8').trim(); } catch { return null; } }

/** What works at `state` now: the release behind the launcher and whether the launcher resolves. */
export function working(state) {
  let resolves = false;
  try { fs.accessSync(launcher(state), fs.constants.X_OK); resolves = true; } catch { /* dangling or absent */ }
  return { resolves, version: resolves ? markerOf(toolDir(state)) : null };
}

const available = (name, version, directory = '/image/bin') => ({ available: true, path: path.join(directory, name), version });
export function everythingElse() {
  return { claude: available('claude', '2.1.0'), codex: available('codex', '0.100.0'), pi: available('pi', '0.70.0'),
    uv: available('uv', '0.12.10', '/stand-in'), python: available('python3', '3.12.0'),
    tmux: available('tmux', '3.3a'), bwrap: available('bwrap', '0.11.0'), node: available('node', '22.20.0'), npm: available('npm', '10.9.0') };
}

/** discover: the plugin's own copy as it is on disk now (a dangling launcher is no Omnigent), everything else present. */
export const discoverFrom = state => async () => {
  const version = working(state).version;
  return { ...everythingElse(), omnigent: version
    ? { available: true, path: launcher(state), version, python: path.join(toolDir(state), 'bin', 'python') }
    : { available: false, path: null } };
};

/** The maintenance guard: accepts a copy whose core distribution has a readable METADATA, like the real one needs. */
export const guardFrom = state => async () => {
  const version = markerOf(toolDir(state));
  try { fs.accessSync(path.join(site(state), `omnigent-${version}.dist-info`, 'METADATA'), fs.constants.R_OK); return { ok: true, state: 'verified' }; }
  catch { return { ok: false, reason: 'os-error-enoent' }; }
};

// What uv 0.12.10 prints (copied from a real run against tests/helpers/fake-index.mjs), in its boxed shape.
const UV_FAILURE = ['Resolved 2 packages in 24ms', '  × Failed to download `omnigent==0.23.0`', '  ├─▶ Failed to fetch:',
  '  │   `http://127.0.0.1:9/files/omnigent-0.23.0-py3-none-any.whl`', '  ╰─▶ HTTP status client error (404 Not Found) for url',
  '      (http://127.0.0.1:9/files/omnigent-0.23.0-py3-none-any.whl)', ''].join('\n');
const UV_OFFLINE_COLD = ['  × No solution found when resolving dependencies:', '  ╰─▶ Because omnigent was not found in the cache and you require',
  '      omnigent==0.23.0, we can conclude that your requirements are', '      unsatisfiable.', '',
  'hint: Packages were unavailable because the network was disabled. When the network is disabled, registry packages may only be read from the cache.', ''].join('\n');

/**
 * The stand-in uv and `du`. `plan.warm`: ok | fail | timeout (the `uv pip install` fetch). `plan.tool`: the
 * `uv tool install` that follows: ok | fail-early (exits 1 and touches nothing) | fail-after-removal (removes
 * the launcher links, leaves a half-written environment, exits 1) | broken-new (installs a copy the guard
 * refuses) | wrong-version (installs another release) | hang (half-written environment, then never returns:
 * the process is killed by the test). Offline with a cold cache, it fails before touching anything.
 */
export function standInUv(state, plan = {}) {
  const calls = [];
  const run = async (command, args, options = {}) => {
    // What the disk looked like when uv was asked: the old copy working, set aside, or neither.
    calls.push({ command, args: [...args], env: { ...(options.env ?? {}) }, timeoutMs: options.timeoutMs,
      seen: { working: working(state).resolves, tool: fs.existsSync(toolDir(state)), aside: fs.existsSync(asideOf(state)) } });
    if (command === 'du') return { code: 0, stdout: `${plan.duKb ?? 565_000}\t${args.at(-1)}\n`, stderr: '' };
    if (args[0] === 'pip') {
      if (plan.warm === 'fail') return { code: 2, stdout: '', stderr: 'error: Failed to fetch: `http://user:secret@127.0.0.1:9/simple/omnigent/?token=abc`\n  Caused by: Connection refused (os error 111)\n' };
      if (plan.warm === 'timeout') return { code: null, error: 'TIMEOUT', stdout: '', stderr: '' };
      fs.mkdirSync(path.join(state, 'uv-cache'), { recursive: true });
      fs.writeFileSync(path.join(state, 'uv-cache', 'warm'), 'ok');
      return { code: 0, stdout: '', stderr: '' };
    }
    if (args[0] !== 'tool') return { code: 127, stdout: '', stderr: '' };
    const version = /omnigent==(\S+)$/.exec(args.at(-1))?.[1];
    const offline = options.env?.UV_OFFLINE === '1';
    if (plan.tool === 'fail-early' || (offline && !fs.existsSync(path.join(state, 'uv-cache', 'warm')))) {
      return { code: 1, stdout: '', stderr: offline ? UV_OFFLINE_COLD : UV_FAILURE };
    }
    const removeOld = () => {
      for (const name of ['omnigent', 'omni']) { try { fs.unlinkSync(launcher(state, name)); } catch { /* none */ } }
      fs.rmSync(toolDir(state), { recursive: true, force: true });
    };
    if (plan.tool === 'fail-after-removal') {
      removeOld();
      fs.mkdirSync(path.join(toolDir(state), 'bin'), { recursive: true });
      return { code: 1, stdout: '', stderr: UV_FAILURE };
    }
    if (plan.tool === 'hang') {
      removeOld();
      fs.mkdirSync(path.join(toolDir(state), 'bin'), { recursive: true });
      plan.onHang?.();
      return new Promise(() => {});
    }
    removeOld();
    if (plan.tool === 'broken-new') installEnv(state, version, { damaged: 'missing-core-distribution' });
    else installEnv(state, plan.tool === 'wrong-version' ? '0.99.0' : version);
    return { code: 0, stdout: '', stderr: '' };
  };
  return { run, calls };
}

/** The options installDependencies takes for a world at `state`; `over` replaces any of them. */
export function worldOptions(state, uv, over = {}) {
  return { stateDir: state, home: path.join(state, 'home'), env: { PATH: '/stand-in', SAFE: 'preserved' }, platform: 'linux', arch: 'x64',
    discover: discoverFrom(state), maintenance: guardFrom(state), run: uv.run,
    inUse: async () => ({ inUse: false, known: true }), diskLow: async () => false,
    // The stand-in copy has no Python to import with; tests/replace-uv.test.mjs runs the real check against the real uv.
    smoke: async () => ({ ok: true }), ...over };
}
