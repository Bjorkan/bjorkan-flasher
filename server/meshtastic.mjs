// Meshtastic release discovery and manifest-driven installation.
// No firmware bytes are fetched here; all binaries go through the shared proxy.
import { createHash } from 'node:crypto';

const HOST = 'https://release.meshtastic.org';
const VERSION = /^\d+\.\d+\.\d+\.[a-f0-9]{7,12}$/;
const BOARD = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,100}$/;
const FILE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,220}\.(bin|uf2)$/i;
const ESP = new Set(['esp32','esp32s3','esp32c3','esp32c6']);
const UF2 = new Set(['nrf52840','rp2040','rp2350']);
const normal = value => String(value ?? '').toLowerCase().replace(/[-_]/g,'');
const fail = message => { throw Object.assign(new Error(message), { status: 422 }); };
const notFound = () => { throw Object.assign(new Error('Unknown Meshtastic target or version'), { status:404 }); };
const safeFile = f => typeof f?.name === 'string' && FILE.test(f.name) && !f.name.includes('..') &&
  Number.isSafeInteger(f.bytes) && f.bytes > 0 && /^[a-f0-9]{32}$/i.test(f.md5 ?? '');
// Match upstream partition CSV semantics: explicit hex, decimal, K/M suffix,
// or a numeric computed offset when the CSV leaves its offset blank.
const partitionNumber = value => {
  let n;
  if (typeof value === 'number') n=value;
  else if (typeof value === 'string') {
    if (/^0x[0-9a-f]+$/i.test(value)) n=Number.parseInt(value,16);
    else if (/^\d+$/.test(value)) n=Number(value);
    else if (/^\d+[km]$/i.test(value)) n=Number(value.slice(0,-1))*1024*(value.toLowerCase().endsWith('m')?1024:1);
  }
  if (!Number.isSafeInteger(n) || n < 0 || n > 32*1024*1024) fail('Invalid partition address or size');
  return n;
};
export function buildPlan(manifest, version, board, platform) {
  if (String(manifest.version).replace(/^v/,'') !== version ||
      manifest.platformioTarget !== board || !Array.isArray(manifest.files) ||
      normal(manifest.mcu) !== normal(platform)) fail('Target manifest identity mismatch');
  const prefix = 'firmware-' + board + '-' + version;
  if(manifest.files.some(f=>!f || typeof f.name!=='string')) fail('Malformed file entry');
  const get = predicate => {
    const matches = manifest.files.filter(predicate);
    if (matches.length !== 1 || !safeFile(matches[0])) fail('Missing or ambiguous firmware file');
    return matches[0];
  };
  if (UF2.has(platform)) {
    const file = get(f => f.name === prefix + '.uf2');
    return { kind:'uf2', files:[{ ...file, title:'Download UF2' }] };
  }
  if (!ESP.has(platform) || !Array.isArray(manifest.part) || !manifest.part.length) fail('Unsupported target or missing partitions');
  const partitions = manifest.part.map(p => ({...p, address:partitionNumber(p.offset), length:partitionNumber(p.size)}));
  for (const p of partitions) if (!p.length || p.address+p.length > 32*1024*1024) fail('Invalid partition bounds');
  const sorted = [...partitions].sort((a,b)=>a.address-b.address);
  for (let i=1;i<sorted.length;i++) if (sorted[i-1].address+sorted[i-1].length > sorted[i].address) fail('Overlapping partitions');
  const partition = (name, subtype) => {
    const candidates = partitions.filter(p=>p.name===name || p.subtype===subtype);
    if (candidates.length!==1) fail('Missing or ambiguous partition: '+name);
    return candidates[0];
  };
  const app = partition('app0','ota_0');
  const ota = partition('app1','ota_1');
  const fs = partition('spiffs','spiffs');
  const factory = get(f => f.name===prefix+'.factory.bin');
  const otaFile = get(f => f.name.endsWith('.bin') &&
    (f.part_name==='app1' || f.part_name===ota.name || /^bleota(?:-s3|-c3)?\.bin$/.test(f.name) || /^mt-[a-z0-9]+-ota\.bin$/.test(f.name)));
  const fsFile = get(f => f.name.endsWith('.bin') &&
    (f.part_name==='spiffs' || f.part_name===fs.name || /^littlefs(?:webui)?-.*\.bin$/.test(f.name)));
  if (factory.bytes <= app.address || factory.bytes > app.address+app.length ||
      otaFile.bytes > ota.length || fsFile.bytes > fs.length) fail('Firmware exceeds partition bounds');
  const files = [
    { ...factory,address:0,title:'Factory image' },
    { ...otaFile,address:ota.address,title:'OTA application' },
    { ...fsFile,address:fs.address,title:'Filesystem' },
  ].sort((a,b)=>a.address-b.address);
  for(let i=1;i<files.length;i++) if(files[i-1].address+files[i-1].bytes>files[i].address) fail('Overlapping firmware writes');
  return { kind:'esp32', eraseAll:true, expectedChip:platform, requiredFlash:Math.max(...partitions.map(p=>p.address+p.length)), files };
}

// Only audited, unambiguous aliases share a MeshCore device entry.
// Other targets retain their upstream board ID in the Meshtastic catalog.
export const aliases = {
  'heltec-v3':'Heltec v3', 'heltec-v4':'Heltec v4', 'heltec-v4-r8':'Heltec v4 R8',
  'heltec-v2':'Heltec v2', 'rak4631':'RAK WisBlock / WisMesh (RAK 4631)',
  't-echo':'LilyGo T-Echo', 't-deck':'LilyGo T-Deck',
};
export function createMeshtastic({json, ttl, maxFile}) {
  let snapshot, refreshing;
  const plans = new Map(), pending = new Map();
  async function refresh() {
    const releases = await json('https://api.github.com/repos/meshtastic/firmware/releases?per_page=30',true);
    if(!Array.isArray(releases)) throw new Error('Invalid Meshtastic release list');
    const eligible = releases.filter(r=>!r.draft && !/revoked/i.test(r.name??'') &&
      VERSION.test(String(r.tag_name).replace(/^v/,'')) &&
      r.assets?.some(a=>a.name==='firmware-'+String(r.tag_name).replace(/^v/,'')+'.json'));
    const selected = [...eligible.filter(r=>!r.prerelease).slice(0,2), ...eligible.filter(r=>r.prerelease).slice(0,2)];
    const results = await Promise.allSettled(selected.map(async release=>{
      const version=release.tag_name.replace(/^v/,'');
      const manifest=await json(HOST+'/'+version+'/firmware-'+version+'.json',false);
      if(String(manifest.version).replace(/^v/,'')!==version || !Array.isArray(manifest.targets)) throw new Error('Invalid release manifest');
      return {version,channel:release.prerelease?'Alpha / prerelease':'Release',notes:String(release.name??''),
        targets:manifest.targets.filter(t=>typeof t.board==='string' && BOARD.test(t.board) && !t.board.includes('..') && (ESP.has(t.platform)||UF2.has(t.platform)))};
    }));
    const good=results.filter(r=>r.status==='fulfilled').map(r=>r.value);
    if(!good.length || (snapshot && results.some(r=>r.status==='rejected'))) throw new Error('Meshtastic manifest refresh failed');
    const targets=new Map(), devices=new Map();
    for(const release of good) for(const target of release.targets) {
      const board=target.board, platform=target.platform, version=release.version;
      const key=version+'/'+board;
      if(targets.has(key)) continue;
      const label=version+' ('+release.channel+')';
      targets.set(key,{board,platform,version});
      const deviceKey=platform+'/'+board;
      if(!devices.has(deviceKey)) devices.set(deviceKey,{
        name:aliases[board]??board+' (Meshtastic)', meshtasticBoard:board,
        meshcoreAlias:aliases[board]??null, type:ESP.has(platform)?'esp32':'noflash', icon:'/img/lora.svg',
        firmware:[{class:'meshtastic',role:'meshtastic',version:{}}]
      });
      devices.get(deviceKey).firmware[0].version[label]={
        notes:release.notes, meshtastic:{board,version,platform}, files:[{type:'manifest',title:'Meshtastic install manifest'}]
      };
    }
    if(!targets.size) throw new Error('No supported Meshtastic targets');
    return {targets,catalog:{staticPath:'/firmware',role:{meshtastic:{title:'Meshtastic',icon:'radio',tooltip:'Official Meshtastic firmware'}},
      device:[...devices.values()]},expires:Date.now()+ttl};
  }
  async function getSnapshot() {
    if(snapshot?.expires>Date.now()) return snapshot;
    if(refreshing) return refreshing;
    refreshing=refresh().then(next=>{
      snapshot=next;
      // Do not retain obsolete metadata indefinitely.
      for(const key of plans.keys()) if(!next.targets.has(key)) plans.delete(key);
      return next;
    }).catch(error=>{
      if(!snapshot) throw error;
      snapshot.expires=Date.now()+Math.min(ttl,60000);
      return snapshot;
    }).finally(()=>{refreshing=null;});
    return refreshing;
  }
  async function plan(version,board) {
    if(!VERSION.test(version??'') || !BOARD.test(board??'') || board.includes('..')) notFound();
    const key=version+'/'+board;
    const target=(await getSnapshot()).targets.get(key);
    if(!target) notFound();
    const existing=plans.get(key);
    if(existing && existing.expires>Date.now()) return existing;
    if(pending.has(key)) return pending.get(key);
    // Bound the number of simultaneous manifest fetches, not firmware downloads.
    if(pending.size>=8) throw Object.assign(new Error('Busy'),{status:503});
    const task=(async()=>{
      const manifest=await json(HOST+'/'+version+'/firmware-'+board+'-'+version+'.mt.json',false);
      const built=buildPlan(manifest,version,board,target.platform);
      const descriptors=new Map();
      const files=built.files.map(f=>{
        if(f.bytes>maxFile) fail('Meshtastic file exceeds firmware size limit');
        const id=createHash('sha256').update(JSON.stringify([version,board,f.name,f.bytes,f.md5])).digest('hex');
        const href='/firmware/meshtastic/'+version+'/'+board+'/'+id+'/'+f.name;
        descriptors.set(href,{url:HOST+'/'+version+'/'+f.name,size:f.bytes,digest:'md5:'+f.md5.toLowerCase()});
        return {href,title:f.title,name:f.name,address:f.address,bytes:f.bytes};
      });
      const result={public:{...built,files},descriptors,expires:Date.now()+ttl};
      if(plans.size>=512) plans.delete(plans.keys().next().value);
      plans.set(key,result);
      return result;
    })().finally(()=>pending.delete(key));
    pending.set(key,task);
    return task;
  }
  return {
    async catalog(){return (await getSnapshot()).catalog;},
    async publicPlan(version,board){return (await plan(version,board)).public;},
    async descriptor(pathname){
      const parts=pathname.split('/');
      if(parts.length!==7 || !/^[a-f0-9]{64}$/.test(parts[5])) notFound();
      return (await plan(parts[3],parts[4])).descriptors.get(pathname);
    }
  };
}
