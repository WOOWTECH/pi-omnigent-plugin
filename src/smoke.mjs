import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { MAINTENANCE_CORE_VERSION } from './maintenance.mjs';

/**
 * Does the new Omnigent start? The maintenance guard reads files and `--version` reads one line; neither
 * imports what a host needs. A wheel set that resolved to an incomplete environment (a dependency that has no
 * wheel for this machine, a package that failed to unpack) passes both and fails when the first conversation
 * starts. So before a replacement is accepted, the new interpreter imports the modules `omnigent host` runs,
 * the runner it starts for every conversation, and everything the plugin's own helper (src/omnigent.py)
 * imports from the SDK. Importing starts no server and opens no network connection; it is a few seconds.
 */
export const SMOKE_MODULES = Object.freeze([
  'omnigent.cli', // the console script's entry point (omnigent.cli:main)
  'omnigent.host.connect', 'omnigent.host.daemon_lifecycle', 'omnigent.host.local_server', 'omnigent.host.runner_zygote', 'omnigent.host.frames', // `omnigent host`
  'omnigent.runtime.harnesses._runner', 'omnigent.runtime.harnesses.process_manager', // the runner the host starts for a conversation
  'omnigent.cli_auth', 'omnigent.onboarding.provider_config', 'omnigent.models.model_fallbacks', 'omnigent.inner.codex_executor', // imported by src/omnigent.py
  'omnigent.harnesses.claude_native.bridge',
]);

// What the interpreter runs: import each module named on the command line, stop at the first that fails, say
// which in one JSON line. Only the exception's class and, for a missing module, its name are reported.
const CODE = [
  'import importlib, json, sys',
  'for name in sys.argv[1:]:',
  '    try:',
  '        importlib.import_module(name)',
  '    except (Exception, SystemExit) as error:',
  "        print(json.dumps({'ok': False, 'module': name, 'error': type(error).__name__,",
  "                          'missing': error.name if isinstance(error, ImportError) and isinstance(error.name, str) else None}))",
  '        sys.exit(1)',
  "print(json.dumps({'ok': True, 'modules': len(sys.argv) - 1}))",
].join('\n');

const MODULE = /^[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*){0,8}$/;
const CLASS = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;

/** The modules to import for a release: the full list for the core this plugin audited, only the entry point for any other. */
export function smokeModules(version) {
  return String(version ?? '').split(/[^0-9.]/)[0] === MAINTENANCE_CORE_VERSION ? SMOKE_MODULES : ['omnigent.cli'];
}

/**
 * Import the modules of `entry` (a discovered omnigent: { python, version }) with its own interpreter, isolated
 * (-I -B), and a throwaway home, config and data directory under the plugin's work folder so that nothing of the
 * person's own configuration is read or written. { ok: true }, or { ok: false, detail } with a short sentence
 * built from the module and the exception's class, never from the interpreter's output.
 */
export async function smokeImport(entry, { stateDir, env, run, timeoutMs = 120_000 } = {}) {
  if (!path.isAbsolute(entry?.python || '') || typeof run !== 'function') return { ok: false, detail: 'the import check could not be started' };
  const scratch = path.join(stateDir, 'replace', `warm-smoke-${process.pid}-${randomBytes(4).toString('hex')}`);
  try { fs.mkdirSync(scratch, { recursive: true, mode: 0o700 }); }
  catch { return { ok: false, detail: 'the import check could not be started' }; }
  try {
    let answer;
    try {
      answer = await run(entry.python, ['-I', '-B', '-c', CODE, ...smokeModules(entry.version)],
        { env: { ...env, HOME: scratch, OMNIGENT_CONFIG_HOME: scratch, OMNIGENT_DATA_DIR: scratch }, cwd: scratch, timeoutMs });
    } catch { return { ok: false, detail: 'the import check could not be run' }; }
    if (answer?.error === 'TIMEOUT' || answer?.signal) return { ok: false, detail: 'the import check did not finish' };
    let report = null;
    try { report = JSON.parse(String(answer?.stdout ?? '').trim().split('\n').at(-1)); } catch { /* no report */ }
    if (answer?.code === 0 && report?.ok === true) return { ok: true };
    if (report?.ok === false && MODULE.test(report.module ?? '') && CLASS.test(report.error ?? '')) {
      const missing = typeof report.missing === 'string' && MODULE.test(report.missing) ? `: ${report.missing}` : '';
      return { ok: false, detail: `${report.module} cannot be imported (${report.error}${missing})` };
    }
    return { ok: false, detail: 'the import check failed' };
  } finally { try { fs.rmSync(scratch, { recursive: true, force: true }); } catch { /* the next recovery sweeps it */ } }
}
