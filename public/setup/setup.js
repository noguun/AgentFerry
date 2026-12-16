import { makeConfig, formFromConfig, connections } from './config.js';

const picker=document.querySelector('#ui-language');
const t=(en,ja)=>picker.value==='ja' ? ja : en;
const labels=[...document.querySelectorAll('[data-ja]')].map(node=>[node,node.textContent]);
function localize() {
  document.documentElement.lang=picker.value;
  for(const [node,en] of labels) node.textContent=t(en,node.dataset.ja);
  document.querySelector('#preview').parentElement.setAttribute('aria-label',t('Configuration preview','設定ファイルのプレビュー'));
}
picker.value=new URL(location.href).searchParams.get('lang')==='ja'?'ja':'en';
localize();
const form = document.querySelector('#setup-form');
const agents = document.querySelector('#agents');
const preview = document.querySelector('#preview');
const state = document.querySelector('#preview-state');
const feedback = document.querySelector('#feedback');
const downloadButton = document.querySelector('#download');
const downloadIcon = downloadButton?.querySelector('.download-icon');
const downloadToast = document.querySelector('#download-toast');
const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
const example = {
  workerName: 'atlas-bridge', origin: 'https://atlas.example.org',
  ownerId: '222222222222222222', guildId: '333333333333333333',
  agents: [{ id:'atlas', transport:'hook', applicationId:'111111111111111111',
    publicKey:'0'.repeat(64), databaseId:'00000000-0000-4000-8000-000000000001' }]
};
const exampleText = stringify(makeConfig(example));
let sequence = 0;
let submitted = false;
let shown = '';
let toastTimer;
let invalidAnimation;

function resetDownload() {
  if (toastTimer === undefined) return;
  clearTimeout(toastTimer);
  toastTimer = undefined;
  downloadButton?.removeAttribute('data-started');
  if (downloadIcon) downloadIcon.textContent = '↓';
  if (downloadToast) {
    downloadToast.removeAttribute('data-visible');
    downloadToast.textContent = '';
  }
}
function showDownloadStarted() {
  if (!downloadIcon && !downloadToast) return;
  clearTimeout(toastTimer);
  downloadButton?.setAttribute('data-started', '');
  if (downloadIcon) downloadIcon.textContent = '✓';
  if (downloadToast) {
    downloadToast.setAttribute('data-visible', '');
    downloadToast.textContent = t('Download started','ダウンロードを開始しました');
  }
  toastTimer = setTimeout(resetDownload, 4000);
}

function stringify(config) {
  return JSON.stringify(config, null, 2) + '\n';
}
function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}
function describe(field) {
  const box = field.closest('.field');
  const hint = box.querySelector('small'), error = box.querySelector('.field-error');
  hint.id = field.id + '-hint';
  error.id = field.id + '-error';
  field.setAttribute('aria-describedby', hint.id + ' ' + error.id);
}
function agentField(card, name, title, placeholder, hint, wide = false) {
  const box = element('div', wide ? 'field wide' : 'field');
  const label = element('label', '', title);
  const input = document.createElement(['auth','transport'].includes(name) ? 'select' : name==='clients' ? 'textarea' : 'input');
  input.id = 'agent-' + sequence + '-' + name;
  input.name = name;
  input.required = true;
  label.htmlFor = input.id;
  if (name==='auth') {
    input.append(new Option(t('API key','API キー'),'bearer'),new Option(t('OAuth only','OAuth のみ'),'oauth'),new Option(t('OAuth and API key','OAuth と API キーの併用'),'both'));
  } else if (name === 'transport') {
    input.append(new Option('Hook', 'hook'), new Option('Events', 'events'));
  } else {
    input.placeholder = placeholder;
    input.autocomplete = 'off';
    input.spellcheck = false;
    if (name === 'applicationId') input.inputMode = 'numeric';
  }
  box.append(label, input, element('small', '', hint), element('span', 'field-error'));
  card.querySelector('.fields').append(box);
  describe(input);
}
const planNote = document.querySelector('#plan-note');
const rootChange = document.querySelector('#root-change');
function showPlan(count) {
  if (!planNote) return;
  const text = t('Bots · ','')+count+t(' · D1 query limit per invocation across all bots is 50 on Free and 1,000 on Paid. ',' Bot · D1 は全 Bot 合計で 1 回の実行につき Free 50 回、Paid 1,000 回まで。')+
    (count>=4 ? t('Four bots used 66 queries idle and 758 with 20 new messages in our test. This needs Paid.','4 Bot の計測例は待機中 66 回、20 件流入時 758 回です。この構成では Paid が必要です。') :
     count>=2 ? t('Two idle bots used 33 queries in our test. Activity can exceed Free limits.','2 Bot の待機例は 33 回。負荷や構成次第で Free の上限を超えます。') :
     t('Start with one bot and check usage.','まず 1 Bot で試し、負荷を確認してください。'));
  planNote.classList.toggle('warning',count>=4);
  if (planNote.textContent!==text) planNote.textContent=text;
}

function rootImpact(first, next) {
  const bot = card => read(card,['id','transport']);
  const old = bot(first), current = bot(next);
  const id = value => /^[a-z][a-z0-9_-]*$/.test(value) ? value : t('(unset)','〈未設定〉');
  const before = id(old.id), after = id(current.id);
  const binding = value => value.toUpperCase().replaceAll('-','_')+'_DB';
  const {origin} = read(form,['origin']);
  const base = /^https:\/\/[a-z0-9.-]+$/i.test(origin) ? origin : 'https://〈origin〉';
  const paths = ['/mcp','/interactions',...(current.transport==='hook' ? ['/api/inbox-status'] : [])];
  return [
    t('Removing the first bot changes these endpoints and roles after deployment.','先頭の Bot を削除すると、配備後に次の接続先と担当が変わります。'),
    t('Root, control and room manager · ','ルート・制御・ルーム作成担当：')+before+' → '+after,
    t('Shared D1 · ','共有 D1：')+binding(before)+' → '+binding(after),
    ...paths.map(path => base+'/'+after+path+' → '+base+path),
    t('The original database stays in place. Migrate shared data separately. Review connections and register Discord commands again.','以前の DB は削除されません。共有データは自動移行されません。既存の接続設定と Discord コマンド登録を見直してください。')
  ].join('\n');
}
function addAgent(animate = false) {
  sequence++;
  const card = element('section','agent');
  card.dataset.agent = '';
  const header = element('div','agent-header');
  const title = element('h3');
  title.id = 'agent-' + sequence + '-heading';
  card.setAttribute('aria-labelledby',title.id);
  const remove = element('button','remove',t('Remove','削除'));
  remove.type = 'button';
  remove.dataset.remove = '';
  remove.addEventListener('click', () => {
    if (card === agents.firstElementChild && card.nextElementSibling) {
      const impact = rootImpact(card, card.nextElementSibling);
      if (!confirm(impact+t('\n\nRemove the first bot from this configuration?','\n\n設定から先頭の Bot を削除しますか？'))) return;
      if (rootChange) {
        rootChange.hidden=false;
        rootChange.textContent=t('Changes when you removed the first bot\n','削除時点の変更内容\n')+impact;
      }
    }
    resetDownload();
    card.remove();
    render();
    document.querySelector('#add-agent').focus();
  });
  header.append(title, element('span','route'), remove);
  card.append(header, element('div','fields'));
  agentField(card,'id',t('Bot ID','担当 ID'),'atlas',t('Start the bot ID with a lowercase letter.','英小文字で始まる Bot の識別名'));
  agentField(card,'transport',t('New tasks','新着の検出'),'',t('Hook uses polling. Events notifies compatible clients.','Hook は定期取得、Events は対応クライアントへの通知'));
  agentField(card,'auth',t('MCP authentication','MCP 認証'),'',t('In OAuth-only mode the key confirms ownership.','OAuth のみを選ぶと、接続キーは所有者確認に使います。'),true);
  agentField(card,'clients',t('OAuth clients (JSON array)','OAuth クライアント（JSON 配列）'),'[]',
    t('Enter registrations or approved metadata_url values. Never enter secrets. An empty list disables all clients.','事前登録または承認済みの metadata_url を記入します。秘密鍵やトークンは入力しないでください。空の配列は全クライアントを停止します。'),true);
  const clients=card.querySelector('textarea');
  clients.rows=7;
  clients.value='[]';
  const exampleButton=element('button','copy',t('Use local client example','ローカルクライアントの例を入力'));
  exampleButton.type='button';
  exampleButton.addEventListener('click',()=>{
    if (clients.value.trim() && clients.value.trim()!=='[]' && !confirm(t('Replace the current client registrations with the example?','クライアントの登録内容を記入例で置き換えますか？'))) return;
    clients.value=JSON.stringify([{client_id:'local-mcp',client_name:'Local MCP',type:'native',
      redirect_uris:['http://127.0.0.1/callback']}],null,2);
    handleEdit();
    clients.focus();
  });
  clients.closest('.field').append(exampleButton);
  agentField(card,'applicationId','Application ID','111111111111111111','Discord Developer Portal → General Information',true);
  agentField(card,'publicKey','Public Key',t('64 hexadecimal characters','64 桁の 16 進数'),t('Copy the public key from the same page.','同じ画面の Public Key（公開鍵）'),true);
  agentField(card,'databaseId',t('D1 database ID','D1 データベース ID'),'00000000-0000-4000-8000-000000000001',t('Copy the database UUID from Cloudflare D1.','Cloudflare D1 に表示される Database ID（UUID）'),true);
  agents.append(card);
  if (animate && !reducedMotion.matches) {
    card.animate?.([
      { opacity:0, transform:'translateY(6px)' }, { opacity:1, transform:'translateY(0)' }
    ], { duration:200, easing:'ease-out' });
  }
  return card;
}
function read(scope, names) {
  return Object.fromEntries(names.map(name => [name, scope.querySelector('[name="' + name + '"]').value.trim()]));
}
function paint(text) {
  if (text === shown) return;
  shown = text;
  const fragment = document.createDocumentFragment();
  let end = 0;
  for (const match of text.matchAll(/^\s*("(?:[^"\\]|\\.)*")(?=:)/gm)) {
    const start = match.index + match[0].length - match[1].length;
    fragment.append(text.slice(end,start),element('span','key',match[1]));
    end = start + match[1].length;
  }
  fragment.append(text.slice(end));
  preview.replaceChildren(fragment);
}
function render() {
  const cards = [...agents.children];
  showPlan(cards.length);
  const inputs = [...form.querySelectorAll('input,select,textarea')];
  const data = read(form,['workerName','origin','ownerId','guildId','language']);
  if (data.language==='en') delete data.language; // Omission selects the default.
  data.agents = cards.map((card, index) => {
    const agent = read(card,['id','transport','auth','clients','applicationId','publicKey','databaseId']);
    const clients=card.querySelector('textarea');
    clients.closest('.field').hidden=clients.disabled=agent.auth==='bearer';
    card.querySelector('h3').textContent = 'Bot ' + (index + 1);
    card.querySelector('.route').textContent = index === 0 ? t('Root /','ルート /') : '/' + (agent.id || t('bot-id','担当ID'));
    card.querySelector('[data-remove]').hidden = cards.length === 1;
    return agent;
  });
  let text, error, invalidField;
  try { text = stringify(makeConfig(data,picker.value)); }
  catch (e) {
    error = e;
    const scope = Number.isInteger(e.agentIndex) ? cards[e.agentIndex] : form;
    if (e.field && scope) invalidField = [...scope.querySelectorAll('input,select,textarea')].find(input => input.name === e.field);
  }
  let firstInvalid;
  for (const input of inputs) {
    const message = input.disabled ? '' : !input.value.trim() ? t('Complete this field.','この項目を入力してください。') : input === invalidField ? error.message : '';
    const show = message && (submitted || input.dataset.touched);
    input.setAttribute('aria-invalid', show ? 'true' : 'false');
    input.closest('.field').querySelector('.field-error').textContent = show ? message : '';
    if (message && !firstInvalid) firstInvalid = input;
  }
  state.textContent = text ? t('Ready','生成済み') : t('Example','記入例');
  state.classList.toggle('ready', Boolean(text));
  feedback.classList.toggle('error', Boolean(error && submitted));
  const statusMessage = text ? t('Save the downloaded file at the root of your repository.','現在の入力を反映しました。ダウンロードしたファイルをリポジトリ直下に保存してください。') :
    submitted ? error.message : t('Fill in all required fields to replace the example with your configuration.','必須項目を入力すると、記入例が実際の設定に切り替わります。');
  if (feedback.textContent !== statusMessage) feedback.textContent = statusMessage;
  paint(text || exampleText);
  updateConnections(text);
  return {text, firstInvalid};
}

const switcher = document.querySelector('.switcher');
const routes = document.querySelector('#routes');
const fileInput = document.querySelector('#import-config');
const importStatus = document.querySelector('#import-status');
let connectionText;

function showConnections(active) {
  document.querySelector('#show-json').setAttribute('aria-pressed', String(!active));
  document.querySelector('#show-connections').setAttribute('aria-pressed', String(active));
  document.querySelector('.editor').hidden = active;
  document.querySelector('#connections').hidden = !active;
}

function updateConnections(text) {
  if (!switcher || connectionText === text) return;
  connectionText = text;
  switcher.hidden = !text;
  routes.replaceChildren();
  if (!text) return showConnections(false);
  for (const {id, transport, auth, urls, secrets} of connections(JSON.parse(text))) {
    const item = element('section', 'route-card');
    item.append(element('h3', '', id + ' · ' + (transport === 'hook' ? 'Hook' : 'Events')+' · '+({bearer:t('API key','API キー'),oauth:'OAuth',both:t('OAuth + API key','OAuth + API キー')})[auth]));
    for (const [label, url] of Object.entries(urls)) {
      const row = element('div','endpoint');
      const copy = element('button','copy',t('Copy','コピー'));
      copy.type = 'button';
      copy.setAttribute('aria-label', t('Copy '+id+' '+label,id+' の '+label+' をコピー'));
      copy.addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(url);
          copy.textContent = t('Copied','コピー済み');
        } catch { copy.textContent = t('Select manually','手動で選択'); }
        setTimeout(() => { copy.textContent = t('Copy','コピー'); }, 2500);
      });
      row.append(element('small','',label),element('code','',url),copy);
      item.append(row);
    }
    item.append(element('small','',t('Required secret names','必要な環境変数')),element('code','secret-names',secrets.join('\n')));
    routes.append(item);
  }
}
document.querySelector('#show-json')?.addEventListener('click', () => showConnections(false));
document.querySelector('#show-connections')?.addEventListener('click', () => showConnections(true));
document.querySelector('#env-template')?.addEventListener('click', () => {
  if (!connectionText) return;
  const lines = connections(JSON.parse(connectionText)).map(({secrets}) =>
    secrets.map(key => key + '=').join('\n')).join('\n\n');
  download(lines + '\n', 'bridge-secrets.example', 'text/plain');
});

document.querySelector('#open-config')?.addEventListener('click', () => fileInput.click());
fileInput?.addEventListener('change', async () => {
  const file = fileInput.files[0];
  if (!file) return;
  fileInput.value = '';
  importStatus.classList.remove('error');
  let data;
  try {
    if (file.size > 1024 * 1024) throw new Error();
    data = formFromConfig(JSON.parse(await file.text()));
  } catch {
    importStatus.classList.add('error');
    importStatus.textContent = t('Choose a configuration generated by this form, up to 1 MB. Your entries are unchanged.','読み込めません。この画面で生成した 1 MB 以下の設定ファイルを選んでください。入力は保持しています。');
    return;
  }
  if (([...form.querySelectorAll('input')].some(input => input.value) || agents.children.length > 1 ||
       form.elements.language.value!=='en' || agents.querySelector('select').value !== 'hook' || agents.querySelector('[name=auth]').value!=='bearer') && !confirm(t('Replace your entries with the configuration from this file?','入力中の設定をファイルの内容で置き換えますか？'))) {
    importStatus.textContent = t('Import cancelled.','読み込みをキャンセルしました。');
    return;
  }
  resetDownload();
  submitted = false;
  agents.replaceChildren();
  if (rootChange) rootChange.hidden=true;
  const fill = (scope, values) => {
    for (const [name, value] of Object.entries(values)) {
      const field = scope.querySelector('[name="' + name + '"]');
      field.value = value;
      delete field.dataset.touched;
    }
  };
  const {agents: bots, ...shared} = data;
  fill(form, {...shared,language:shared.language ?? 'en'});
  for (const bot of bots) fill(addAgent(), bot);
  render();
  importStatus.textContent = bots.length + t(' bot profiles loaded.',' 体の Bot の設定を読み込みました。');
});

picker.addEventListener('change',()=>{
  resetDownload();
  localize();
  importStatus.classList.remove('error');
  // Rebuild only bot controls, retaining all values including partially written JSON.
  const fields=[...agents.children].map(card=>[...card.querySelectorAll('input,select,textarea')].map(input=>[input.name,input.value,input.dataset.touched]));
  agents.replaceChildren();
  for (const entries of fields) {
    const card=addAgent();
    for(const [name,value,touched] of entries){
      const input=card.querySelector('[name="'+name+'"]');
      input.value=value;
      if(touched) input.dataset.touched=touched;
    }
  }
  connectionText=undefined;
  render();
});
for (const input of form.querySelectorAll('input,select')) describe(input);
addAgent();
render();
document.querySelector('#add-agent').addEventListener('click', () => {
  resetDownload();
  const card = addAgent(true);
  render();
  card.querySelector('input').focus();
});
function handleEdit() {
  resetDownload();
  render();
}
form.addEventListener('input', handleEdit);
form.addEventListener('change', handleEdit);
form.addEventListener('focusout', event => {
  if (event.target.matches('input,select,textarea')) {
    event.target.dataset.touched = 'true';
    render();
  }
});
form.addEventListener('submit', event => {
  event.preventDefault();
  submitted = true;
  const {text, firstInvalid} = render();
  invalidAnimation?.cancel();
  if (!text) {
    resetDownload();
    firstInvalid?.focus();
    if (firstInvalid && !reducedMotion.matches) {
      invalidAnimation = firstInvalid.animate?.([
        { transform:'translateX(0)' }, { transform:'translateX(-3px)' },
        { transform:'translateX(3px)' }, { transform:'translateX(-2px)' }, { transform:'translateX(0)' }
      ], { duration:220, easing:'ease-out' });
    }
    return;
  }
  download(text, 'wrangler.selfhost.jsonc', 'application/json');
  showDownloadStarted();
});

function download(text, filename, type) {
  const url = URL.createObjectURL(new Blob([text], {type:type + ';charset=utf-8'}));
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
