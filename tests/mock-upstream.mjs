import { appendFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
const firmware = Buffer.from([0xe9,0x01,0x02,0x03]);
const assetName = 'Heltec_v3_repeater-v1.2.3-abcdef0.bin';
globalThis.fetch = async (input, options) => {
  const url = new URL(input);
  appendFileSync(process.env.MOCK_LOG, url.hostname + url.pathname + '\n');
  if (url.hostname === 'api.github.com' && url.pathname === '/repos/meshcore-dev/MeshCore/releases') {
    return Response.json([{ tag_name:'repeater-v1.2.3', body:'test', draft:false, prerelease:false,
      assets:[{ id:42, name:assetName, size:firmware.length, state:'uploaded', updated_at:'2026-01-01T00:00:00Z',
      digest:'sha256:'+createHash('sha256').update(firmware).digest('hex') }] }]);
  }
  if (url.hostname === 'github.com' && url.pathname.endsWith('/'+assetName))
    return new Response(firmware,{headers:{'content-type':'application/octet-stream'}});
  return new Response('Not found',{status:404});
};
