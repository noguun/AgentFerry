// Scan the index, including staged changes, without checking out paths or printing input.
import {isUtf8} from 'node:buffer';
import {execFileSync} from 'node:child_process';
import {existsSync,readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {ciRange,maintainer,publicIdentity,publicTrailers} from './public-identity.mjs';

const rules = [
  ['credential', /(?:gh[pousr]_|github_pat_|sk-(?:proj-)?|whsec_)[\w/+=-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|[\w-]{23,28}\.[\w-]{6}\.[\w-]{27,}/],
  ['credential assignment', /(?:BOT_TOKEN|API_KEY|MCP_TOKEN|POLL_TOKEN|CLIENT_SECRET|ACCESS_TOKEN|PASSWORD)["']?\s*[:=]\s*["']?(?!process\.env\.)[A-Za-z0-9+_/.=-]{20,}|Bearer [\w.-]{25,}/i],
  ['webhook', /discord(?:app)?\.com\/api\/(?:v\d+\/)?webhooks\/\d+\//i],
  ['local path', /(?:^|[\s"'=(])(?:\/(?:home|Users)\/[^/\s]+\/|[a-z]:[\\/]Users[\\/][^\\/\s]+[\\/])/im],
  ['address', /\b(?:192\.168\.\d+|10\.\d+\.\d+|172\.(?:1[6-9]|2\d|3[01])\.\d+)\.\d+\b/],
  ['deployment host', /\b(?!your-worker\.your-subdomain\.|bridge-staging\.example\.)(?<![\w.-])[\w-]+\.[\w-]+\.workers\.dev\b|[\w-]+\.trycloudflare\.com\b/i],
  ['account identifier', /\b[a-f0-9]{32}\b/i],
  ['database or tunnel identifier', /\b(?!(?:ab|00)000000-0000-4000-8000-00000000000[123]\b)[a-f\d]{8}-(?:[a-f\d]{4}-){3}[a-f\d]{12}\b/i],
  ['email', /(?<![\w./+-])[\w.+-]+@(?![\w.-]*\.example\b|example\.(?:org|com|invalid)\b|users\.noreply\.github\.com\b)[\w.-]+\.[a-z]{2,}\b/i],
  ['private repository address', /(?:git@[\w.-]+:|https:\/\/[^/\s]+:[^/\s]+@)[\w.-]+\/[\w.-]+\.git\b/i]
];
const sampleNumber=/^(?:(\d)\1+|1234567890123456[7](?:8[1-4]?)?|67890{12,14}[12]?|10{18}1|1844674407370955[1]61[56])$/;
const localFile=/(?:^|\/)(?:\.env(?:\..*)?|\.dev\.vars.*|\.public-deny|wrangler[^/]*\.(?:jsonc?|toml)|[^/]+\.(?:sqlite\w*|db|dump|bak|bundle|pem|key|p12|log|sql|zip|gz|tar))$/i;
const examples=/^(?:wrangler\.example\.jsonc|\.dev\.vars(?:\.selfhost)?\.example|\.env\.example|migrations\/\d{4}_[a-z0-9_]+\.sql)$/;
const pngHeader=Buffer.from('89504e470d0a1a0a','hex');
function pngIssue(bytes) {
  if(!bytes.subarray(0,8).equals(pngHeader)) return 'unknown image';
  let pos=8;
  while(pos+12<=bytes.length) {
    const type=bytes.toString('ascii',pos+4,pos+8);
    pos+=12+bytes.readUInt32BE(pos);
    if(type==='IEND' && pos===bytes.length) return;
    if(!['IHDR','PLTE','tRNS','IDAT','sRGB','gAMA','cHRM','pHYs'].includes(type)) return 'image metadata';
  }
  return 'invalid image';
}

export function inspect(path,bytes,deny=[]) {
  if(localFile.test(path) && !examples.test(path)) return 'local file';
  const image=path.toLowerCase().endsWith('.png');
  if(image) {
    const issue=pngIssue(bytes);
    if(issue) return issue;
  }
  if(!image && (bytes.includes(0) || !isUtf8(bytes))) return 'unreviewed binary';
  let text=path+'\n'+(image?'':bytes.toString());
  if(deny.some(word=>word && text.toLowerCase().includes(word.toLowerCase()))) return 'local deny list';
  if(path.endsWith('.svg') && /<(?:metadata|script|image|foreignObject)\b/i.test(text)) return 'SVG metadata or embedded content';
  // A private-address rejection case and URL credentials in parser tests.
  if(path==='test/setup-config.test.js') text=text.replace(/https:\/\/10\.0\.0\.1\/a/g,'');
  if(path.startsWith('test/')) text=text.replace(/https:\/\/(?:user:password@cdn\.discordapp\.com|u:p@chatgpt\.com)\//g,'');
  if(path==='package-lock.json') text=text.replace(/"version": "\d+\.\d+\.\d+"/g,'');
  for(const [,id] of text.matchAll(/(?<!\w)(\d{17,20})(?!\w)/g)) if(!sampleNumber.test(id)) return 'Discord identifier';
  return rules.find(([,pattern])=>pattern.test(text))?.[0];
}
function git(...args) {
  return execFileSync('git',args,{maxBuffer:32*1024*1024,stdio:['ignore','pipe','ignore']});
}
function checkIndex(deny) {
  const entries=git('ls-files','--stage','-z').toString().split('\0').filter(Boolean);
  if(!entries.length) throw new Error();
  let failures=0;
  for(const [index,entry] of entries.entries()) {
    const [mode,oid,stage]=entry.slice(0,entry.indexOf('\t')).split(' ');
    const path=entry.slice(entry.indexOf('\t')+1);
    const reason=stage!=='0'||!/^100(?:644|755)$/.test(mode) ? 'unmerged or non-file entry' : inspect(path,git('cat-file','blob',oid),deny);
    if(reason) {
      failures++;
      console.error('Review indexed file #'+(index+1)+' ('+reason+').');
    }
  }
  if(failures) return false;
  console.log('Checked '+entries.length+' indexed files.');
  return true;
}

const zero = '0'.repeat(40);
function checkCommits({base,head,ownerOnly,release=false},deny) {
  if(![base,head].every(sha=>/^[a-f0-9]{40}$/.test(sha))) throw new Error();
  const range = base===zero ? head : base+'..'+head;
  // Lowercase %an/%cn report the original identity even with a .mailmap.
  const log=git('--no-replace-objects','log','--no-show-signature','-z',
    '--format=%an <%ae>%x00%cn <%ce>%x00%B',range,'--').toString();
  if(!log) return true;
  const fields=log.slice(0,-1).split('\0');
  if(fields.length%3) throw new Error();
  for(let i=0;i<fields.length;i+=3) {
    const [author,committer,message]=fields.slice(i,i+3);
    const requireOwner=ownerOnly || (release && i===0);
    if(!publicIdentity(author,requireOwner) || !publicIdentity(committer,requireOwner) ||
       !publicTrailers(message) || inspect('commit',Buffer.from(fields.slice(i,i+3).join('\n')),deny)) {
      console.error('Review commit #'+(i/3+1)+' (newest first). Check author, committer, message and credits.');
      return false;
    }
  }
  console.log('Checked '+fields.length/3+' commits.');
  return true;
}

function check() {
  const deny=existsSync('.public-deny')?readFileSync('.public-deny','utf8').split(/\r?\n/).map(v=>v.trim()).filter(Boolean):[];
  const [mode,file]=process.argv.slice(2);
  if(mode==='--pre-push') {
    for(const line of readFileSync(0,'utf8').split('\n').filter(Boolean)) {
      const [,head,,base]=line.split(' ');
      if(head!==zero && !checkCommits({base,head,ownerOnly:true},deny)) return false;
    }
    return true;
  }
  if(!checkIndex(deny)) return false;
  if(!mode) return true;
  if(mode==='--ci') {
    const event=JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH,'utf8'));
    return checkCommits(ciRange(event),deny);
  }
  if(mode!=='--release' && mode!=='--commit-msg') throw new Error();
  for(const variable of ['GIT_AUTHOR_IDENT','GIT_COMMITTER_IDENT']) {
    if(!git('var',variable).toString().startsWith(maintainer+' ')) {
      console.error('Check the maintainer name and GitHub noreply address for '+variable+'.');
      return false;
    }
  }
  if(mode==='--commit-msg') {
    const message=readFileSync(file);
    if(!inspect('commit',message,deny) && publicTrailers(message.toString())) return true;
    console.error('Review the commit message and credit trailers.');
    return false;
  }
  const name=git('config','--local','user.name').toString().trim();
  const email=git('config','--local','user.email').toString().trim();
  if(name+' <'+email+'>'!==maintainer || git('status','--porcelain').length) {
    console.error('Review release identity and working tree.');
    return false;
  }
  const head=git('rev-parse','HEAD').toString().trim();
  return checkCommits({base:zero,head,release:true},deny);
}
if(process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try { process.exitCode=check()?0:1; }
  catch { console.error('Publication check could not finish. Review the Git index and local configuration.'); process.exitCode=1; }
}
