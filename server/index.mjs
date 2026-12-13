import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { ByteCache, readBounded } from './cache.mjs';
import { createMeshtastic } from './meshtastic.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const positive = (key, fallback, max) => {
  const value = Number(process.env[key] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('Invalid ' + key);
  return value;
};
const MiB = 1024 * 1024;
const maxFile = positive('MAX_FIRMWARE_MB', 32, 128) * MiB;
const cache = new ByteCache(positive('CACHE_MAX_MB', 128, 1024) * MiB,
  positive('CACHE_TTL_SECONDS', 86400, 604800) * 1000);
const metadataTTL = positive('RELEASE_TTL_SECONDS', 900, 86400) * 1000;
const maxParallel = positive('MAX_CONCURRENT_DOWNLOADS', 4, 16);
const maxReleases = positive('RELEASE_LIMIT', 12, 30);
const sourceConfig = JSON.parse(await readFile(new URL('./sources.json', import.meta.url), 'utf8'));
const sourceKeys = new Set(Object.keys(sourceConfig));
const sources = new Map();
const catalogFiles = new Map();
const staticFiles = new Map();
const filenameOK = name => typeof name === 'string' && /^[A-Za-z0-9_.+()-]{1,220}\.(?:bin|zip|uf2|hex)$/i.test(name) && !name.includes('..');
const original = 'https://flasher.meshcore.io';
const zeph = 'https://zephcore.meshcore.dev';
for (const [file, host] of [['config.json', original], ['config-zephcore.json', zeph], ['config-observer.json', original]]) {
  const config = JSON.parse(await readFile(path.join(root, file), 'utf8'));
  const prefix = '/firmware/static/' + file.replace('.json', '');
  config.staticPath = prefix;
  const register = name => {
    if (filenameOK(name)) staticFiles.set(prefix + '/' + name, { url: host + '/firmware/' + encodeURIComponent(name) });
  };
  for (const device of config.device) {
    for (const name of device.bootloader ?? []) register(name);
    if (device.erase) { register(device.erase); register(device.erase.replace(/\.zip$/, '.uf2')); }
    for (const fw of device.firmware) for (const version of Object.values(fw.version ?? {}))
      for (const entry of version.files ?? []) register(entry.name);
  }
  for (const key of Object.keys(config.notice ?? {}))
    config.notice[key] = config.notice[key].replaceAll('/firmware/', prefix + '/');
  catalogFiles.set('/' + file, config);
}
const allowedHosts = new Set(['api.github.com','github.com','raw.githubusercontent.com','objects.githubusercontent.com',
  'release-assets.githubusercontent.com','github-releases.githubusercontent.com','flasher.meshcore.io',
  'zephcore.meshcore.dev','files.liamcottle.net','release.meshtastic.org']);
function checkedURL(value) {
  const u = new URL(value);
  if (u.protocol !== 'https:' || u.username || u.password || u.port || !allowedHosts.has(u.hostname))
    throw new Error('Disallowed upstream URL');
  return u;
}
async function upstream(value, { api = false, accept = 'application/json' } = {}) {
  let u = checkedURL(value);
  const signal = AbortSignal.timeout(60000);
  for (let i = 0; i < 6; i++) {
    const headers = { 'User-Agent': 'Bjorkan-Flasher', Accept: accept };
    if (api && u.hostname === 'api.github.com' && process.env.GITHUB_TOKEN)
      headers.Authorization = 'Bearer ' + process.env.GITHUB_TOKEN;
    const r = await fetch(u, { headers, redirect: 'manual', signal });
    if ([301,302,303,307,308].includes(r.status)) {
      const location = r.headers.get('location');
      await r.body?.cancel();
      if (!location) throw new Error('Invalid upstream redirect');
      u = checkedURL(new URL(location, u));
      continue;
    }
    if (!r.ok) { await r.body?.cancel(); throw new Error('Upstream HTTP ' + r.status); }
    return r;
  }
  throw new Error('Too many upstream redirects');
}
const apiJSON = async (url, api = true) => (await upstream(url, { api })).json();
const meshtastic = createMeshtastic({json:apiJSON, ttl:metadataTTL, maxFile});
function makeAsset(source, asset, descriptors) {
  const name = asset.name;
  if (!filenameOK(name)) return null;
  const url = checkedURL(asset.url).href;
  const id = createHash('sha256').update(JSON.stringify([source,url,asset.size,asset.digest,asset.revision])).digest('hex');
  const local = '/firmware/remote/' + source + '/' + id + '/' + encodeURIComponent(name);
  descriptors.set(local, { url, size: asset.size, digest: asset.digest });
  return { name, url: local };
}
function githubAsset(source, repository, release, asset, descriptors) {
  if (asset.state !== 'uploaded' || !Number.isSafeInteger(asset.size) || asset.size < 1 || asset.size > maxFile) return null;
  const url = 'https://github.com/' + repository + '/releases/download/' +
    encodeURIComponent(release.tag_name) + '/' + encodeURIComponent(asset.name);
  return makeAsset(source, { name: asset.name, url, size: asset.size, digest: asset.digest, revision: asset.id + ':' + asset.updated_at }, descriptors);
}
async function loadSource(source) {
  const cfg = sourceConfig[source];
  const descriptors = new Map();
  const result = [];
  if (cfg.kind === 'feed') {
    const feed = await apiJSON(cfg.url, false);
    if (!Array.isArray(feed)) throw new Error('Invalid release feed');
    for (const release of feed.slice(0, 100)) {
      const files = [];
      for (const f of release.files ?? []) {
        if (!filenameOK(f.name) || typeof f.url !== 'string') continue;
        try {
          const u = checkedURL(new URL(f.url, cfg.url));
          if (u.hostname === 'flasher.meshcore.io' && !u.searchParams.has('repo')) u.searchParams.set('repo', source);
          const asset = makeAsset(source, { name: f.name, url: u.href, revision: release.version }, descriptors);
          if (asset) files.push(asset);
        } catch { /* Ignore unsupported upstream URLs. */ }
      }
      if (files.length) result.push({ type: release.type, version: String(release.version), notes: String(release.notes ?? ''), files });
    }
  } else {
    if (!/^[\w.-]+\/[\w.-]+$/.test(cfg.repository)) throw new Error('Invalid source repo');
    const base = 'https://api.github.com/repos/' + cfg.repository + '/releases';
    if (cfg.kind === 'observer') {
      const channels = await Promise.allSettled(cfg.channels.map(async ch => {
        const release = await apiJSON(base + '/tags/' + encodeURIComponent(ch.tag));
        const builds = new Map();
        for (const a of release.assets ?? []) {
          const match = a.name.match(/-(v\d+\.\d+\.\d+(?:\.\d+)?)(?:-[a-z]+)?-([a-f0-9]{7,8})(?:-merged)?\.bin$/);
          if (!match) continue;
          const key = match[1] + '-' + match[2];
          const group = builds.get(key) ?? { label: match[1], date: '', assets: [] };
          group.assets.push(a);
          if (a.created_at > group.date) group.date = a.created_at;
          builds.set(key, group);
        }
        const build = [...builds.values()].sort((a,b) => b.date.localeCompare(a.date))[0];
        if (!build) return [];
        const roles = [['observer-repeater','_repeater_'],['observer-room-server','_room_server_'],['observer-companion','_companion_']];
        return roles.map(([type, token]) => ({
          type, version: build.label + ch.suffix, notes: String(release.body ?? ''),
          files: build.assets.filter(a => a.name.includes(token)).map(a => githubAsset(source,cfg.repository,release,a,descriptors)).filter(Boolean)
        })).filter(r => r.files.length);
      }));
      for (const channel of channels) if (channel.status === 'fulfilled') result.push(...channel.value);
      if (channels.every(c => c.status === 'rejected')) throw new Error('All observer channels unavailable');
      // Keep the previous full snapshot if any configured channel could not be refreshed.
      if (channels.some(c => c.status === 'rejected') && sources.get(source)?.data) throw new Error('Observer channel refresh incomplete');
    } else {
      const releases = await apiJSON(base + '?per_page=' + maxReleases);
      if (!Array.isArray(releases)) throw new Error('Invalid GitHub response');
      const re = new RegExp(cfg.tagPattern);
      for (const release of releases) {
        if (release.draft || (release.prerelease && !cfg.includePrereleases)) continue;
        const match = re.exec(release.tag_name);
        if (!match) continue;
        const type = cfg.type ?? match[1], version = cfg.type ? match[1] : match[2];
        const files = (release.assets ?? []).map(a => githubAsset(source,cfg.repository,release,a,descriptors)).filter(Boolean);
        if (files.length) result.push({ type, version, notes: String(release.body ?? ''), files });
      }
    }
  }
  if (!result.length) throw new Error('No matching releases');
  return { data: result, descriptors, expires: Date.now() + metadataTTL };
}
async function getSource(key) {
  if (!sourceKeys.has(key)) throw Object.assign(new Error('Unknown source'), { status: 404 });
  let state = sources.get(key);
  if (state?.data && state.expires > Date.now()) return state;
  if (state?.pending) return state.pending;
  state ??= {};
  const pending = loadSource(key).then(next => { sources.set(key,next); return next; }).catch(error => {
    console.warn('Release refresh failed:', key, error.message);
    if (state.data) { state.expires = Date.now() + Math.min(metadataTTL,60000); return state; }
    throw error;
  }).finally(() => { delete state.pending; });
  state.pending = pending;
  sources.set(key,state);
  return pending;
}
let active = 0;
async function download(descriptor) {
  if (active >= maxParallel) throw Object.assign(new Error('Download capacity reached'), { status: 503 });
  active++;
  try {
    const r = await upstream(descriptor.url, { accept:'application/octet-stream' });
    return await readBounded(r,maxFile,descriptor.size,descriptor.digest);
  } finally { active--; }
}
const mime = { '.html':'text/html; charset=utf-8','.js':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8',
  '.svg':'image/svg+xml','.json':'application/json; charset=utf-8','.woff2':'font/woff2','.png':'image/png','.ico':'image/x-icon' };
function json(res, code, value) {
  const body = JSON.stringify(value);
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store'});
  res.end(body);
}
const server = http.createServer(async (req,res) => {
  res.setHeader('X-Content-Type-Options','nosniff');
  res.setHeader('Referrer-Policy','no-referrer');
  try {
    if (!['GET','HEAD'].includes(req.method)) { res.setHeader('Allow','GET, HEAD'); return json(res,405,{error:'Method not allowed'}); }
    const u = new URL(req.url,'http://localhost');
    if (u.pathname === '/health') return json(res,200,{status:'ok',cacheBytes:cache.bytes,cacheEntries:cache.entries.size,activeDownloads:active});
    if (u.pathname === '/config-meshtastic.json') return json(res,200,await meshtastic.catalog());
    if (u.pathname === '/api/meshtastic/plan') return json(res,200,await meshtastic.publicPlan(u.searchParams.get('version'),u.searchParams.get('board')));
    if (u.pathname === '/releases') return json(res,200,(await getSource(u.searchParams.get('repo'))).data);
    if (u.pathname.startsWith('/firmware/')) {
      let descriptor = staticFiles.get(decodeURIComponent(u.pathname));
      if (!descriptor && u.pathname.startsWith('/firmware/meshtastic/')) descriptor = await meshtastic.descriptor(u.pathname);
      if (!descriptor) {
        const parts = u.pathname.split('/');
        if (parts.length === 6 && parts[2] === 'remote' && sourceKeys.has(parts[3]) && /^[0-9a-f]{64}$/.test(parts[4])) {
          const state = await getSource(parts[3]);
          descriptor = state.descriptors.get(u.pathname);
        }
      }
      if (!descriptor) return json(res,404,{error:'Unknown firmware'});
      if (req.method === 'HEAD') { res.writeHead(200,{'Content-Type':'application/octet-stream','Cache-Control':'no-store'}); return res.end(); }
      const {data,status} = await cache.get(u.pathname,() => download(descriptor));
      res.writeHead(200,{'Content-Type':'application/octet-stream','Content-Length':data.length,
        'Cache-Control':'no-store','X-Firmware-Cache':status,
        'Content-Disposition':'attachment; filename="' + decodeURIComponent(u.pathname.split('/').pop()).replace(/[^A-Za-z0-9_.+()-]/g,'_') + '"'});
      return res.end(data);
    }
    if (catalogFiles.has(u.pathname)) return json(res,200,catalogFiles.get(u.pathname));
    // Only public frontend files are exposed, not source config, tokens, server code or dotfiles.
    let publicPath = decodeURIComponent(u.pathname);
    if (publicPath === '/') publicPath = '/index.html';
    if (!/^\/(?:index\.html|flasher\.js|(?:js|lib|css|img)\/[A-Za-z0-9_.\/-]+)$/.test(publicPath)) {
      if (path.extname(publicPath) && !/^\/[a-z0-9.-]+\/[a-z0-9.-]+\/[a-z0-9.-]+$/i.test(publicPath)) return json(res,404,{error:'Not found'});
      publicPath = '/index.html';
    }
    if (publicPath.split('/').some(s => s === '..' || s.startsWith('.'))) return json(res,404,{error:'Not found'});
    const file = path.join(root,publicPath);
    if (!(await stat(file).catch(()=>null))?.isFile()) return json(res,404,{error:'Not found'});
    const data = await readFile(file);
    res.writeHead(200,{'Content-Type':mime[path.extname(file)] ?? 'application/octet-stream','Content-Length':data.length,'Cache-Control':'no-cache'});
    res.end(req.method === 'HEAD' ? undefined : data);
  } catch(error) {
    if (res.headersSent) { res.destroy(); return; }
    const status = error.status ?? (error instanceof URIError ? 400 : 502);
    console.warn('Request failed:', status, error.message);
    json(res,status,{error:status === 404 ? 'Not found' : status === 503 ? 'Busy, try again shortly' : 'Request failed'});
  }
});
server.listen(positive('PORT',8080,65535),'0.0.0.0',()=>console.log('Bjorkan Flasher listening; firmware cache starts empty'));
