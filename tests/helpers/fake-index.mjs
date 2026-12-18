// A package index for tests that run the real uv without a network: wheels built here and served
// over HTTP on the loopback interface (PEP 503 pages with PEP 658 metadata). Nothing is downloaded
// and nothing leaves the machine; the index can fail, stall or disappear on demand, which is how the
// replacement of the plugin's own Omnigent is tested against what uv really does.
import http from 'node:http';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { SMOKE_MODULES } from '../../src/smoke.mjs';

const DOS_DATE = 0x21; // 1980-01-01

function zip(entries) {
  const locals = [], centrals = [];
  let offset = 0;
  for (const { name, data, mode = 0o100644 } of entries) {
    const label = Buffer.from(name), crc = zlib.crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(DOS_DATE, 12);
    local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18); local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(label.length, 26);
    locals.push(local, label, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(0x031e, 4); central.writeUInt16LE(20, 6); central.writeUInt16LE(DOS_DATE, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(data.length, 20); central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(label.length, 28); central.writeUInt32LE((mode << 16) >>> 0, 38); central.writeUInt32LE(offset, 42);
    centrals.push(central, label);
    offset += 30 + label.length + data.length;
  }
  const directory = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

const digest = data => crypto.createHash('sha256').update(data).digest();

/**
 * A pure-Python wheel. `files` are extra module files ({ 'pkg/mod.py': text }); `scripts` are
 * console scripts ({ omnigent: 'omnigent.cli:main' }); `padding` adds an incompressible data file
 * so that a download takes long enough to be interrupted.
 */
export function buildWheel({ name, version, requires = [], files = {}, scripts = {}, padding = 0 }) {
  const dist = `${name}-${version}.dist-info`;
  const metadata = Buffer.from(['Metadata-Version: 2.1', `Name: ${name}`, `Version: ${version}`,
    ...requires.map(item => `Requires-Dist: ${item}`), ''].join('\n'));
  const entries = Object.entries(files).map(([file, text]) => ({ name: file, data: Buffer.from(text) }));
  if (padding) entries.push({ name: `${name}/padding.bin`, data: crypto.randomBytes(padding) });
  entries.push({ name: `${dist}/METADATA`, data: metadata },
    { name: `${dist}/WHEEL`, data: Buffer.from('Wheel-Version: 1.0\nGenerator: fake-index\nRoot-Is-Purelib: true\nTag: py3-none-any\n') });
  if (Object.keys(scripts).length) {
    entries.push({ name: `${dist}/entry_points.txt`, data: Buffer.from(`[console_scripts]\n${Object.entries(scripts).map(([key, target]) => `${key} = ${target}`).join('\n')}\n`) });
  }
  const record = entries.map(({ name: file, data }) => `${file},sha256=${digest(data).toString('base64url')},${data.length}`);
  record.push(`${dist}/RECORD,,`);
  entries.push({ name: `${dist}/RECORD`, data: Buffer.from(`${record.join('\n')}\n`) });
  const bytes = zip(entries);
  return { name, version, filename: `${name}-${version}-py3-none-any.whl`, bytes, metadata,
    sha256: digest(bytes).toString('hex'), metadataSha256: digest(metadata).toString('hex') };
}

/**
 * One stub file per module the replacement's import check asks for (src/smoke.mjs), with the package files above
 * them, so that the real check passes against the fake Omnigent. `broken` ({ module, imports }) makes one of them
 * import a package that is not installed, which is how a wheel set that resolved to an incomplete environment looks.
 */
function stubModules({ except = [], broken = null } = {}) {
  const files = {};
  for (const name of SMOKE_MODULES) {
    if (except.includes(name)) continue;
    const parts = name.split('.');
    for (let depth = 1; depth < parts.length; depth++) {
      const init = `${parts.slice(0, depth).join('/')}/__init__.py`;
      if (init !== 'omnigent/__init__.py' && !(init in files)) files[init] = '';
    }
    files[`${parts.join('/')}.py`] = broken?.module === name ? `import ${broken.imports}\n` : 'STUB = True\n';
  }
  return files;
}

/** The fake Omnigent: one module that answers --version and `host`, one dependency it imports, and the stub modules the import check needs. */
export function fakeOmnigent(version, { padding = 0, broken = null } = {}) {
  return [
    buildWheel({ name: 'fakedep', version: '1.0.0', files: { 'fakedep/__init__.py': 'VALUE = 1\n' } }),
    buildWheel({ name: 'omnigent', version, requires: ['fakedep==1.0.0'], padding,
      files: {
        ...stubModules({ except: ['omnigent.cli'], broken }),
        'omnigent/__init__.py': `__version__ = "${version}"\n`,
        'omnigent/cli.py': [
          'import sys, time',
          'import fakedep',
          `VERSION = "${version}"`,
          'def main():',
          '    arguments = sys.argv[1:]',
          '    if arguments[:1] == ["--version"]:',
          '        print("omnigent " + VERSION)',
          '        return 0',
          '    if arguments[:1] == ["host"]:',
          '        while True:',
          '            time.sleep(1)',
          '    print("fake omnigent " + VERSION)',
          '    return 0',
          ''].join('\n'),
      },
      scripts: { omnigent: 'omnigent.cli:main', omni: 'omnigent.cli:main' } }),
  ];
}

/** Pins in the form `pip install --require-hashes` and the kit's lock use. */
export function lockText(wheels) {
  return `${wheels.map(item => `${item.name}==${item.version} \\\n    --hash=sha256:${item.sha256}`).join('\n')}\n`;
}

const normalized = name => name.toLowerCase().replace(/[-_.]+/g, '-');

/**
 * Serves wheels. `index.requests` lists every request ("GET /files/x.whl"); `index.failing` is a set of
 * file names that answer 404 (after the page that names them was served, which is how a wheel
 * disappears after resolution); `index.holding` names a wheel whose download stalls after its first
 * bytes until `index.release()`; `stop()` takes the whole index offline.
 */
export async function startIndex(wheels = []) {
  const byName = new Map(), byFile = new Map();
  const add = items => { for (const item of items) { const key = normalized(item.name); byName.set(key, [...(byName.get(key) ?? []), item]); byFile.set(item.filename, item); } };
  add(wheels);
  const index = { requests: [], failing: new Set(), holding: null, held: null, add };
  let releaseHold;
  index.release = () => { releaseHold?.(); releaseHold = null; index.holding = null; };
  const sockets = new Set();
  const server = http.createServer((request, response) => {
    index.requests.push(`${request.method} ${request.url.split('?')[0]}`);
    const url = new URL(request.url, 'http://127.0.0.1');
    const base = `http://127.0.0.1:${server.address().port}`;
    const page = /^\/simple\/([^/]+)\/?$/.exec(url.pathname);
    if (page) {
      const found = byName.get(normalized(decodeURIComponent(page[1])));
      if (!found) { response.writeHead(404).end(); return; }
      const links = found.map(item => `<a href="${base}/files/${item.filename}#sha256=${item.sha256}" data-core-metadata="sha256=${item.metadataSha256}" data-dist-info-metadata="sha256=${item.metadataSha256}">${item.filename}</a>`);
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(`<!DOCTYPE html><html><body>${links.join('<br/>')}</body></html>`);
      return;
    }
    const file = /^\/files\/([^/]+?)(\.metadata)?$/.exec(url.pathname);
    const item = file && byFile.get(file[1]);
    if (!item || (!file[2] && index.failing.has(item.filename))) { response.writeHead(404).end('gone'); return; }
    if (file[2]) { response.writeHead(200, { 'content-type': 'binary/octet-stream' }).end(item.metadata); return; }
    if (index.holding === item.filename) {
      const half = Math.floor(item.bytes.length / 2);
      response.writeHead(200, { 'content-type': 'binary/octet-stream', 'content-length': item.bytes.length });
      response.write(item.bytes.subarray(0, half));
      index.held?.(item.filename);
      new Promise(resolve => { releaseHold = resolve; }).then(() => response.end(item.bytes.subarray(half)));
      return;
    }
    response.writeHead(200, { 'content-type': 'binary/octet-stream', 'content-length': item.bytes.length }).end(item.bytes);
  });
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  index.port = server.address().port;
  index.url = `http://127.0.0.1:${index.port}/simple/`;
  index.stop = async () => {
    index.release();
    for (const socket of sockets) socket.destroy();
    await new Promise(resolve => server.close(resolve));
  };
  return index;
}
