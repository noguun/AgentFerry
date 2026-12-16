import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import { validateDeployment } from './check-deploy.mjs';

// Serve the shipped setup assets to an isolated Chromium context, entirely in memory.
const origin = 'https://setup.example.invalid';
const directory = new URL('../public/setup/', import.meta.url);
const assets = new Map((await readdir(directory, { withFileTypes:true }))
  .filter(entry => entry.isFile())
  .map(entry => ['/setup/'+entry.name, fileURLToPath(new URL(entry.name,directory))]));
assets.set('/setup/',assets.get('/setup/index.html'));
const browser = await chromium.launch({
  headless:true, executablePath:process.env.CHROMIUM_EXECUTABLE_PATH || undefined, args:['--no-sandbox']
});
try {
  const context = await browser.newContext({
    viewport:{width:375,height:812}, isMobile:true, hasTouch:true, serviceWorkers:'block'
  });
  const errors = [], unexpected = [];
  await context.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url());
    const path = url.origin===origin && request.method()==='GET' && assets.get(url.pathname);
    if (path) return route.fulfill({path});
    unexpected.push(request.method()+' '+url.href);
    await route.abort();
  });
  await context.routeWebSocket('**/*', socket => {
    unexpected.push('WebSocket '+socket.url());
    socket.close();
  });
  const page = await context.newPage();
  page.on('pageerror', error => errors.push(error.message));
  const downloads = [];
  page.on('download', download => downloads.push(download.suggestedFilename()));
  await page.goto(origin+'/setup/');
  assert.equal(await page.locator('html').getAttribute('lang'),'en');
  assert.equal(await page.title(),'Self-hosting setup · AgentFerry');
  assert.equal(await page.locator('.brand').innerText(),'AgentFerry');
  assert.match(await page.locator('h1').textContent(),/Self-hosting setup/);
  const locale=page.locator('#ui-language');
  await locale.selectOption('ja');
  assert.equal(await page.locator('html').getAttribute('lang'),'ja');
  assert.equal(await page.title(),'セルフホスト設定 · AgentFerry');
  assert.equal(await page.locator('.brand').innerText(),'AgentFerry');
  const field = (scope,name) => scope.locator('[name="'+name+'"]');
  const cards = page.locator('[data-agent]');
  const button = page.locator('#download');
  const toast = page.locator('#download-toast');
  const animation = locator => locator.evaluate(el => el.getAnimations().length>0);
  const addWithMotion = () => page.locator('#add-agent').evaluate(add=>{
    add.click();
    const entering=document.querySelector('#agents').lastElementChild.getAnimations();
    for(const effect of entering) effect.finish();
    return entering.length>0;
  });
  async function edgeClick(locator) {
    await locator.scrollIntoViewIfNeeded();
    const box=await locator.boundingBox(), point={x:box.x+1,y:box.y+box.height/2};
    await page.mouse.move(point.x,point.y);
    await page.mouse.down();
    const held=await locator.evaluate((el,{x,y})=>{
      // Finish the pressed-state transition before hit testing the original point.
      for(const effect of el.getAnimations()) effect.finish();
      return el.matches(':active') && el.contains(document.elementFromPoint(x,y));
    },point);
    await page.mouse.up();
    assert.ok(held,'Pressed button must still cover its left edge');
  }
  async function checkDownloadNotice(started) {
    assert.equal(await page.locator('#download[data-started]').count(),Number(started));
    assert.equal(await page.locator('#download-toast[data-visible]').count(),Number(started));
    assert.equal(await toast.ariaSnapshot(),started ? '- status: ダウンロードを開始しました' : '- status');
  }
  async function downloadFile(expectNotice=true) {
    const [download] = await Promise.all([page.waitForEvent('download'),edgeClick(button)]);
    if(expectNotice) await checkDownloadNotice(true);
    assert.equal(download.suggestedFilename(),'wrangler.selfhost.jsonc');
    return readFile(await download.path(),'utf8');
  }
  const shared = {workerName:'night-shift',origin:'https://night-shift.example.invalid',
    ownerId:'1234567890123456781',guildId:'1234567890123456782'};
  for (const [name,value] of Object.entries(shared)) await field(page,name).fill(value);
  const agents = [
    {id:'luna',transport:'hook',applicationId:'1234567890123456783',publicKey:'ab'.repeat(32),
      databaseId:'00000000-0000-4000-8000-000000000001'},
    {id:'sol',transport:'events',applicationId:'1234567890123456784',publicKey:'cd'.repeat(32),
      databaseId:'00000000-0000-4000-8000-000000000002'}
  ];
  async function fillAgent(card,agent) {
    for (const [name,value] of Object.entries(agent)) {
      if (name==='transport') await field(card,name).selectOption(value);
      else await field(card,name).fill(value);
    }
  }
  await fillAgent(cards.first(),agents[0]);
  assert.equal(await animation(cards.first()),false);
  assert.equal(await addWithMotion(),true);
  await field(cards.nth(1),'id').fill('temporary');
  await page.emulateMedia({reducedMotion:'reduce'});
  assert.equal(await addWithMotion(),false);
  await page.emulateMedia({reducedMotion:'no-preference'});
  assert.equal(await cards.evaluateAll(rows=>rows.some(el=>el.getAnimations().length)),false,
    'Changing motion preferences must not replay earlier card arrivals');
  await fillAgent(cards.nth(2),agents[1]);
  await cards.nth(1).locator('[data-remove]').click();
  assert.equal(await cards.count(),2);
  assert.equal(await field(cards.nth(1),'id').inputValue(),'sol');

  const key = field(cards.nth(1),'publicKey');
  // Sample in the submit handler's task so a short shake cannot finish between assertions.
  async function invalidSubmit(shakes) {
    const result=await key.evaluate(input=>{
      document.querySelector('#download').click();
      const moving=input.getAnimations().filter(a=>a.effect.getKeyframes().some(frame=>frame.transform));
      return {focused:document.activeElement===input, animations:moving.length};
    });
    assert.deepEqual(result,{focused:true,animations:shakes ? 1 : 0});
    await checkDownloadNotice(false);
  }
  await key.fill('broken');
  await invalidSubmit(true);
  await invalidSubmit(true);
  assert.equal(await key.getAttribute('aria-invalid'),'true');
  assert.ok((await page.locator('#feedback').innerText()).trim());
  assert.deepEqual(downloads,[]);
  await key.fill(agents[1].publicKey);
  await checkDownloadNotice(false);
  const contents = await downloadFile();
  await page.emulateMedia({reducedMotion:'reduce'});
  await key.fill('broken');
  await checkDownloadNotice(false);
  await invalidSubmit(false);
  await key.fill(agents[1].publicKey);
  await checkDownloadNotice(false);
  assert.equal(await downloadFile(),contents);
  assert.equal(await animation(button.locator('.download-icon')),false);
  assert.ok(await toast.evaluate(el=>getComputedStyle(el).transitionDuration.split(',').every(v=>parseFloat(v)===0)));
  assert.equal(await downloadFile(),contents);
  await page.emulateMedia({reducedMotion:'no-preference'});
  await edgeClick(page.locator('#add-agent'));
  assert.equal(await cards.count(),3);
  await checkDownloadNotice(false);
  await cards.last().locator('[data-remove]').click();
  assert.equal(await page.locator('#preview').textContent(),contents);
  const config = JSON.parse(contents);
  await page.locator('#show-connections').click();
  assert.equal(await page.locator('.route-card').count(),2);
  assert.equal(await page.locator('.endpoint code').nth(3).textContent(),shared.origin+'/sol/mcp');
  assert.equal(await page.locator('.endpoint code').last().textContent(),shared.origin+'/sol/interactions');
  await page.evaluate(() => {
    Object.defineProperty(navigator,'clipboard',{value:{writeText:text=>{window.copied=text;}}});
  });
  await page.getByRole('button',{name:'sol の MCP をコピー',exact:true}).click();
  assert.equal(await page.evaluate(()=>window.copied),shared.origin+'/sol/mcp');
  const [template] = await Promise.all([page.waitForEvent('download'),page.locator('#env-template').click()]);
  assert.equal(template.suggestedFilename(),'bridge-secrets.example');
  assert.equal(await readFile(await template.path(),'utf8'),
    'LUNA_DISCORD_BOT_TOKEN=\nLUNA_API_KEY=\nLUNA_POLL_TOKEN=\n\nSOL_DISCORD_BOT_TOKEN=\nSOL_MCP_TOKEN=\nSOL_POLL_TOKEN=\n');
  const loadConfig = text => page.locator('#import-config').setInputFiles({
    name:'wrangler.selfhost.jsonc',mimeType:'application/json',buffer:Buffer.from(text)
  });
  await loadConfig(JSON.stringify({...config,extra:'private-setting'}));
  await page.locator('#import-status.error').waitFor();
  assert.equal(await page.locator('#preview').textContent(),contents);
  assert.ok(!(await page.locator('body').innerText()).includes('private-setting'));
  await field(page,'workerName').fill('replacement');
  page.once('dialog',dialog=>dialog.dismiss());
  await loadConfig(contents);
  await page.getByText('読み込みをキャンセルしました。').waitFor();
  assert.equal(await field(page,'workerName').inputValue(),'replacement');
  await page.reload();
  await locale.selectOption('ja');
  await loadConfig(contents);
  await page.getByText('2 体の Bot の設定を読み込みました。').waitFor();
  assert.equal(await page.locator('#preview').textContent(),contents);
  assert.equal(await field(cards.last(),'transport').inputValue(),'events');
  await field(cards.first(),'auth').selectOption('oauth');
  await page.getByRole('button',{name:'ローカルクライアントの例を入力'}).click();
  await field(page,'language').selectOption('ja');
  const selected=await page.locator('#preview').textContent();
  assert.equal(JSON.parse(selected).vars.BRIDGE_LANGUAGE,'ja');
  await locale.selectOption('en');
  assert.equal(await page.locator('#preview').textContent(),selected);
  await field(page,'language').selectOption('en');
  const oauthConfig=JSON.parse(await page.locator('#preview').textContent());
  assert.equal(oauthConfig.vars.AGENTS.luna.OAUTH_CLIENTS[0].client_id,'local-mcp');
  assert.equal(validateDeployment(oauthConfig).get('luna').auth,'oauth');
  await page.reload();
  await locale.selectOption('ja');
  await loadConfig(JSON.stringify(oauthConfig));
  await page.getByText('2 体の Bot の設定を読み込みました。').waitFor();
  assert.equal(await field(cards.first(),'auth').inputValue(),'oauth');
  assert.equal(JSON.parse(await field(cards.first(),'clients').inputValue())[0].type,'native');
  await field(cards.first(),'auth').selectOption('bearer');
  assert.equal(await page.locator('#preview').textContent(),contents);
  await page.locator('#show-connections').click();
  const profiles = validateDeployment(config);
  assert.deepEqual([...profiles.keys()],agents.map(agent=>agent.id));
  assert.equal(config.name,shared.workerName);
  assert.equal(config.vars.SHARED_ORIGIN,shared.origin);
  for (const [i,agent] of agents.entries()) {
    const settings=config.vars.AGENTS[agent.id], profile=profiles.get(agent.id);
    assert.equal(profile.path,i===0 ? '' : '/'+agent.id);
    assert.equal(profile.transport,agent.transport);
    assert.equal(settings.DISCORD_APPLICATION_ID,agent.applicationId);
    assert.equal(settings.DISCORD_PUBLIC_KEY,agent.publicKey);
    assert.equal(settings.DISCORD_USER_ID,shared.ownerId);
    assert.equal(settings.DISCORD_GUILD_ID,shared.guildId);
    assert.equal(config.d1_databases.find(db=>db.binding===profile.db).database_id,agent.databaseId);
  }
  for (const width of [375,1280]) {
    await page.setViewportSize({width,height:812});
    const bounds=await page.evaluate(()=>({viewport:document.documentElement.clientWidth,
      page:document.documentElement.scrollWidth}));
    assert.equal(bounds.viewport,width);
    assert.ok(bounds.page<=width,'Page overflows '+width+'px viewport by '+(bounds.page-width)+'px');
  }
  const plan=page.locator('#plan-note');
  assert.match(await plan.textContent(),/2 Bot.*33 回/);
  for(let n=0;n<2;n++) await addWithMotion();
  assert.match(await plan.textContent(),/4 Bot.*66 回.*758 回.*Paid/);
  for(let n=0;n<2;n++) await cards.last().locator('[data-remove]').press('Enter');
  const removeRoot = async accept => {
    const dialog = page.waitForEvent('dialog');
    const click = cards.first().locator('[data-remove]').press('Enter');
    const prompt = await dialog;
    const message = prompt.message();
    await (accept ? prompt.accept() : prompt.dismiss());
    await click;
    assert.ok(message.includes('luna → sol') && message.includes('LUNA_DB → SOL_DB'));
    for (const path of ['/mcp','/interactions']) {
      assert.ok(message.includes(shared.origin+'/sol'+path+' → '+shared.origin+path));
    }
  };
  await removeRoot(false);
  assert.equal(await page.locator('#preview').textContent(),contents);
  assert.equal(await page.locator('#root-change').isVisible(),false);
  await removeRoot(true);
  const promoted=JSON.parse(await page.locator('#preview').textContent());
  assert.equal(promoted.vars.AGENTS.sol.PATH,'');
  assert.equal(promoted.vars.BRIDGE_SHARED_DB,'SOL_DB');
  assert.equal(promoted.vars.BRIDGE_CONTROL_AGENT,'sol');
  assert.equal(await page.locator('#root-change').isVisible(),true);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  // An already-cached setup document can load the current script and stylesheet.
  const html=await readFile(assets.get('/setup/'),'utf8');
  await page.route(origin+'/setup/',route=>route.fulfill({contentType:'text/html',
    body:html.replace('class="download-icon"','').replace(/<div id="download-toast"[^>]*><\/div>/,'')}));
  await page.reload();
  await locale.selectOption('ja');
  assert.equal(await page.locator('.download-icon,#download-toast').count(),0);
  for (const [name,value] of Object.entries(shared)) await field(page,name).fill(value);
  await fillAgent(cards.first(),agents[0]);
  const legacy=JSON.parse(await downloadFile(false));
  assert.deepEqual([...validateDeployment(legacy).keys()],[agents[0].id]);
  await field(page,'workerName').fill('night-shift-edited');
  assert.equal(JSON.parse(await page.locator('#preview').textContent()).name,'night-shift-edited');
  assert.deepEqual(downloads,[...Array(3).fill('wrangler.selfhost.jsonc'),'bridge-secrets.example','wrangler.selfhost.jsonc']);
  assert.deepEqual(errors,[]);
  assert.deepEqual(unexpected,[]);
  console.log('Setup form verified in Chromium. Agent profiles, validation, download feedback, reduced motion and mobile layout passed offline.');
} finally {
  await browser.close();
}
