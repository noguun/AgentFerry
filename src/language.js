// Only presentation depends on language. Keep IDs, operation names and receipts stable.
export function language(locale, fallback='en') {
  const tag=locale || fallback;
  return /^ja(?:-|$)/i.test(tag) ? 'ja' : 'en';
}

export function textFor(env, locale) {
  return language(locale, env.BRIDGE_LANGUAGE)==='ja' ? (_en,ja)=>ja : en=>en;
}

export function controlNotice(env,control) {
  const t=textFor(env);
  if (control.applied) return control.control==='cancel'
    ? t('Stop requested. An operation already in flight may finish.','停止要求を受け付けました。送信中の処理は完了する場合があります。')
    : t('Added to the task.','依頼に追加しました。');
  return control.reason==='addition_limit'
    ? t('This task has reached its update limit. Start a new task.','この依頼への追加は上限に達しました。新しい依頼として投稿してください。')
    : t('Reply to the original open request to identify the task.','対象を特定できません。進行中の依頼の元投稿へのリプライで指定してください。');
}

export const progressTitle=(env,locale)=>textFor(env,locale)('Task progress','依頼の進捗');
export const isProgressTitle=title=>['Task progress','依頼の進捗'].some(t=>title===t || title?.endsWith(' · '+t));

// Alert keys were used in durable deduplication hashes. Translate at display time.
const alerts = {
  '送信・操作結果の確認が必要':'Verify the message or action result',
  'エージェントへの通知に失敗':'Agent notification failed',
  '引き継ぎの期限切れ':'Handoff expired',
  '3分以上受付待ち':'Waiting for a claim for over 3 minutes',
  '担当エージェントの処理権が期限切れ':'The agent’s claim expired',
  '10分以上相手の結果待ち':'Waiting for a peer for over 10 minutes',
  '引き継ぎ転送の停止':'Handoff delivery stopped',
  'タスクの期限切れ':'Task deadline reached',
  'Discord Bot の認証が拒否されました':'Discord rejected the bot credentials',
  'Discordサーバーへのアクセスが拒否されました':'Discord denied server access',
  'MCP Events 購読が解除されました':'MCP Events subscription removed',
  'MCP Events の通知先が接続を終了しました':'The Events receiver ended the connection',
  'OAuth接続の解除によりMCP Events購読が停止しました':'Revoking OAuth access stopped the Events subscription'
};
export const alertText=(env,reason)=>textFor(env)(Object.hasOwn(alerts,reason)?alerts[reason]:reason,reason);
