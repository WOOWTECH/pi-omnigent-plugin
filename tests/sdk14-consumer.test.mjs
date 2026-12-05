import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {loadPiSdk,packageLifecycle} from '../src/web.mjs';

test('Pi Web SDK 1.4 reads the Omnigent package lifecycle with the secured dependency graph', async t => {
  const web=process.env.PI_OMNIGENT_TEST_WEB;
  if(!web){t.skip('Set PI_OMNIGENT_TEST_WEB to the installed Pi Web fixture');return;}
  const manifest=JSON.parse(fs.readFileSync(path.join(web,'node_modules/@earendil-works/pi-coding-agent/package.json')));
  assert.equal(manifest.version,'1.4.0');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'omni-sdk14-'));
  t.after(()=>fs.rmSync(home,{recursive:true,force:true}));
  const agentDir=path.join(home,'agent'),pkg=path.join(home,'plugin');
  fs.mkdirSync(pkg);
  fs.writeFileSync(path.join(pkg,'package.json'),JSON.stringify({name:'@woowtech/pi-omnigent-plugin',version:'0.3.44-antigravity.0'}));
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
