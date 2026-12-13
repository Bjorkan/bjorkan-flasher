import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const root = fileURLToPath(new URL('../',import.meta.url));
const delay = ms => new Promise(resolve=>setTimeout(resolve,ms));
async function start(log) {
  const listener=net.createServer().listen(0,'127.0.0.1');
  await once(listener,'listening');
  const port=listener.address().port;
  await new Promise(resolve=>listener.close(resolve));
  const child=spawn(process.execPath,['--import','./tests/mock-upstream.mjs','server/index.mjs'],{
    cwd:root,env:{...process.env,PORT:String(port),MOCK_LOG:log,GITHUB_TOKEN:''},stdio:['ignore','pipe','pipe']
  });
  let diagnostics='';
  child.stdout.on('data',d=>diagnostics+=d);
  child.stderr.on('data',d=>diagnostics+=d);
  const base='http://127.0.0.1:'+port;
  const stop=async()=>{
    if(child.exitCode!==null || child.signalCode!==null) return;
    const exited=once(child,'exit');
    child.kill('SIGTERM');
    await exited;
  };
  try {
    for(let i=0;i<80;i++){
      if(child.exitCode!==null) throw new Error(diagnostics);
      try { if((await fetch(base+'/health')).ok) return {base,stop}; } catch {}
      await delay(50);
    }
    throw new Error('Server did not start: '+diagnostics);
  } catch(error) { await stop(); throw error; }
}
test('real HTTP server: no binary prefetch, same-origin proxy, cache hit, restart reset',async()=>{
  const dir=await mkdtemp(path.join(tmpdir(),'flasher-test-'));
  const log=path.join(dir,'upstream.log');
  await writeFile(log,'');
  let instance;
  try {
    instance=await start(log);
    const get=route=>fetch(instance.base+route);
    assert.equal(await readFile(log,'utf8'),'');
    assert.equal((await (await get('/health')).json()).cacheBytes,0);
    assert.equal((await get('/')).status,200);
    assert.equal((await get('/heltec-v3/repeater/1.2.3')).status,200);
    assert.equal((await get('/server/sources.json')).status,404);
    assert.equal((await get('/config.json')).status,200);
    assert.equal(await readFile(log,'utf8'),'');
    const feed=await (await get('/releases?repo=github')).json();
    assert.equal(feed[0].version,'1.2.3');
    const url=feed[0].files[0].url;
    assert.ok(url.startsWith('/firmware/remote/github/'));
    assert.equal((await readFile(log,'utf8')).trim().split('\n').length,1);
    assert.equal((await fetch(instance.base+url,{method:'HEAD'})).status,200);
    assert.equal((await readFile(log,'utf8')).trim().split('\n').length,1);
    assert.equal((await get('/firmware/remote/github/'+'0'.repeat(64)+'/unknown.bin')).status,404);
    const first=await get(url+'?repo=github');
    assert.equal(first.status,200);
    assert.equal(first.headers.get('x-firmware-cache'),'MISS');
    assert.deepEqual(new Uint8Array(await first.arrayBuffer()),new Uint8Array([0xe9,1,2,3]));
    const second=await get(url);
    assert.equal(second.headers.get('x-firmware-cache'),'HIT');
    await second.arrayBuffer();
    assert.equal((await readFile(log,'utf8')).trim().split('\n').length,2);
    assert.equal((await (await get('/health')).json()).cacheBytes,4);
    await instance.stop();
    instance=await start(log);
    assert.equal((await (await get('/health')).json()).cacheBytes,0);
    assert.equal((await readFile(log,'utf8')).trim().split('\n').length,2);
    const after=await get(url);
    assert.equal(after.headers.get('x-firmware-cache'),'MISS');
    await after.arrayBuffer();
    assert.equal((await readFile(log,'utf8')).trim().split('\n').length,4);
  } finally { await instance?.stop(); await rm(dir,{recursive:true,force:true}); }
});
