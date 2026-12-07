// Exercises the actual Pi Web installation, not the plugin's dependency tree.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import path from 'node:path';

const root=path.resolve(process.argv[2] || '.');
const requireFromWeb=createRequire(path.join(root,'package.json'));
const {chromium}=requireFromWeb('playwright');
const browser=await chromium.launch({
  ...(process.env.PI_SECURITY_BROWSER ? {executablePath:process.env.PI_SECURITY_BROWSER} : {}),
  headless:true,args:['--no-sandbox','--disable-dev-shm-usage','--disable-background-networking'],
});
try {
  const page=await browser.newPage();
  await page.addScriptTag({path:path.join(root,'node_modules/dompurify/dist/purify.min.js')});
  const result=await page.evaluate(()=>{
    const inputs=[
      '<form><div>{</form><form>{probe}</form>}',
      '<b><i>}<x></x>}{</i>{probe}</b>}',
    ];
    const reparsed=inputs.map(input=>{
      const container=document.createElement('div');
      container.innerHTML=window.DOMPurify.sanitize(input,{SAFE_FOR_TEMPLATES:true});
      return container.textContent;
    });
    return {version:window.DOMPurify.version,reparsed,
      safe:window.DOMPurify.sanitize('<b>Pi</b><img src=x onerror=alert(1)>')};
  });
  for(const text of result.reparsed)assert.doesNotMatch(text,/\{\{|\}\}/,'template expression reappeared after HTML reparse');
  assert.match(result.safe,/<b>Pi<\/b>/);
  assert.doesNotMatch(result.safe,/onerror/i);
  console.log(JSON.stringify({passed:true,dompurifyVersion:result.version,regressions:result.reparsed.length}));
} finally { await browser.close(); }
