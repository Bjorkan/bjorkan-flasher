import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { ByteCache, readBounded } from '../server/cache.mjs';
test('empty startup, demand-only, hits and restart', async () => {
  const cache = new ByteCache(10,10000);
  let count=0;
  const load=async()=>{ count++; return Buffer.from('abc'); };
  assert.equal(count,0);
  assert.equal((await cache.get('a',load)).status,'MISS');
  assert.equal((await cache.get('a',load)).status,'HIT');
  assert.equal(count,1);
  assert.equal(new ByteCache(10,10000).bytes,0);
});
test('concurrent requests are coalesced and LRU bounded',async()=>{
  const cache=new ByteCache(5,10000);
  let count=0;
  const load=async()=>{count++; return Buffer.from('abc');};
  await Promise.all([cache.get('a',load),cache.get('a',load)]);
  assert.equal(count,1);
  await cache.get('b',load);
  assert.equal(cache.entries.has('a'),false);
  assert.equal(cache.bytes,3);
});
test('failed downloads are not cached',async()=>{
  const cache=new ByteCache(10,10000);
  await assert.rejects(cache.get('x',async()=>{throw new Error('failed')}));
  assert.equal(cache.entries.size,0);
  assert.equal(cache.pending.size,0);
});
test('reject oversize and wrong hash, accept valid content',async()=>{
  const digest='sha256:'+createHash('sha256').update('abc').digest('hex');
  assert.equal((await readBounded(new Response('abc'),3,3,digest)).toString(),'abc');
  await assert.rejects(readBounded(new Response('abc'),2));
  await assert.rejects(readBounded(new Response('abc'),3,3,'sha256:'+'0'.repeat(64)));
  await assert.rejects(readBounded(new Response('<html>',{headers:{'content-type':'text/html'}}),20));
});

test('validates Meshtastic manifest MD5 before caching',async()=>{
  const digest='md5:'+createHash('md5').update('abc').digest('hex');
  assert.equal((await readBounded(new Response('abc'),3,3,digest)).toString(),'abc');
  await assert.rejects(readBounded(new Response('abc'),3,3,'md5:'+'0'.repeat(32)),/MD5/);
});
