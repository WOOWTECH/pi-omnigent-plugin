import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {loadPiSdk,packageLifecycle} from '../src/web.mjs';

const web = process.env.PI_OMNIGENT_TEST_WEB;
const sdkName = '@earendil-works/pi-coding-agent';

test(`${web ? 'Pi Web' : 'The plugin development install'} and its Pi SDK load semver 7.8.6`, () => {
  const root = fs.realpathSync(web || path.resolve(import.meta.dirname, '..'));
  const fromRoot = createRequire(path.join(root, 'package.json'));
  const fromSdk = createRequire(path.join(root, 'node_modules', sdkName, 'package.json'));
  assert.equal(fromSdk('./package.json').name, sdkName);
  assert.equal(fromRoot.resolve('semver/package.json'), path.join(root, 'node_modules/semver/package.json'));

  // Pi SDK 1.11.0 declared 7.8.5 and 1.12.0 declares 7.8.6. A stale nested copy can shadow the root override.
  for (const load of [fromRoot, fromSdk]) {
    assert.equal(load('semver/package.json').version, '7.8.6', load.resolve('semver'));
    assert.equal(load('semver').valid('1.2.3-rc.1'), '1.2.3-rc.1');
  }
  assert.equal(fromSdk.resolve('semver'), fromRoot.resolve('semver'));
  const project = fromRoot('./package.json');
  assert.equal(project.overrides[sdkName].semver, '7.8.6');
  if (web) assert.equal(project.dependencies.semver, '7.8.6');
});

// The audit of 2026-12-22 (high: es-toolkit < 1.53.1, parse5 < 8.1.1 through hast-util-raw <= 9.1.1 and
// hast-util-from-html <= 2.0.3, mammoth <= 1.12.2) and the Pi Web 0.25.0 baseline (high: dompurify < 3.5.1).
// Both adapters pin the fixed releases; the installed copies are what the browser bundle gets, so they are read from the
// installed tree, from where their dependents resolve them. Pi Web 0.25.0 depends on parse5 directly, so the adapters pin
// that dependency to 8.1.1 and override every copy to it ("$parse5"); its mammoth (1.13.x) is already past the fix.
test('Pi Web installs the audited es-toolkit, parse5, hast-util-raw, hast-util-from-html, dompurify and mammoth', t => {
  if (!web) { t.skip('Set PI_OMNIGENT_TEST_WEB to the installed Pi Web fixture'); return; }
  const root = fs.realpathSync(web);
  const project = createRequire(path.join(root, 'package.json'))('./package.json');
  const expected = { 'es-toolkit': '1.53.1', 'hast-util-raw': '9.2.2', 'hast-util-from-html': '2.1.0', dompurify: '3.5.1' };
  for (const [name, version] of Object.entries(expected)) assert.equal(project.overrides[name], version, name);
  assert.equal(project.dependencies.parse5, '8.1.1');
  assert.equal(project.overrides.parse5, '$parse5');
  // Node's own lookup from the dependent's folder upwards (these ESM packages do not export ./package.json).
  const version = (from, name) => {
    for (let dir = path.join(root, 'node_modules', from); dir.startsWith(root); dir = path.dirname(dir)) {
      const file = path.join(dir, 'node_modules', name, 'package.json');
      if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file)).version;
    }
    assert.fail(`${name} is not installed for ${from}`);
  };
  assert.equal(version('mermaid', 'es-toolkit'), '1.53.1');
  assert.equal(version('mermaid', 'dompurify'), '3.5.1');
  assert.equal(version('rehype-raw', 'hast-util-raw'), '9.2.2');
  assert.equal(version('hast-util-raw', 'parse5'), '8.1.1');
  assert.equal(version('hast-util-from-html-isomorphic', 'hast-util-from-html'), '2.1.0');
  assert.equal(version('hast-util-from-html', 'parse5'), '8.1.1');
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, 'node_modules/parse5/package.json'))).version, '8.1.1');
  const mammoth = JSON.parse(fs.readFileSync(path.join(root, 'node_modules/mammoth/package.json'))).version;
  const semver = createRequire(path.join(root, 'package.json'))('semver');
  assert.ok(semver.gte(mammoth, '1.12.3'), `mammoth ${mammoth} is older than the fixed 1.12.3`);
});

test('Pi Web SDK 1.12 reads the Omnigent package lifecycle with the secured dependency graph', async t => {
  if(!web){t.skip('Set PI_OMNIGENT_TEST_WEB to the installed Pi Web fixture');return;}
  const manifest=JSON.parse(fs.readFileSync(path.join(web,'node_modules/@earendil-works/pi-coding-agent/package.json')));
  assert.equal(manifest.version,'1.12.0');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'omni-sdk14-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const agentDir=path.join(home,'agent'),pkg=path.join(home,'plugin');
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({name:'@woowtech/pi-omnigent-plugin',version:'0.3.53-antigravity.0'}));
  const loc={home,agentDir,root:pkg};
  const env={HOME:home,PI_OMNIGENT_SDK_ROOT:web};
  const sdk=await loadPiSdk({loc,env});
  const settings=sdk.SettingsManager.create(home,agentDir,{projectTrusted:false});
  settings.setPackages([pkg]);await settings.flush();
  const result=await packageLifecycle({loc,env,cwd:home});
  assert.equal(result.registered,true);
  assert.equal(result.active,true);
  assert.equal(result.reason,'native-plugin-enabled');
});
