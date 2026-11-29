'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createApp } = require('../server');

const APK = Buffer.from('PK-fake-apk-content');

async function start(github) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rt-upd-'));
  const server = createApp({ dataDir, webDir: path.join(__dirname, '..', 'web'), brouterUrl: 'http://127.0.0.1:1', seedExamples: false, github });
  await new Promise((r) => server.listen(0, r));
  return { server, dataDir, base: `http://127.0.0.1:${server.address().port}` };
}

test('ohne Token: App-Update nicht eingerichtet', async () => {
  const { server, base } = await start({});
  const r = await (await fetch(`${base}/api/app/latest`)).json();
  assert.deepEqual(r, { configured: false });
  assert.equal((await fetch(`${base}/api/app/apk`)).status, 404);
  server.close();
});

test('mit Token: Version aus GitHub, APK wird geholt und zwischengespeichert', async () => {
  let downloads = 0;
  const gh = http.createServer((req, res) => {
    assert.equal(req.headers.authorization, 'Bearer tok');
    if (req.url === '/repos/o/r/releases/latest') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ tag_name: 'build-42', name: 'Velora Build 42', published_at: '2026-11-29T12:00:00Z', assets: [{ id: 7, name: 'velora.apk', size: APK.length }] }));
    }
    if (req.url === '/repos/o/r/releases/assets/7') {
      downloads++;
      res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      return res.end(APK);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => gh.listen(0, r));
  const { server, base, dataDir } = await start({ token: 'tok', repo: 'o/r', api: `http://127.0.0.1:${gh.address().port}` });
  const info = await (await fetch(`${base}/api/app/latest`)).json();
  assert.equal(info.build, 42);
  assert.equal(info.size, APK.length);
  for (let i = 0; i < 2; i++) {
    const res = await fetch(`${base}/api/app/apk`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-length'), String(APK.length));
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), APK);
  }
  assert.equal(downloads, 1);
  assert.ok(fs.existsSync(path.join(dataDir, 'app', 'velora-42.apk')));
  server.close(); gh.close();
});
