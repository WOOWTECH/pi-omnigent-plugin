import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { installUi, PI_WEB_BASE, PI_WEB_REPOSITORY, PI_WEB_VERSION } from '../bin/install-ui.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const sha = data => createHash('sha256').update(data).digest('hex');
const shipped = JSON.parse(fs.readFileSync(path.join(root, 'integrations/pi-web/combined.adapter-meta.json'), 'utf8'));

// Keep an exact, listed set for the Antigravity candidate. Agent Connect 0.1.35-antigravity.0 is the first with a Pi Web
// 0.26.1 host patch. 0.1.33/0.1.34-antigravity.0 carry the 0.25.0 host patch and every earlier package a 0.10.0 patch, so
// none of them is compatible; the pair rolls back together (Omnigent 0.3.52-antigravity.0 with Agent Connect
// 0.1.34-antigravity.0, both on Pi Web 0.25.0).
test('the combined adapter pins exactly Agent Connect 0.1.35-antigravity.0 on Pi Web 0.26.1 and accepts no other version', () => {
  assert.equal(shipped.baseCommit, '5e5d582f24409adcbe4f81cdb22e485f3bc66696');
  assert.equal(shipped.piWebVersion, '0.26.1');
  assert.equal(shipped.paseo.packageName, '@woowtech/pi-paseo');
  assert.match(shipped.paseo.adapterPatchSha256, /^[a-f0-9]{64}$/);
  assert.notEqual(shipped.paseo.adapterPatchSha256, 'f8149bcee246c1143b6d57231d437cbb8a697cef87a1fb45d46d437283e5f623', 'the 0.10.0 host patch of Agent Connect 0.1.31/0.1.32');
  assert.notEqual(shipped.paseo.adapterPatchSha256, '32bc3ffda800cc1d92590e128f0f80591cad3ab7036b0eb30e1a2c9d5f63a982', 'the 0.25.0 host patch of Agent Connect 0.1.33/0.1.34');
  assert.equal(shipped.paseo.adapterPatchSha256, '42a9327ab30d41dda45a12729d835539de45c4f6e508cc854dbcfbf1a1e6e122', 'the 0.26.1 host patch of 0.1.35-antigravity.0');
  assert.equal(shipped.paseo.packageVersion, '0.1.35-antigravity.0');
  assert.equal(shipped.omnigent.packageVersion, '0.3.53-antigravity.0');
  assert.deepEqual(shipped.paseo.compatiblePackageVersions, []);
  assert.equal(shipped.paseo.compatibleAdapters, undefined);
});

// The real installer gate with the shipped plugin files and manifest. Only the
// Paseo digest is swapped for a stand-in patch, since the Paseo package is not
// part of this repository; CI's combined-ui job checks the real Paseo bytes.
function packageWithPaseo(t, version) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omni-combined-meta-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const pkg = path.join(home, 'plugin'), paseo = path.join(home, 'paseo');
  fs.mkdirSync(path.join(pkg, 'integrations'), { recursive: true });
  fs.cpSync(path.join(root, 'integrations/pi-web'), path.join(pkg, 'integrations/pi-web'), { recursive: true });
  fs.copyFileSync(path.join(root, 'package.json'), path.join(pkg, 'package.json'));
  const stand = 'stand-in Paseo contribution\n';
  fs.writeFileSync(path.join(pkg, 'integrations/pi-web/combined.adapter-meta.json'),
    JSON.stringify({ ...shipped, paseo: { ...shipped.paseo, adapterPatchSha256: sha(stand) } }));
  fs.mkdirSync(path.join(paseo, 'host'), { recursive: true });
  fs.writeFileSync(path.join(paseo, 'package.json'), JSON.stringify({ name: '@woowtech/pi-paseo', version }));
  fs.writeFileSync(path.join(paseo, 'host/adapter.patch'), stand);
  fs.writeFileSync(path.join(paseo, 'host/adapter-meta.json'), JSON.stringify({ schemaVersion: 1, repository: PI_WEB_REPOSITORY,
    baseCommit: PI_WEB_BASE, piWebVersion: PI_WEB_VERSION, patchSha256: sha(stand) }));
  const passed = Object.assign(new Error('gate passed'), { code: 'GATE_PASSED' });
  // An empty PATH of its own and no explicit launcher: installUi merges process.env, and a Pi Web on the host's PATH
  // that already serves Settings → Omnigent (a developer host) would end the call before the manifest gate.
  const bin = path.join(home, 'bin');
  fs.mkdirSync(bin);
  return installUi({ home, packageRoot: pkg, overlayPackageRoot: paseo, sharedHostPath: path.join(home, 'absent/host.json'),
    env: { HOME: home, PI_CODING_AGENT_DIR: path.join(home, 'agent'), PATH: bin, PI_OMNIGENT_UI_NATIVE_WEB: '' },
    // The first build command proves the manifest was accepted; nothing is built.
    run: async () => { throw passed; } });
}

for (const version of ['0.1.35-antigravity.0']) test(`the installer accepts Paseo ${version} with the shipped manifest`, async t => {
  await assert.rejects(packageWithPaseo(t, version), { code: 'GATE_PASSED' });
});

for (const version of ['0.1.13', '0.1.14', '0.1.15', '0.1.16', '0.1.17', '0.1.18', '0.1.19', '0.1.20', '0.1.21', '0.1.22', '0.1.23', '0.1.24', '0.1.25', '0.1.26', '0.1.27-rc.1', '0.1.27-rc.2', '0.1.27-rc.3', '0.1.27-rc.4', '0.1.27-rc.5', '0.1.27-rc.6', '0.1.27', '0.1.28', '0.1.29', '0.1.29-antigravity.0', '0.1.30-antigravity.0', '0.1.31-antigravity.0', '0.1.30', '0.1.32', '0.1.32-antigravity.0', '0.1.33', '0.1.33-antigravity.0', '0.1.34', '0.1.34-antigravity.0', '0.1.35', '0.1.36-antigravity.0']) test(`the installer refuses a runtime outside the exact combined candidate ${version} even with matching patch bytes`, async t => {
  await assert.rejects(packageWithPaseo(t, version), { code: 'COMBINED_ADAPTER_MISMATCH' });
});
