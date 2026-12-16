const description=(en,ja)=>({description:en,description_localizations:{ja}});
export const taskCommand = {
  name: 'task', ...description('Send a task to the bot','Botに依頼する'), type: 1,
  options: [
    { name: 'text', ...description('Task description','依頼内容'), type: 3, required: true },
    { name: 'file', ...description('File to attach','添付ファイル'), type: 11, required: false }
  ]
};

export function taskCommandFor(agent='bridge',label) {
  const name=Array.from(label || agent[0].toUpperCase()+agent.slice(1)).slice(0,40).join('');
  return {...taskCommand,...description('Send a task to '+name,name+'に依頼する')};
}
export function isCommandOwner(env) {
  return env.BRIDGE_COMMAND_OWNER===true || env.BRIDGE_COMMAND_OWNER==='true';
}

const textOption = (name, en, ja, required = false) => ({ type: 3, name, ...description(en,ja), required });
const targetOption = textOption('target','Bot ID. Omit for all bots','対象BotのID（省略時はすべて）');
const requestOption = textOption('id', 'Task ID or original message ID','対象の依頼IDまたは元メッセージID');
const sub = (name, en, ja, options = []) => ({ type: 1, name, ...description(en,ja), options });
export const bridgeCommand = {
  name: 'bridge', ...description('Manage tasks and intake','AgentFerryの作業と受付を操作する'), type: 1,
  options: [
    sub('help','Show available commands','使える操作を表示'), sub('status','Show bridge and task status','稼働・作業状況を表示',[requestOption,targetOption]),
    sub('queue','Show open tasks in this channel, oldest first','このチャンネルの未完了の依頼を古い順に表示',[
      targetOption,{type:4,name:'page',...description('Page number, starting at 1','ページ番号（1から開始）'),min_value:1,max_value:10000}
    ]),
    sub('doctor','Check connections and deployment','接続と配備を診断',[targetOption]), sub('pause','Pause new tasks in this channel','このチャンネルの新規受付を一時停止',[targetOption]),
    sub('resume','Resume new tasks in this channel','このチャンネルの新規受付を再開',[targetOption]), sub('stop','Stop a task or conversation in this channel','このチャンネルの依頼・会話を停止',[requestOption,targetOption]),
    sub('lead','Set the topic lead','話題の担当を設定', [textOption('agent','Lead bot ID or auto to reset','担当BotのID（autoで解除）',true),textOption('topic','First message ID in the topic. Required outside a thread','話題の先頭メッセージID（スレッド外では必須）')])
  ]
};
export function guildCommands(agent,owner,label) {
  const commands=[taskCommandFor(agent,label)];
  if (isCommandOwner({BRIDGE_AGENT:agent,BRIDGE_COMMAND_OWNER:owner})) commands.push(bridgeCommand);
  return commands;
}
// Explicit setup reconciles the commands for this application and guild.
export async function registerGuildCommands(env,discord) {
  const owner=isCommandOwner(env);
  const path=`/applications/${env.DISCORD_APPLICATION_ID}/guilds/${env.DISCORD_GUILD_ID}/commands`;
  const outcome={};
  for (const definition of guildCommands(env.BRIDGE_AGENT,owner,env.BRIDGE_AGENT_LABEL)) {
    const command=await discord(path,{method:'POST',body:JSON.stringify(definition)});
    if (typeof command?.id!=='string') throw Object.assign(new Error('Discord returned an invalid command response'),{status:502});
    if (definition.name==='task') Object.assign(outcome,{task_registered:true,command_id:command.id});
    else outcome.bridge_registered=true;
  }
  if (!owner) {
    const existing=await discord(path);
    const stale=existing.find(command=>command.type===1 && command.name===bridgeCommand.name &&
      [bridgeCommand.description,bridgeCommand.description_localizations.ja].includes(command.description) && command.options?.some(option=>option.name==='pause'));
    if (stale && /^[1-9]\d{0,19}$/.test(stale.id)) {
      try { await discord(path+'/'+stale.id,{method:'DELETE'}); }
      catch(error) { if (error.discordStatus!==404) throw error; }
      outcome.bridge_removed=true;
    }
  }
  return outcome;
}
const registrations = new WeakMap();
export async function registrationHealth(bridge) {
  const {env}=bridge;
  if (!env.BRIDGE_COMMAND_REVISION || !isCommandOwner(env)) return undefined;
  const revision=env.BRIDGE_COMMAND_REVISION;
  if (registrations.get(env.DB)?.revision===revision && registrations.get(env.DB).state==='registered') return {revision,state:'registered'};
  try {
    const saved=await bridge.sql('SELECT ready FROM command_registration WHERE revision=?',revision).first();
    return {revision,state:saved?.ready?'registered':saved?'retry_pending':'pending'};
  } catch { return {revision,state:'unavailable'}; }
}
export async function ensureBridgeCommand(bridge) {
  const {env} = bridge, revision = env.BRIDGE_COMMAND_REVISION;
  if (!revision || !isCommandOwner(env)) return;
  const prior = registrations.get(env.DB), now = Date.now();
  if (prior?.revision === revision && (prior.state === 'registered' || prior.next > now)) return;
  const state = { revision, state:'waiting', next:now + 60000 };
  registrations.set(env.DB,state);
  try {
    const known = await bridge.sql('SELECT ready,next_attempt_at FROM command_registration WHERE revision=?',revision).first();
    if (known?.ready) { state.state = 'registered'; return; }
    const retryAt = now + 300000;
    if (known?.next_attempt_at > now) { state.next = known.next_attempt_at; return; }
    const lease = await bridge.sql(`INSERT INTO command_registration(revision,next_attempt_at) VALUES(?,?)
      ON CONFLICT(revision) DO UPDATE SET next_attempt_at=excluded.next_attempt_at
      WHERE ready=0 AND next_attempt_at<=?`,revision,retryAt,now).run();
    if (!lease.meta.changes) return;
    state.next = retryAt;
    const result = await bridge.discord(`/applications/${env.DISCORD_APPLICATION_ID}/guilds/${env.DISCORD_GUILD_ID}/commands`,
      {method:'POST',body:JSON.stringify(bridgeCommand)});
    if (!result?.id) throw new Error('Command registration missing ID');
    await bridge.sql('UPDATE command_registration SET ready=1 WHERE revision=?',revision).run();
    state.state = 'registered';
  } catch { state.state = 'retry_pending'; console.warn('bridge_command_registration_deferred'); }
}
