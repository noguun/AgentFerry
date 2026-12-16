import { checkConversationSource } from './conversation-source.js';
import { conversationPolicy } from './social-routing.js';
import { retainedTurn } from './conversation-retention.js';
import { requestContent } from './workflow.js';
const check = (ok, message, status = 400) => { if (!ok) throw Object.assign(new Error(message), { status }); };
export async function currentAttachment(bridge, original, messages = new Map()) {
  check(original, 'Attachment not found', 404);
  let current = original;
  if (original.source_message_id) {
    const path = `/channels/${original.source_channel_id}/messages/${original.source_message_id}`;
    if (!messages.has(path)) messages.set(path, await bridge.discord(path));
    current = messages.get(path).attachments?.find(a => a.id === original.id);
  }
  check(current, 'Attachment removed', 410);
  const url = new URL(current.url);
  check(url.protocol === 'https:' && ['cdn.discordapp.com','media.discordapp.net'].includes(url.hostname) && !url.username && !url.password && !url.port && url.pathname.startsWith('/attachments/'), 'Invalid attachment URL');
  check(Number.isSafeInteger(current.size) && current.size >= 0 && current.size <= 25 * 1024 * 1024, 'Attachment exceeds 25 MiB', 413);
  return { ...current, url: url.href };
}
export async function readAttachment(bridge, row, args) {
  const mode = args.mode ?? 'inline';
  check(['inline','auto','link'].includes(mode), 'Invalid attachment mode');
  let original;
  if(row.source==='conversation'){
    const policy=await conversationPolicy(bridge,row.channel_id);
    check(policy && policy.mode!=='off','Conversation access disabled',403);
    const payload=JSON.parse(row.payload);
    check(!row.cancelled_at && retainedTurn(bridge.env,row,payload), 'Conversation attachment expired',410);
    check(policy.mode!=='mentions' || payload.conversation.route==='mention', 'Conversation reception changed',403);
    const {current}=await checkConversationSource(bridge,row,policy);
    original=current.attachments?.find(a=>a.id===args.attachment_id);
  }else{
    original=(await requestContent(bridge,row)).message.attachments?.find(a=>a.id===args.attachment_id);
  }
  const attachment = await currentAttachment(bridge, original);
  if (mode === 'link' || (mode === 'auto' && attachment.size > 8 * 1024 * 1024)) return {
    url: attachment.url, filename: attachment.filename, size: attachment.size, mime_type: attachment.content_type || 'application/octet-stream',
    instructions: 'Download with code into a local file; the link alone does not read or analyze the file. Do not share expiring URLs.'
  };
  check(attachment.size <= 8 * 1024 * 1024, 'Attachment exceeds 8 MiB', 413);
  const response = await bridge.fetch(attachment.url, { redirect: 'manual', signal: AbortSignal.timeout(15000) });
  check(response.ok && response.body, 'Attachment download failed', 502);
  const reader = response.body.getReader(), chunks = []; let size = 0;
  try {
    while (true) {
      const { value, done } = await reader.read(); if (done) break;
      size += value.length; check(size <= 8 * 1024 * 1024, 'Attachment exceeds 8 MiB', 413); chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  check(size === attachment.size, 'Attachment download was truncated or changed', 502);
  let binary = '';
  for (const chunk of chunks) for (let i = 0; i < chunk.length; i += 8192) binary += String.fromCharCode(...chunk.subarray(i, i + 8192));
  return { content: [{ type: 'resource', resource: { uri: `discord-attachment:///${attachment.id}`, mimeType: attachment.content_type || 'application/octet-stream', blob: btoa(binary) } }] };
}
