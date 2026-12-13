import { createHash } from 'node:crypto';

export class ByteCache {
  constructor(maxBytes, ttl, maxEntries = 4096) {
    this.maxBytes = maxBytes;
    this.ttl = ttl;
    this.maxEntries = maxEntries;
    this.entries = new Map();
    this.pending = new Map();
    this.bytes = 0;
  }
  remove(key) {
    const item = this.entries.get(key);
    if (item) { this.bytes -= item.data.length; this.entries.delete(key); }
  }
  async get(key, load) {
    const item = this.entries.get(key);
    if (item && item.expires > Date.now()) {
      this.entries.delete(key);
      this.entries.set(key, item);
      return { data: item.data, status: 'HIT' };
    }
    this.remove(key);
    if (this.pending.has(key)) return { data: await this.pending.get(key), status: 'COALESCED' };
    const task = Promise.resolve().then(load).then(data => {
      if (!Buffer.isBuffer(data)) throw new Error('Invalid cache data');
      if (data.length <= this.maxBytes && this.ttl > 0) {
        while (this.entries.size && (this.bytes + data.length > this.maxBytes || this.entries.size >= this.maxEntries))
          this.remove(this.entries.keys().next().value);
        this.entries.set(key, { data, expires: Date.now() + this.ttl });
        this.bytes += data.length;
      }
      return data;
    });
    this.pending.set(key, task);
    try { return { data: await task, status: 'MISS' }; }
    finally { this.pending.delete(key); }
  }
}

export async function readBounded(response, maxBytes, expectedSize, digest) {
  if (!response.ok || !response.body) throw new Error('Upstream HTTP ' + response.status);
  const length = response.headers.get('content-length');
  if (length !== null && Number(length) > maxBytes) throw new Error('File exceeds size limit');
  if (/\b(?:text\/html|application\/json)\b/i.test(response.headers.get('content-type') || ''))
    throw new Error('Upstream returned HTML or JSON instead of firmware');
  const chunks = [];
  let size = 0;
  const reader = response.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new Error('File exceeds size limit');
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
  if (!size || (expectedSize !== undefined && size !== expectedSize)) throw new Error('Firmware size mismatch');
  const data = Buffer.concat(chunks, size);
  if (digest && /^sha256:[0-9a-f]{64}$/i.test(digest) &&
      'sha256:' + createHash('sha256').update(data).digest('hex') !== digest.toLowerCase())
    throw new Error('Firmware SHA-256 mismatch');
  if (digest && /^md5:[0-9a-f]{32}$/i.test(digest) &&
      'md5:' + createHash('md5').update(data).digest('hex') !== digest.toLowerCase())
    throw new Error('Firmware MD5 mismatch');
  return data;
}
