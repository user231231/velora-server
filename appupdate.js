'use strict';
// App-Update: Der Server holt die neueste Velora-APK aus den GitHub-Releases (privates Repo, Token nur hier)
// und reicht Version und Datei an die App weiter.
const fs = require('node:fs');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { Readable } = require('node:stream');

const CACHE_MS = 5 * 60 * 1000;

function createUpdater({ dataDir, token, repo, api = 'https://api.github.com', fetchImpl = fetch }) {
  const dir = path.join(dataDir, 'app');
  let cache = null; // { at, info }

  const headers = (accept) => ({
    Authorization: `Bearer ${token}`,
    Accept: accept,
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'velora-server',
  });

  // Neuestes Release mit APK: { build, tag, name, size, publishedAt, assetId } oder null
  async function latest(force = false) {
    if (!token) return null;
    if (!force && cache && Date.now() - cache.at < CACHE_MS) return cache.info;
    const res = await fetchImpl(`${api}/repos/${repo}/releases/latest`, { headers: headers('application/vnd.github+json') });
    if (!res.ok) throw new Error(`GitHub antwortet mit ${res.status}`);
    const rel = await res.json();
    const asset = (rel.assets || []).find((a) => /\.apk$/i.test(a.name));
    const build = Number(/(\d+)\s*$/.exec(rel.tag_name || '')?.[1]);
    const info = asset && Number.isFinite(build)
      ? { build, tag: rel.tag_name, name: rel.name || rel.tag_name, size: asset.size, publishedAt: rel.published_at, assetId: asset.id }
      : null;
    cache = { at: Date.now(), info };
    return info;
  }

  // APK einmal auf die Platte holen, danach aus dem Cache liefern. Gibt { file, size } zurück.
  async function apk() {
    const info = await latest();
    if (!info) return null;
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `velora-${info.build}.apk`);
    if (!fs.existsSync(target)) {
      const res = await fetchImpl(`${api}/repos/${repo}/releases/assets/${info.assetId}`, {
        headers: headers('application/octet-stream'),
        redirect: 'follow',
      });
      if (!res.ok || !res.body) throw new Error(`Download bei GitHub fehlgeschlagen (${res.status})`);
      const tmp = `${target}.part`;
      await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
      fs.renameSync(tmp, target);
      for (const f of fs.readdirSync(dir)) if (f.endsWith('.apk') && f !== path.basename(target)) fs.rmSync(path.join(dir, f), { force: true });
    }
    return { file: target, size: fs.statSync(target).size, build: info.build };
  }

  return { latest, apk, configured: !!token };
}

module.exports = { createUpdater };
