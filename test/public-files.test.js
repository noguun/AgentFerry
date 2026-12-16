import test from 'node:test';
import assert from 'node:assert/strict';
import {inspect} from '../scripts/check-public.mjs';

test('publication checks cover docs, config, images and locally supplied identifiers without echoing values',()=>{
  const scan=(text,path='docs/guide.md',deny=[])=>inspect(path,Buffer.from(text),deny);
  for(const text of ['ghp_'+'a'.repeat(36),'API_KEY='+crypto.randomUUID(),
    ['sample','private.test'].join('@'),['/home','tester','checkout'].join('/'),
    ['https://bot','personal','workers.dev'].join('.'),crypto.randomUUID(),['87654321','8765432100'].join('')]) {
    const result=scan(text);
    assert.ok(result && !result.includes(text));
  }
  assert.equal(scan('','backup.sql'),'local file');
  assert.equal(scan('','wrangler.selfhost.jsonc'),'local file');
  assert.equal(scan('','docs/Personal.md',['personal']),'local deny list');
  assert.equal(scan('Read sample-host','README.md',['sample-host']),'local deny list');
  assert.equal(scan('Sample at bridge.example.org'),undefined);
  assert.equal(scan('<svg><metadata>test</metadata></svg>','file.svg'),'SVG metadata or embedded content');
  assert.equal(inspect('file.png',Buffer.from('89504e470d0a1a0a000000007445587400000000','hex')),'image metadata');
  assert.equal(inspect('file.bin',Buffer.from([255])),'unreviewed binary');
});
