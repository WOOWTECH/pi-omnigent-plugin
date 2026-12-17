import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuredDataDir, inspectDataDir, locations } from '../src/common.mjs';

function scratch(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pi-omnigent-datadir-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

// Omnigent 0.23.0 refuses to keep native conversations below a symlinked, foreign or non-directory
// data directory. The host therefore must be given the directory itself, never a link to it.

test('a real directory is used as it is; a missing one is left for Omnigent to create', t => {
  const root = scratch(t), real = path.join(root, 'data');
  fs.mkdirSync(real);
  assert.deepEqual(inspectDataDir(real), { state: 'ok', configured: real, path: real, linked: false });
  const missing = path.join(root, 'later');
  assert.deepEqual(inspectDataDir(missing), { state: 'missing', configured: missing, path: missing, linked: false });
});

test('a link to a directory is replaced by the directory it points at, at any depth', t => {
  const root = scratch(t), real = path.join(root, 'real'), middle = path.join(root, 'middle'), link = path.join(root, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, middle);
  fs.symlinkSync(middle, link);
  assert.deepEqual(inspectDataDir(link), { state: 'ok', configured: link, path: real, linked: true });
});

test('a dangling link, a file, a link to a file and an unreadable path cannot work and keep the configured path', t => {
  const root = scratch(t);
  const file = path.join(root, 'file');
  fs.writeFileSync(file, 'x');
  fs.symlinkSync(path.join(root, 'gone'), path.join(root, 'dangling'));
  fs.symlinkSync(file, path.join(root, 'to-file'));
  const cases = [['dangling', 'dangling-link', true], ['file', 'not-directory', false], ['to-file', 'not-directory', true], [path.join('file', 'below'), 'unreadable', false]];
  for (const [name, reason, linked] of cases) {
    const configured = path.join(root, name);
    assert.deepEqual(inspectDataDir(configured), { state: 'unsafe', configured, path: configured, linked, reason }, name);
  }
});

test('a directory owned by another user is unsafe, not silently redirected', t => {
  const root = scratch(t), real = path.join(root, 'data');
  fs.mkdirSync(real);
  const original = process.getuid;
  process.getuid = () => original.call(process) + 1;
  t.after(() => { process.getuid = original; });
  assert.deepEqual(inspectDataDir(real), { state: 'unsafe', configured: real, path: real, linked: false, reason: 'foreign-owner' });
});

test('the data directory is OMNIGENT_DATA_DIR, else the config home, else ~/.omnigent', t => {
  const root = scratch(t);
  assert.equal(configuredDataDir({ HOME: root, OMNIGENT_DATA_DIR: '/a', OMNIGENT_CONFIG_HOME: '/b' }), '/a');
  assert.equal(configuredDataDir({ HOME: root, OMNIGENT_CONFIG_HOME: '/b' }), '/b');
  assert.equal(configuredDataDir({ HOME: root }), path.join(root, '.omnigent'));
});

test('locations() hands the host the real directory and leaves the config home as configured', t => {
  const root = scratch(t), real = path.join(root, 'real'), link = path.join(root, 'link');
  fs.mkdirSync(real);
  fs.symlinkSync(real, link);
  const viaData = locations({ HOME: root, OMNIGENT_DATA_DIR: link, OMNIGENT_CONFIG_HOME: path.join(root, 'config') });
  assert.equal(viaData.omniDataDir, real);
  assert.equal(viaData.omniDir, path.join(root, 'config'));
  // The common cluster layout: ~/.omnigent is a link, while the environment names the real directory.
  const home = path.join(root, 'home');
  fs.mkdirSync(home);
  fs.symlinkSync(real, path.join(home, '.omnigent'));
  assert.equal(locations({ HOME: home }).omniDataDir, real);
  assert.equal(locations({ HOME: home }).omniDir, path.join(home, '.omnigent'));
  // A path that cannot work is passed through unchanged; the doctor and the adapter report it.
  const dangling = path.join(root, 'dangling');
  fs.symlinkSync(path.join(root, 'gone'), dangling);
  assert.equal(locations({ HOME: root, OMNIGENT_DATA_DIR: dangling }).omniDataDir, dangling);
});
