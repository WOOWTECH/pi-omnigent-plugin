// The owner asked for no Omnigent hint on the home page "Get started". Omnigent stays in Settings › Omnigent.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const root = path.resolve(import.meta.dirname, '..');
const added = file => fs.readFileSync(path.join(root, 'integrations/pi-web', file), 'utf8')
  .split('\n').filter(line => line.startsWith('+') && !line.startsWith('+++'));

for (const file of ['adapter.patch', 'combined.adapter.patch']) {
  test(`${file} adds no Omnigent hint to the home page "Get started"`, () => {
    const lines = added(file);
    assert.deepEqual(lines.filter(line => /get-started-omnigent|get-started-note|omnigent\.getStarted/.test(line)
      && !/locator\('#get-started-omnigent, \.get-started-note'\)/.test(line)), []);
    // The Settings › Omnigent tab itself is kept.
    assert.ok(lines.some(line => line.includes('"settings.omnigent"') || line.includes("'omnigent'") || line.includes('"omnigent"')), 'the Omnigent settings section is still added');
  });
}

test('the fresh-install browser test asserts the hint is gone', () => {
  const lines = added('combined.adapter.patch').join('\n');
  assert.match(lines, /the first screen has no Omnigent hint element/);
  assert.match(lines, /the first screen does not mention Omnigent/);
});
