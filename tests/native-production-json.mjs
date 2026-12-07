// Exercise the real production sessions endpoint with private synthetic data.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { gunzipSync } from 'node:zlib';

const root = path.resolve(process.argv[2] || '.');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'omnigent-native-http-'));
const agent = path.join(home, 'agent');
const project = path.join(agent, 'sessions', 'project');
fs.mkdirSync(project, { recursive: true, mode: 0o700 });
for (let i = 0; i < 24; i++) {
  const id = `fixture-${i}`;
  const header = { type: 'session', version: 3, id, timestamp: '2026-01-01T00:00:00.000Z', cwd: home };
  const entry = { type: 'message', id: 'u1', parentId: null, timestamp: header.timestamp,
    message: { role: 'user', content: `synthetic ${id} ${'sample '.repeat(30)}` } };
  fs.writeFileSync(path.join(project, `2026-01-01T00-00-00-000Z_${id}.jsonl`), `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`);
}
const listener = net.createServer();
await new Promise((resolve, reject) => listener.once('error', reject).listen(0, '127.0.0.1', resolve));
const port = listener.address().port;
await new Promise(resolve => listener.close(resolve));
const child = spawn(process.execPath, [path.join(root, 'node_modules/next/dist/bin/next'), 'start', '-H', '127.0.0.1', '-p', String(port)], {
  cwd: root, env: { PATH: process.env.PATH, HOME: home, TMPDIR: home,
    XDG_CONFIG_HOME: path.join(home, '.config'), XDG_CACHE_HOME: path.join(home, '.cache'),
    PI_CODING_AGENT_DIR: agent, PI_AGENT_DATA_DIR: agent, NEXT_TELEMETRY_DISABLED: '1', NODE_ENV: 'production' },
  stdio: ['ignore', 'ignore', 'pipe'],
});
let stderr = '';
child.stderr.on('data', chunk => { stderr = (stderr + chunk).slice(-4000); });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function request(encoding) {
  return await new Promise((resolve, reject) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/api/sessions', headers: { 'accept-encoding': encoding } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('HTTP timeout')));
    req.on('error', reject);
  });
}
try {
  let identity;
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`Next exited: ${child.exitCode}; ${stderr}`);
    try { identity = await request('identity'); break; } catch { await delay(100); }
  }
  assert.ok(identity, `Next failed to start: ${stderr}`);
  assert.equal(identity.status, 200);
  assert.equal(identity.headers['content-encoding'], undefined);
  const expected = JSON.parse(identity.body.toString());
  assert.equal(expected.sessions.length, 24);
  assert.ok(identity.body.length > 1024, 'fixture must exercise large-response compression');
  const gzip = await request('gzip');
  assert.equal(gzip.status, 200);
  assert.equal(gzip.headers['content-encoding'], 'gzip');
  assert.deepEqual(JSON.parse(gunzipSync(gzip.body).toString()), expected);
  const decoded = await fetch(`http://127.0.0.1:${port}/api/sessions`, { headers: { 'accept-encoding': 'gzip' } });
  assert.equal(decoded.status, 200);
  assert.deepEqual(await decoded.json(), expected);
  console.log('Native production sessions: identity, gzip wire body and fetch JSON passed');
} finally {
  const exited = child.exitCode !== null ? Promise.resolve() : new Promise(resolve => child.once('exit', resolve));
  if (child.exitCode === null) child.kill('SIGTERM');
  if (!await Promise.race([exited.then(() => true), delay(3000).then(() => false)])) {
    child.kill('SIGKILL');
    await exited;
  }
  fs.rmSync(home, { recursive: true, force: true });
}
