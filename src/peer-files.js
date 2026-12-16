import { currentAttachment } from './attachments.js';
// Files are copied into a durable local outbox, then uploaded to Discord. No local
// upload capability or authenticated URL is ever handed to the other Worker.
import { principal } from './events.js';
import { prepareFiles, sha, CHUNK_BYTES, LARGE_FILE_BYTES } from './files.js';
import { requestContent } from './workflow.js';
const check=(ok,message,status=400)=>{if(!ok)throw Object.assign(new Error(message),{status});};
export const peerFileSchema={type:'array',maxItems:10,items:{type:'object',properties:{filename:{type:'string'},data_base64:{type:'string'},upload_id:{type:'string'}},required:['filename'],additionalProperties:false}};
const safeName=a=>/^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/.test(a.filename||'')?a.filename:`attachment-${a.id}.${/\.([A-Za-z0-9]{1,8})$/.exec(a.filename||'')?.[1]||'bin'}`;

async function reserve(bridge,file,expires){
  const id=crypto.randomUUID();
  await bridge.sql('DELETE FROM file_uploads WHERE expires_at<?',Date.now()).run();
  const saved=await bridge.sql(`INSERT INTO file_uploads(id,principal_id,token_hash,filename,size,expires_at)
    SELECT ?,?,'internal-peer',?,?,? WHERE (SELECT COALESCE(SUM(size),0) FROM file_uploads WHERE expires_at>?) + ? <= 134217728`,id,await principal(bridge.env),file.filename,file.size,expires+300000,Date.now(),file.size).run();
  check(saved.meta.changes,'Temporary attachment quota is full',409);return id;
}
async function storeStream(bridge,id,stream,size){
  const reader=stream.getReader();let pending=new Uint8Array(0),total=0,index=0;const digests=[];
  const save=async bytes=>{const digest=await sha(bytes);digests.push(digest);await bridge.sql('INSERT INTO file_chunks VALUES(?,?,?,?)',id,index++,digest,bytes.buffer.slice(bytes.byteOffset,bytes.byteOffset+bytes.byteLength)).run();};
  try{
    while(true){const {done,value}=await reader.read();if(done)break;total+=value.length;check(total<=size,'Attachment size changed',413);
      const bytes=new Uint8Array(pending.length+value.length);bytes.set(pending);bytes.set(value,pending.length);
      let offset=0;while(bytes.length-offset>=CHUNK_BYTES){await save(bytes.subarray(offset,offset+CHUNK_BYTES));offset+=CHUNK_BYTES;}pending=bytes.slice(offset);
    }
    check(total===size,'Attachment download was truncated',502);if(pending.length)await save(pending);
    return sha(JSON.stringify([size,digests]));
  }finally{await reader.cancel().catch(()=>{});}
}
export async function stagePeerFiles(bridge,row,args,expires){
  const ids=args.attachment_ids||[];
  check(Array.isArray(ids)&&ids.length<=10&&ids.every(id=>typeof id==='string')&&new Set(ids).size===ids.length,'Invalid attachment IDs');
  const generated=await prepareFiles(bridge,args.files||[]),sources=[];
  if(ids.length){
    const content=await requestContent(bridge,row),messages=new Map();
    for(const id of ids){
      const original=content.message.attachments.find(a=>a.id===id);check(original,'Attachment does not belong to this request',404);
      const attachment=await currentAttachment(bridge,original,messages);
      check(attachment.size>0,'Attachment is empty',413);
      sources.push({filename:safeName(attachment),size:attachment.size,mime:attachment.content_type||'application/octet-stream',url:attachment.url});
    }
  }
  const files=[...generated,...sources];check(files.length<=10,'Attach at most 10 files');
  check(files.reduce((n,f)=>n+f.size,0)<=LARGE_FILE_BYTES,'Total attachments exceed 25 MiB',413);
  check(new Set(files.map(f=>f.filename.toLowerCase())).size===files.length,'Filenames must be unique');
  const staged=[];
  try{
    for(const file of files){
      const id=await reserve(bridge,file,expires);staged.push({filename:file.filename,size:file.size,mime:file.mime,upload_id:id});
      let contentHash;
      if(file.upload_id){
        const copied=await bridge.sql(`INSERT INTO file_chunks SELECT ?,chunk_index,digest,bytes FROM file_chunks WHERE upload_id=?
          AND EXISTS(SELECT 1 FROM file_uploads WHERE id=? AND principal_id=? AND state='ready' AND expires_at>?)`,id,file.upload_id,file.upload_id,await principal(bridge.env),Date.now()).run();
        const size=await bridge.sql('SELECT COALESCE(SUM(length(bytes)),0) AS n FROM file_chunks WHERE upload_id=?',id).first();
        check(copied.meta.changes===Math.ceil(file.size/CHUNK_BYTES)&&size.n===file.size,'Upload expired during staging',409);contentHash=file.content_hash;
      }else{
        let stream=file.blob?.stream();
        if(file.url){const response=await bridge.fetch(file.url,{redirect:'error',signal:AbortSignal.timeout(30000)});check(response.ok&&response.body,'Attachment download failed',502);stream=response.body;}
        contentHash=await storeStream(bridge,id,stream,file.size);
      }
      await bridge.sql("UPDATE file_uploads SET state='ready',content_hash=? WHERE id=?",contentHash,id).run();staged.at(-1).content_hash=contentHash;
    }
    return staged;
  }catch(error){await discardPeerFiles(bridge,staged);throw error;}
}
export async function discardPeerFiles(bridge,files){
  for(const file of files)await bridge.sql(`DELETE FROM file_uploads WHERE id=? AND token_hash='internal-peer' AND NOT EXISTS(
    SELECT 1 FROM peer_outbox o,json_each(o.files) f WHERE o.state IN ('queued','held','sending') AND json_extract(f.value,'$.upload_id')=file_uploads.id)`,file.upload_id).run();
}
export async function readyPeerFiles(bridge,files){
  for(const file of files){const row=await bridge.sql("SELECT size,content_hash FROM file_uploads WHERE id=? AND principal_id=? AND state='ready' AND expires_at>?",file.upload_id,await principal(bridge.env),Date.now()).first();check(row&&row.size===file.size&&row.content_hash===file.content_hash,'Queued attachment unavailable',409);}
  return files;
}
