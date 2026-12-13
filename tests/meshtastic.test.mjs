import test from 'node:test';
import assert from 'node:assert/strict';
import { buildPlan, createMeshtastic } from '../server/meshtastic.mjs';
const version='2.8.3.65961e2', board='heltec-v3';
const md5='0123456789abcdef0123456789abcdef';
const name='firmware-'+board+'-'+version;
const firmware=(name,bytes,part_name)=>({name,bytes,md5,part_name});
function manifest(){
  return {
    version,platformioTarget:board,mcu:'esp32s3',
    part:[
      {name:'nvs',subtype:'nvs',offset:'0x9000',size:'20K'},
      {name:'otadata',subtype:'ota',offset:57344,size:'8192'},
      {name:'app0',subtype:'ota_0',offset:'0x10000',size:'0x330000'},
      {name:'app1',subtype:'ota_1',offset:'0x340000',size:'0x330000'},
      {name:'spiffs',subtype:'spiffs',offset:'0x670000',size:'0x180000'},
      {name:'coredump',subtype:'coredump',offset:'0x7f0000',size:'64K'}
    ],
    files:[
      firmware(name+'.bin',1000000,'app0'),
      firmware(name+'.factory.bin',1100000),
      firmware('mt-esp32s3-ota.bin',200000),
      firmware('littlefs-'+board+'-'+version+'.bin',100000,'spiffs')
    ]
  };
}
test('Meshtastic clean-install uses explicit partition offsets and actual byte lengths',()=>{
  const plan=buildPlan(manifest(),version,board,'esp32s3');
  assert.equal(plan.kind,'esp32');
  assert.equal(plan.eraseAll,true);
  assert.equal(plan.expectedChip,'esp32s3');
  assert.equal(plan.requiredFlash,8*1024*1024);
  assert.deepEqual(plan.files.map(f=>f.address),[0,0x340000,0x670000]);
  assert.equal(plan.files[0].name,name+'.factory.bin');
});
test('rejects missing/ambiguous files, identity mismatch, bad hashes and partition overflow',()=>{
  for(const modify of [
    m=>m.files.pop(),
    m=>m.files.push({...m.files[2]}),
    m=>m.files[1].bytes=0x340001,
    m=>m.files[2].bytes=0x330001,
    m=>m.files[2].md5='bad',
    m=>m.part[4].offset='0x350000',
    m=>m.part[3].size='invalid',
    m=>m.platformioTarget='different',
    m=>m.mcu='esp32c3',
    m=>m.version='2.7.0.abcdef0'
  ]){
    const m=manifest(); modify(m);
    assert.throws(()=>buildPlan(m,version,board,'esp32s3'),e=>e.status===422);
  }
});
test('UF2 uses the exact board file, not a MeshCore DFU ZIP or a factory variant',()=>{
  const m={version,platformioTarget:'rak4631',mcu:'nrf52840',files:[
    firmware('firmware-rak4631-'+version+'.uf2',500000),
    firmware('firmware-rak4631-'+version+'.factory.uf2',600000)]};
  const p=buildPlan(m,version,'rak4631','nrf52840');
  assert.equal(p.kind,'uf2');
  assert.equal(p.files.length,1);
  assert.equal(p.files[0].name,'firmware-rak4631-'+version+'.uf2');
  m.files.shift();
  assert.throws(()=>buildPlan(m,version,'rak4631','nrf52840'));
});
test('catalog and plan fetch metadata only, reject revoked releases and unknown targets',async()=>{
  const calls=[];
  const release={tag_name:'v'+version,name:'Alpha',prerelease:true,assets:[{name:'firmware-'+version+'.json'}]};
  const service=createMeshtastic({ttl:60000,maxFile:32*1024*1024,json:async url=>{
    calls.push(url);
    if(url.includes('api.github.com')) return [release,{...release,tag_name:'v2.8.2.abcdef0',name:'Revoked',assets:[{name:'firmware-2.8.2.abcdef0.json'}]}];
    if(url.endsWith('/firmware-'+version+'.json'))return {version,targets:[{board,platform:'esp32s3'},{board:'native',platform:'native'}]};
    if(url.endsWith('/'+name+'.mt.json'))return manifest();
    throw new Error('Unexpected request: '+url);
  }});
  assert.equal(calls.length,0);
  const c=await service.catalog();
  assert.equal(c.device.length,1);
  assert.equal(c.device[0].meshcoreAlias,'Heltec v3');
  assert.equal(calls.length,2);
  const p=await service.publicPlan(version,board);
  assert.equal(calls.length,3);
  assert.ok(calls.every(u=>!/\.(bin|uf2|zip)$/.test(u)));
  assert.equal((await service.descriptor(p.files[0].href)).digest,'md5:'+md5);
  assert.equal(calls.length,3);
  assert.equal(await service.descriptor(p.files[0].href.replace(/\.bin$/,'.uf2')),undefined);
  await assert.rejects(service.publicPlan(version,'other'),e=>e.status===404);
});
