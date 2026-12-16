import { identity, principal } from './identity.js';
const check = (ok, message, status=400) => { if (!ok) throw Object.assign(new Error(message), {status}); };
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
export function replyImage(args) {
  check(typeof args.filename === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(args.filename), 'Use a simple image filename without paths (max 96 characters)');
  const value = args.image_base64;
  check(typeof value === 'string' && value.length > 0, 'image_base64 must contain image bytes');
  check(value.length <= 4 * Math.ceil(MAX_IMAGE_BYTES / 3), 'Image exceeds 8 MiB', 413);
  check(value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'Invalid base64 image');
  let binary;
  try { binary = atob(value); } catch { throw Object.assign(new Error('Invalid base64 image'), { status: 400 }); }
  check(binary.length <= MAX_IMAGE_BYTES, 'Image exceeds 8 MiB', 413);
  check(btoa(binary) === value, 'Invalid base64 image');
  let mime, extensions;
  if (binary.startsWith('\x89PNG\r\n\x1a\n')) { mime = 'image/png'; extensions = ['png']; }
  else if (binary.startsWith('\xff\xd8\xff')) { mime = 'image/jpeg'; extensions = ['jpg', 'jpeg']; }
  else if (binary.startsWith('GIF87a') || binary.startsWith('GIF89a')) { mime = 'image/gif'; extensions = ['gif']; }
  else if (binary.startsWith('RIFF') && binary.slice(8, 12) === 'WEBP') { mime = 'image/webp'; extensions = ['webp']; }
  check(mime, 'Supported image formats: PNG, JPEG, GIF, WebP');
  check(extensions.includes(args.filename.split('.').at(-1).toLowerCase()), 'Filename extension does not match image bytes');
  return new Blob([Uint8Array.from(binary, c => c.charCodeAt(0))], { type: mime });
}
export function replyFiles(files) {
  check(Array.isArray(files) && files.length >= 1 && files.length <= 10, 'Attach 1–10 files');
  let total = 0;
  const names = new Set();
  return files.map(file => {
    check(file && typeof file.filename === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(file.filename), 'Use simple filenames without paths (max 96 characters)');
    check(!names.has(file.filename.toLowerCase()), 'Filenames must be unique'); names.add(file.filename.toLowerCase());
    const value = file.data_base64;
    check(typeof value === 'string' && value.length > 0 && value.length <= 4 * Math.ceil(MAX_IMAGE_BYTES / 3), 'File must be nonempty and at most 8 MiB');
    check(value.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(value), 'Invalid base64 file');
    let binary; try { binary = atob(value); } catch { throw Object.assign(new Error('Invalid base64 file'), { status: 400 }); }
    total += binary.length; check(total <= MAX_IMAGE_BYTES, 'Total attachments exceed 8 MiB', 413);
    check(btoa(binary) === value, 'Invalid base64 file');
    const extension = file.filename.split('.').at(-1).toLowerCase();
    const image = ['png', 'jpg', 'jpeg', 'gif', 'webp'].includes(extension);
    const mime = { pdf: 'application/pdf', txt: 'text/plain', csv: 'text/csv', json: 'application/json', zip: 'application/zip', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation' }[extension] || 'application/octet-stream';
    return { filename: file.filename, blob: image ? replyImage({ filename: file.filename, image_base64: value }) : new Blob([Uint8Array.from(binary, c => c.charCodeAt(0))], { type: mime }) };
  });
}

export const LARGE_FILE_BYTES = 25 * 1024 * 1024;
export const CHUNK_BYTES = 256 * 1024;
export async function sha(value) {
  const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))].map(b => b.toString(16).padStart(2, '0')).join('');
}
const filenameOK = name => typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(name);
const mimeFor = name => ({pdf:'application/pdf',png:'image/png',jpg:'image/jpeg',jpeg:'image/jpeg',gif:'image/gif',webp:'image/webp',txt:'text/plain',csv:'text/csv',json:'application/json'})[name.split('.').at(-1).toLowerCase()] || 'application/octet-stream';
export async function createUpload(bridge, args) {
  const origin = bridge.env.PUBLIC_BASE_URL || bridge.env.OAUTH_ISSUER;
  let url;
  try { url = new URL(origin); } catch { /* Reject missing or invalid configuration below. */ }
  check(url?.protocol === 'https:' && (url.origin === origin ||
    (url.origin + (bridge.env.BRIDGE_PATH ?? '') === origin)), 'Public HTTPS upload origin is not configured', 503);
  check(filenameOK(args.filename), 'Use a simple ASCII filename');
  check(Number.isSafeInteger(args.size) && args.size > 0 && args.size <= LARGE_FILE_BYTES, 'File size must be 1–25 MiB');
  const {principal:owner,generation}=await identity(bridge.env);
  await bridge.sql('DELETE FROM file_uploads WHERE expires_at<?',Date.now()).run();
  const id = crypto.randomUUID(), token = crypto.randomUUID() + crypto.randomUUID();
  const saved = await bridge.sql(`INSERT INTO file_uploads(id,principal_id,token_hash,filename,size,expires_at)
    SELECT ?,?,?,?,?,? FROM bridge_identity WHERE generation=? AND (SELECT COALESCE(SUM(size),0) FROM file_uploads WHERE expires_at>?) + ? <= 134217728`, id, owner, await sha(token), args.filename, args.size, Date.now()+3600000, generation, Date.now(), args.size).run();
  check(saved.meta.changes, 'Temporary upload quota is full; wait for expiry', 409);
  return { upload_id:id, upload_url:`${origin}/files/uploads/${id}`, upload_token:token, chunk_bytes:CHUNK_BYTES, expires_in_seconds:3600,
    instructions:'Use code to PUT raw binary chunks to upload_url/{zero_based_index} with Authorization: Bearer upload_token. Every chunk except the last must be exactly chunk_bytes. POST upload_url/complete with the same token when all chunks are uploaded. Then use upload_id in send_message.files. Never print the token or put it in a URL. Uploading does not send to Discord.' };
}
async function boundedBytes(request, limit) {
  check(request.body, 'Binary body required');
  const reader=request.body.getReader(), chunks=[];let size=0;
  while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>limit){await reader.cancel();throw Object.assign(new Error('Chunk too large'),{status:413});}chunks.push(value);}
  const bytes=new Uint8Array(size);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.length;}return bytes;
}
export async function uploadRoute(bridge, request) {
  const match=/^\/files\/uploads\/([a-f0-9-]{36})\/(complete|\d+)$/.exec(new URL(request.url).pathname);
  if(!match)return null;
  const token=request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1];
  check(token,'Unauthorized',401);
  // The first request after rotation may itself present an old upload token.
  const owner=await principal(bridge.env);
  const row=await bridge.sql('SELECT * FROM file_uploads WHERE id=? AND principal_id=? AND expires_at>?',match[1],owner,Date.now()).first();
  check(row && row.token_hash===await sha(token),'Unauthorized',401);
  if(match[2]==='complete'){
    check(request.method==='POST','Method not allowed',405);
    const count=Math.ceil(row.size/CHUNK_BYTES);
    const chunks=(await bridge.sql('SELECT digest FROM file_chunks WHERE upload_id=? ORDER BY chunk_index',row.id).all()).results;
    const contentHash=await sha(JSON.stringify([row.size,chunks.map(c=>c.digest)]));
    const saved=await bridge.sql(`UPDATE file_uploads SET state='ready',content_hash=? WHERE id=? AND expires_at>? AND
      (SELECT COUNT(*) FROM file_chunks WHERE upload_id=?)=? AND
      (SELECT COALESCE(SUM(length(bytes)),0) FROM file_chunks WHERE upload_id=?)=?`,contentHash,row.id,Date.now(),row.id,count,row.id,row.size).run();
    check(saved.meta.changes,'Upload is incomplete',409);return Response.json({ready:true,upload_id:row.id,content_hash:contentHash});
  }
  check(request.method==='PUT','Method not allowed',405);
  const index=Number(match[2]), count=Math.ceil(row.size/CHUNK_BYTES);
  check(Number.isSafeInteger(index)&&index>=0&&index<count,'Invalid chunk index');
  const bytes=await boundedBytes(request,CHUNK_BYTES), expected=index===count-1?row.size-index*CHUNK_BYTES:CHUNK_BYTES;
  check(bytes.length===expected,'Incorrect chunk length');const digest=await sha(bytes);
  const prior=await bridge.sql('SELECT digest FROM file_chunks WHERE upload_id=? AND chunk_index=?',row.id,index).first();
  if(prior){check(prior.digest===digest,'Chunk content differs; create a new upload',409);return Response.json({stored:true,index});}
  const saved=await bridge.sql(`INSERT OR IGNORE INTO file_chunks(upload_id,chunk_index,digest,bytes)
    SELECT id,?,?,? FROM file_uploads WHERE id=? AND state='uploading' AND expires_at>?`,index,digest,bytes.buffer,row.id,Date.now()).run();
  if(!saved.meta.changes){const winner=await bridge.sql('SELECT digest FROM file_chunks WHERE upload_id=? AND chunk_index=?',row.id,index).first();check(winner?.digest===digest,'Upload is finalized or chunk differs',409);}
  return Response.json({stored:true,index});
}
export async function prepareFiles(bridge, files) {
  check(Array.isArray(files)&&files.length<=10,'Attach at most 10 files');
  const out=[],names=new Set();let total=0, inline=0;
  for(const file of files){
    check(file&&filenameOK(file.filename),'Invalid filename');check(!names.has(file.filename.toLowerCase()),'Filenames must be unique');names.add(file.filename.toLowerCase());
    if(file.upload_id){
      check(!file.data_base64,'Choose upload_id or data_base64');
      const row=await bridge.sql("SELECT * FROM file_uploads WHERE id=? AND principal_id=? AND token_hash!='internal-peer' AND state='ready' AND expires_at>?",file.upload_id,await principal(bridge.env),Date.now()+300000).first();
      check(row&&row.content_hash&&row.filename===file.filename,'Upload unavailable, filename differs, or expires within five minutes',409);
      total+=row.size;out.push({filename:row.filename,size:row.size,mime:mimeFor(row.filename),upload_id:row.id,content_hash:row.content_hash});
    }else{const decoded=replyFiles([file])[0];inline+=decoded.blob.size;total+=decoded.blob.size;out.push({...decoded,size:decoded.blob.size,mime:decoded.blob.type});}
  }
  check(inline<=MAX_IMAGE_BYTES,'Inline files exceed 8 MiB; use create_upload',413);
  check(total<=LARGE_FILE_BYTES,'Total attachments exceed 25 MiB',413);return out;
}
export async function sendPayload(bridge, path, method, body, files=[]) {
  if(files.length) body.attachments=files.map((file,id)=>({id,filename:file.filename}));
  if(!files.some(f=>f.upload_id)){
    if(!files.length)return bridge.discord(path,{method,body:JSON.stringify(body)});
    const form=new FormData();form.append('payload_json',JSON.stringify(body));
    files.forEach((file,id)=>form.append(`files[${id}]`,file.blob,file.filename));
    return bridge.discord(path,{method,body:form});
  }
  const boundary='bridge-'+crypto.randomUUID(),encode=s=>new TextEncoder().encode(s);
  async function* parts(){
    yield encode(`--${boundary}\r\nContent-Disposition: form-data; name="payload_json"\r\nContent-Type: application/json\r\n\r\n${JSON.stringify(body)}\r\n`);
    for(const [id,file] of files.entries()){
      yield encode(`--${boundary}\r\nContent-Disposition: form-data; name="files[${id}]"; filename="${file.filename}"\r\nContent-Type: ${file.mime}\r\n\r\n`);
      if(file.upload_id){for(let index=0;index<Math.ceil(file.size/CHUNK_BYTES);index++){
        const chunk=await bridge.sql('SELECT bytes FROM file_chunks WHERE upload_id=? AND chunk_index=?',file.upload_id,index).first();
        check(chunk,'Upload expired during send',409);yield new Uint8Array(chunk.bytes);
      }}else yield new Uint8Array(await file.blob.arrayBuffer());
      yield encode('\r\n');
    }yield encode(`--${boundary}--\r\n`);
  }
  const iterator=parts();const stream=new ReadableStream({async pull(controller){try{const step=await iterator.next();if(step.done)controller.close();else controller.enqueue(step.value);}catch(error){controller.error(error);}},async cancel(){await iterator.return();}});
  return bridge.discord(path,{method,body:stream,duplex:'half',headers:{'Content-Type':`multipart/form-data; boundary=${boundary}`}});
}
