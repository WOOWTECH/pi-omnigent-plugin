// Helpers for the tests that run the real uv (tests/replace-uv.test.mjs) against the fake package index of
// tests/helpers/fake-index.mjs: the environment uv needs, a stand-in for the maintenance guard that reads the
// same file the real one needs, and a way to ask a copy which release it is.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommand } from '../../src/installer.mjs';

export const UV = process.env.PI_TEST_UV || '';
export const toolDir = state => path.join(state, 'uv', 'tools', 'omnigent');
export const asideDir = state => path.join(state, 'uv', 'tools', 'omnigent.aside');

// The folder of the Python 3.12 that `uv python find 3.12` found in unavailable(): the lab's PATH holds it
// (and the system folders), so that uv finds the same interpreter there without the test's whole PATH.
let pythonFolder = '';

/** Whether the plugin's discovery would find an Omnigent in this folder (an executable file called omnigent, as installer.mjs looks). */
export const holdsOmnigent = folder => {
  try { const file = path.join(folder, 'omnigent'); fs.accessSync(file, fs.constants.X_OK); return fs.statSync(file).isFile(); } catch { return false; }
};

/** The variables that point uv at the plugin's own folders and at the fake index, and nowhere else. */
export function uvEnv({ state, home, indexUrl, extra = {} }) {
  return {
    PATH: [path.dirname(UV), pythonFolder, '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(':'), HOME: home, LANG: 'C.UTF-8',
    UV_DEFAULT_INDEX: indexUrl, UV_NO_CONFIG: '1', UV_NO_PROGRESS: '1', UV_PYTHON_DOWNLOADS: 'never', NO_COLOR: '1',
    UV_HTTP_TIMEOUT: '20', UV_HTTP_RETRIES: '1', XDG_CACHE_HOME: path.join(home, 'xdg'),
    ...extra,
  };
}

/** The options for a direct uv call as the plugin's installer would make it (copy mode, its own folders). */
export function installerEnv(state, env) {
  return { ...env, UV_LINK_MODE: 'copy', UV_CACHE_DIR: path.join(state, 'uv-cache'), UV_TOOL_DIR: path.join(state, 'uv', 'tools'),
    UV_TOOL_BIN_DIR: path.join(state, 'bin'), UV_PYTHON_INSTALL_DIR: path.join(state, 'python') };
}

/** Whether uv answers, and whether it can find the Python 3.12 the plugin asks for (without downloading one). */
export async function unavailable() {
  if (!UV) return 'PI_TEST_UV is not set';
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-uv-probe-'));
  try {
    // The test's own PATH finds the Python (a CI runner keeps its 3.12 outside the system folders), but not in a folder that holds an
    // Omnigent: the lab's PATH gets the folder of what is found, and the plugin would then find that Omnigent in the lab, install
    // nothing and judge it with the lab's guard. The CI step puts the SDK's venv (its python and its omnigent) first on PATH, so
    // uv answered with the SDK's python and the test "with no Omnigent installed yet" had one.
    const search = (process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin').split(path.delimiter).filter(folder => folder && !holdsOmnigent(folder)).join(path.delimiter);
    const env = { PATH: search, HOME: scratch, UV_CACHE_DIR: path.join(scratch, 'cache'), UV_PYTHON_DOWNLOADS: 'never', UV_NO_CONFIG: '1' };
    const version = await runCommand(UV, ['--version'], { env, timeoutMs: 20_000 });
    if (version.code !== 0) return `PI_TEST_UV (${UV}) does not run`;
    const python = await runCommand(UV, ['python', 'find', '3.12'], { env, timeoutMs: 20_000 });
    if (python.code !== 0) return 'no Python 3.12 for uv to use (uv python find 3.12 fails; folders that hold an omnigent are left out of the search)';
    pythonFolder = path.dirname(python.stdout.trim().split('\n').at(-1) ?? '');
    return null;
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}
export async function uvVersion() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-uv-version-'));
  try {
    const result = await runCommand(UV, ['--version'], { env: { PATH: '/usr/bin:/bin', HOME: scratch, UV_CACHE_DIR: path.join(scratch, 'cache') }, timeoutMs: 20_000 });
    return /uv (\S+)/.exec(result.stdout)?.[1] ?? '';
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

/** The maintenance guard's input: a core distribution with a readable METADATA in the copy's site-packages. */
export const guardReal = state => async () => {
  try {
    for (const python of fs.readdirSync(path.join(toolDir(state), 'lib'))) {
      const site = path.join(toolDir(state), 'lib', python, 'site-packages');
      const core = fs.readdirSync(site).find(name => /^omnigent-.*\.dist-info$/.test(name));
      if (core) { fs.accessSync(path.join(site, core, 'METADATA'), fs.constants.R_OK); return { ok: true, state: 'verified' }; }
    }
  } catch { /* none */ }
  return { ok: false, reason: 'os-error-enoent' };
};

/** What `omnigent --version` of the plugin's launcher prints ("0.23.0"), or null when it does not run. */
export async function runningVersion(state, env) {
  const result = await runCommand(path.join(state, 'bin', 'omnigent'), ['--version'], { env, timeoutMs: 30_000 });
  return result.code === 0 ? /omnigent (\S+)/.exec(result.stdout)?.[1] ?? null : null;
}

/** The release the uv receipt of a tool folder asks for ("==0.23.0" -> "0.23.0"), or null. */
export function receiptVersion(directory) {
  try { return /specifier = "==([^"]+)"/.exec(fs.readFileSync(path.join(directory, 'uv-receipt.toml'), 'utf8'))?.[1] ?? null; } catch { return null; }
}
