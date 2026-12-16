import {readFileSync,readdirSync} from 'node:fs';

// Mirror the modules bundled by Wrangler for isolated workerd tests.
export function runtimeModules() {
  const sources=readdirSync(new URL('../src/',import.meta.url))
    .filter(file=>file.endsWith('.js')).map(file=>'src/'+file);
  sources.push('public/setup/oauth-config.js');
  return Object.fromEntries(sources.map(path=>[path,{
    type:'esm', contents:readFileSync(new URL('../'+path,import.meta.url),'utf8')
  }]));
}
