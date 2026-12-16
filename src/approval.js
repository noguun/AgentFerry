import { textFor } from './language.js';
import { approvalFooter } from './discord-footers.js';
const english={delete_message:'Delete message',set_member_role:'Change role',set_member_ban:'Change ban',set_member_timeout:'Change timeout'};
const labels = {
  delete_message:'メッセージ削除', set_member_role:'ロール変更', set_member_ban:'BAN設定変更', set_member_timeout:'タイムアウト変更'
};
export const needsApproval = name => Object.hasOwn(labels,name);
const check = (ok,msg) => { if (!ok) throw Object.assign(new Error(msg),{status:409}); };
const pending = (id,t) => ({ applied:false, approval_pending:true, approval_id:id,
  instructions:t('The owner can approve in Discord. Leave this request open. Do not repeat the action or poll for approval.','所有者はDiscordで承認できます。依頼を開いたまま待ち、操作の再実行や承認の定期照会はしないでください。') });

export async function approvalFor(bridge, row, name, args, key) {
  const t=textFor(bridge.env,JSON.parse(row.payload).locale);
  const now = Date.now(), id = crypto.randomUUID();
  const {claim_token} = args;
  const keys = name === 'delete_message' ? ['channel_id','message_id'] : name === 'set_member_role'
    ? ['user_id','role_id','added'] : name === 'set_member_ban' ? ['user_id','banned'] : ['user_id','until'];
  const data = Object.fromEntries([...keys,'reason'].map(field=>[field,args[field]]));
  const existing = await bridge.sql('SELECT * FROM operation_approvals WHERE request_id=? AND action_key=? AND revision=?',row.id,key,row.revision).first();
  if (bridge.executingApproval) {
    check(existing?.id===bridge.executingApproval.id && existing.state==='approved' && existing.expires_at>now,
      t('Task changed after approval. No action taken.','承認後に依頼が変更されました。操作は実行されませんでした。'));
  }
  if (existing && existing.expires_at > now) {
    check(existing.state !== 'denied','This operation was declined by the owner');
    if (existing.state === 'approved') {
      check(existing.args===JSON.stringify(data),'The approved operation parameters have changed');
      return {authorized:existing.id};
    }
    return pending(existing.id,t);
  }
  check(existing?.state !== 'denied','This operation was declined by the owner');
  const end = now + 15 * 60000;
  const reserved = await bridge.sql(`INSERT INTO operation_approvals(id,request_id,action_key,revision,name,args,channel_id,user_id,expires_at,state)
    SELECT ?,id,?,revision,?,?,?,?,?, 'pending' FROM requests WHERE id=? AND status='claimed' AND claim_token=?
      AND lease_until>? AND revision=? AND revision=read_revision AND cancelled_at IS NULL AND source IN ('message','interaction')
    ON CONFLICT(request_id,action_key,revision) DO UPDATE SET id=excluded.id,state='pending',expires_at=excluded.expires_at,args=excluded.args
      WHERE operation_approvals.expires_at<=? AND operation_approvals.state!='denied'`, id,key,name,JSON.stringify(data),row.channel_id,row.user_id,end,
    row.id,claim_token,now,row.revision,now).run();
  if (!reserved.meta.changes) {
    const current = await bridge.sql('SELECT id,state,expires_at FROM operation_approvals WHERE request_id=? AND action_key=? AND revision=?',row.id,key,row.revision).first();
    check(current?.expires_at>now && current.state!=='denied','Request changed or claim expired before approval');
    return pending(current.id,t);
  }
  const target = t(name==='delete_message' ? `Message ${args.message_id} in channel ${args.channel_id}`
    : name==='set_member_role' ? `${args.added?'Grant':'Remove'} role ${args.role_id} · user ${args.user_id}`
    : name==='set_member_ban' ? `${args.banned?'Ban':'Unban'} user ${args.user_id}`
    : `User ${args.user_id} · ${args.until || 'Clear timeout'}`,
    name === 'delete_message' ? `チャンネル ${args.channel_id} の投稿 ${args.message_id}`
    : name === 'set_member_role' ? `ユーザー ${args.user_id}、ロール ${args.role_id} を${args.added?'付与':'解除'}`
    : name === 'set_member_ban' ? `ユーザー ${args.user_id} のBANを${args.banned?'設定':'解除'}`
    : `ユーザー ${args.user_id}、${args.until || 'タイムアウト解除'}`);
  const button = (decision,label,style) => ({type:2,style,label,custom_id:`bridge:${decision}:${id}`});
  try {
    await bridge.discord(`/channels/${row.channel_id}/messages`,{method:'POST',body:JSON.stringify({
      embeds:[{title:t('Approve action · '+english[name],labels[name]+'の承認'),fields:[{name:t('Target','対象'),value:target},{name:t('Reason','理由'),value:args.reason},
        {name:t('Task · valid for 15 minutes','依頼（15分間有効）'),value:row.id}],footer:{text:approvalFooter}}],
      allowed_mentions:{parse:[]},nonce:id.replaceAll('-','').slice(0,24),enforce_nonce:true,
      components:[{type:1,components:[button('approve',t('Approve','承認'),3),button('deny',t('Deny','拒否'),4)]}]
    })});
  } catch (err) {
    if ([400,401,403,404,405,413,429].includes(err.discordStatus)) {
      await bridge.sql("DELETE FROM operation_approvals WHERE id=? AND state='pending'",id).run();
    }
    throw err;
  }
  return pending(id,t);
}

export async function decideApproval(bridge,data,user) {
  const t=textFor(bridge.env,data.locale || data.guild_locale);
  const match = /^bridge:(approve|deny):([0-9a-f-]{36})$/.exec(data.data?.custom_id || '');
  if (!match || user.id !== bridge.env.DISCORD_USER_ID || data.message?.author?.id !== bridge.env.DISCORD_APPLICATION_ID)
    return t('You cannot approve this operation.','この操作を承認する権限がありません。');
  const [,decision,id] = match;
  const a = await bridge.sql('SELECT * FROM operation_approvals WHERE id=? AND channel_id=? AND user_id=?',id,data.channel_id,user.id).first();
  if (!a || a.expires_at <= Date.now()) return t('Approval expired.','この承認は失効しました。');
  const state = decision==='deny' ? 'denied' : 'approved';
  if (a.state==='pending') {
    const result = await bridge.sql(`UPDATE operation_approvals SET state=? WHERE id=? AND state='pending' AND expires_at>?
      AND EXISTS (SELECT 1 FROM requests WHERE id=operation_approvals.request_id AND user_id=operation_approvals.user_id
      AND source IN ('message','interaction') AND status IN ('claimed','pending') AND cancelled_at IS NULL AND revision=operation_approvals.revision)`,state,id,Date.now()).run();
    if (!result.meta.changes) return t('Task changed, ended or was already handled.','この依頼は変更・終了されたか、既に回答済みです。');
    if (state==='denied') return t('Denied.','拒否しました。');
  } else {
    if (a.state!=='approved' || state!=='approved') return t('This action has already been handled.','この操作には既に回答しています。');
    const action=await bridge.sql('SELECT state FROM request_actions WHERE request_id=? AND action_key=?',a.request_id,a.action_key).first();
    if (action) return action.state==='done' ? t('This action has already been handled.','この操作には既に回答しています。') : t('Already approved. Use /bridge status to check the result.','承認済みです。操作の結果は status で確認できます。');
  }
  const row = await bridge.get(a.request_id);
  if (row.revision!==a.revision || row.cancelled_at || !['pending','claimed'].includes(row.status)) return t('Task changed or ended.','この依頼は変更・終了されました。');
  let token = row.claim_token;
  const temporaryClaim = row.status==='pending' || row.lease_until<=Date.now();
  bridge.executingApproval = {id:a.id,requestId:row.id,revision:a.revision,actionKey:a.action_key,name:a.name};
  try {
    if (temporaryClaim) {
      const claim = await bridge.tool('read_request',{id:row.id,claim:true,detail:'compact'});
      check(claim.claimed,t('The claim changed. Your approval is saved.','現在の担当が切り替わりました。承認内容は保存されています。'));
      token = claim.claim_token;
    }
    const applied = await bridge.tool(a.name,{...JSON.parse(a.args),id:row.id,claim_token:token});
    check(applied.applied,t('Task changed after approval. Check the latest revision.','承認後に依頼が変更されました。最新の依頼を確認してください。'));
  } finally {
    delete bridge.executingApproval;
    // Release only the claim acquired by this click; the agent's original
    // live claim can still carry on with the rest of a multi-action task.
    if (temporaryClaim && token && token!==row.claim_token) await bridge.sql(`UPDATE requests SET lease_until=0 WHERE id=? AND status='claimed' AND claim_token=?
      AND NOT EXISTS (SELECT 1 FROM request_actions WHERE request_id=? AND state='sending')`,row.id,token,row.id).run();
  }
  return t('Completed · '+english[a.name],`${labels[a.name]}を実行しました。`);
}
