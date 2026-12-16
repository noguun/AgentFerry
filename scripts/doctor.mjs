// Offline preflight. Never echo parsed values or parser errors containing input.
import { textFor } from '../src/language.js';
import { readFileSync } from 'node:fs';
import { parseArgs, parseEnv } from 'node:util';
import { pathToFileURL } from 'node:url';
import { readDeploymentConfig, validateDeployment } from './check-deploy.mjs';

export function inspectSecrets(profiles, contents, t=textFor({})) {
  const keys = [...profiles.values()].flatMap(p => [p.token, p.key, p.poll]);
  const values = parseEnv(contents);
  const issues = [];
  const seen = new Map();
  for (const key of keys) {
    const value = values[key]?.trim();
    if (!value) issues.push(t('Missing or empty: ','未設定または空の値です。') + key);
    else if (['local-bot','local-key','local-poll','REPLACE_ME'].includes(value)) issues.push(t('Replace demo value: ','サンプル値を置き換えてください。') + key);
    else if ([...profiles.values()].some(p=>p.key===key && p.auth!=='bearer') && (value.length<32 || value.length>256)) issues.push(t('Use a 32–256 character OAuth owner key: ','OAuth所有者キーには32〜256文字を使ってください。')+key);
    else if (seen.has(value)) issues.push(t('Use distinct secrets: ','秘密値を別々にしてください。') + seen.get(value) + ' / ' + key);
    else seen.set(value, key);
  }
  if (Object.keys(values).some(key => !keys.includes(key))) {
    issues.push(t('Unexpected variables. Keep only the listed keys before running secret bulk.','想定外の変数があります。secret bulkの実行前に一覧にあるキーだけを残してください。'));
  }
  return issues;
}

function run() {
  const {values} = parseArgs({ options: {
    lang: {type:'string'},
    config: { type:'string', default:'wrangler.selfhost.jsonc' },
    secrets: { type:'string', default:'.dev.vars' }
  }});
  if (values.lang && !['en','ja'].includes(values.lang)) throw new Error();
  let config, profiles;
  let t=textFor({},values.lang);
  try {
    config = readDeploymentConfig(values.config);
  } catch {
    console.error(t('Cannot read configuration. Save plain JSON from /setup/ as wrangler.selfhost.jsonc or pass --config FILE.','設定を読み込めません。/setup/ で保存したJSONをwrangler.selfhost.jsoncに置くか --config FILE を指定してください。'));
    return 1;
  }
  try {
    t=textFor(config?.vars ?? {},values.lang);
    profiles = validateDeployment(config,{remote:true});
  } catch (error) {
    // Only the deployment validator's static messages are safe to print.
    const message = error.message;
    if (error.ja) console.error(t(message,error.ja));
    else if (message.startsWith('Replace example')) console.error(t('Replace the sample origin, Discord IDs, public key and D1 ID before deployment.','配備前にサンプルのオリジン、Discord ID、公開鍵、D1 IDを置き換えてください。'));
    else if (message.startsWith('Use secret bindings')) console.error(t('Move credentials out of the configuration into .dev.vars.','認証情報を設定ファイルから .dev.vars に移してください。'));
    else if (message.startsWith('Bind a distinct')) console.error(t('Assign a unique D1 database and binding to every bot.','Botごとに別のD1データベースとバインディングを指定してください。'));
    else console.error(t('Invalid Worker configuration. Check the HTTPS origin, agent paths, Discord IDs and bindings against wrangler.example.jsonc.','設定が無効です。HTTPSオリジン、Botのパス、Discord ID、バインディングをwrangler.example.jsoncと照合してください。'));
    return 1;
  }
  for (const p of profiles.values()) {
    console.log(p.id+' ('+p.transport+')  '+p.db+'  '+[p.token,p.key,p.poll].join(', '));
  }
  let issues;
  try {
    issues = inspectSecrets(profiles, readFileSync(values.secrets,'utf8'),t);
  } catch {
    console.error(t('Cannot read secrets. Create .dev.vars from the setup template or pass --secrets FILE.','秘密値ファイルを読み込めません。テンプレートから .dev.vars を作成するか --secrets FILE を指定してください。'));
    return 1;
  }
  for (const issue of issues) console.error(issue);
  if (issues.length) return 1;
  console.log(t('Offline checks passed. No credentials or remote services were tested.','オフライン検査に合格しました。実際の認証と外部サービスは未検証です。'));
  return 0;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href===import.meta.url) {
  try { process.exitCode = run(); }
  catch { console.error('Usage: npm run doctor -- [--lang en|ja] [--config FILE] [--secrets FILE]'); process.exitCode = 1; }
}
