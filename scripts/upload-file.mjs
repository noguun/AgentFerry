// Code-side helper. Never pass upload credentials as command-line arguments or log them.
import { open, stat } from 'node:fs/promises';
const path = process.argv[2];
const { UPLOAD_URL, UPLOAD_TOKEN } = process.env;
if (!path || !UPLOAD_URL || !UPLOAD_TOKEN) throw new Error('Set UPLOAD_URL and UPLOAD_TOKEN, and provide a file path');
const url = new URL(UPLOAD_URL);
if (url.protocol !== 'https:') throw new Error('HTTPS upload URL required');
const size = (await stat(path)).size;
if (!size || size > 25 * 1024 * 1024) throw new Error('File must be 1 byte–25 MiB');
const handle = await open(path, 'r');
try {
  const buffer = Buffer.alloc(256 * 1024);
  let offset = 0, index = 0;
  while (offset < size) {
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size - offset), offset);
    if (!bytesRead) throw new Error('File changed or became unreadable');
    const result = await fetch(`${UPLOAD_URL}/${index}`, { method: 'PUT', headers: { authorization: `Bearer ${UPLOAD_TOKEN}`, 'content-type': 'application/octet-stream' }, body: buffer.subarray(0, bytesRead), redirect: 'manual', signal: AbortSignal.timeout(30000) });
    if (!result.ok) throw new Error(`Chunk upload HTTP ${result.status}; resume with the same chunk index and bytes`);
    await result.body?.cancel(); offset += bytesRead; index++;
  }
  const result = await fetch(`${UPLOAD_URL}/complete`, { method: 'POST', headers: { authorization: `Bearer ${UPLOAD_TOKEN}` }, redirect: 'manual', signal: AbortSignal.timeout(30000) });
  if (!result.ok) throw new Error(`Finalization HTTP ${result.status}`);
  console.log('Upload ready; use its upload_id in send_message. Nothing sent to Discord.');
} finally { await handle.close(); }
