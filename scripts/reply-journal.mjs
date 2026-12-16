// Only pending reply text and routing metadata belong here. Never persist keys,
// prompts or claim tokens. The Worker still controls whether a retry is allowed.
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { linkSync, lstatSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

export function replyJournal(directory = join(homedir(),'.agentferry')) {
  function privatePath(path, folder) {
    const stat = lstatSync(path);
    if (!(folder ? stat.isDirectory() : stat.isFile()) ||
        (process.platform!=='win32' && (stat.uid!==process.getuid() || (stat.mode & 0o077)))) {
      throw new Error('Unsafe reply journal permissions');
    }
  }
  return function pending(endpoint, channel, id, revision) {
    mkdirSync(directory,{recursive:true,mode:0o700});
    privatePath(directory,true);
    const delivery_id='first-reply:'+id+':'+revision;
    const route={endpoint,channel_id:channel,id,revision,delivery_id,destination:'request'};
    const digest=createHash('sha256').update(JSON.stringify(route)).digest('hex');
    const file=join(directory,digest+'.json');
    function read() {
      try { privatePath(file,false); }
      catch (error) { if (error.code==='ENOENT') return null; throw error; }
      const saved=JSON.parse(readFileSync(file,'utf8'));
      if (!Object.entries(route).every(([k,v])=>saved?.[k]===v) ||
          typeof saved.text!=='string' || !saved.text.trim() || saved.text.length>2000) {
        throw new Error('Invalid pending reply');
      }
      return saved.text;
    }
    function save(text) {
      const temp=join(directory,randomUUID()+'.tmp');
      writeFileSync(temp,JSON.stringify({...route,text}),{flag:'wx',mode:0o600,flush:true});
      try {
        // Publish atomically without replacing a reply from another process.
        linkSync(temp,file);
      } catch (error) {
        if (error.code!=='EEXIST' || read()!==text) throw error;
      } finally { unlinkSync(temp); }
    }
    return {delivery_id,read,save,confirmed:()=>unlinkSync(file)};
  };
}
