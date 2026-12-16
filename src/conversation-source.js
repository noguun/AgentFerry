import { ordinarySpeech } from './social-routing.js';
import { collaborationProfile, controlText, mentions } from './routing.js';
import { conversationCutoff } from './conversation-retention.js';

export const stopping = text => /^(?:キャンセル|やっぱり止めて|止めて|中止|ストップ|stop|cancel|おしまい|会話を止めて|二人とも止めて)[。.!！\s]*$/iu.test(text.trim());
const changed = reason => Object.assign(new Error(reason),{status:409});

// Keep only the attachment information needed to identify the file. The actual
// content and current signed URL are obtained from Discord on explicit access.
export function attachmentMetadata(message) {
  return (message.attachments || []).filter(a=>/^\d+$/.test(a.id)).map(a=>({
    id:a.id, filename:a.filename, size:a.size, content_type:a.content_type || null
  }));
}

export async function checkConversationSource(bridge,row,policy,observed) {
  const payload=JSON.parse(row.payload);
  const archived=row.source==='conversation' && row.status==='done';
  const stopTurn=async reason=>{
    if (!archived) await bridge.sql(`UPDATE requests SET cancelled_at=?,claim_token=NULL,lease_until=0
      WHERE id=? AND source=? AND revision=? AND status IN ('pending','claimed','waiting_peer') AND cancelled_at IS NULL`,
      Date.now(),row.id,row.source,row.revision).run();
    throw changed(reason);
  };
  let current=observed;
  if (!current) {
    try { current=await bridge.discord('/channels/'+row.channel_id+'/messages/'+row.message_id); }
    catch(error) {
      if(error.discordStatus===404) return stopTurn('Conversation source was deleted');
      throw error;
    }
  }
  if(current?.id!==row.message_id || current.channel_id!==row.channel_id || current.author?.id!==payload.message.author.id ||
      !ordinarySpeech(bridge,current,policy)) return stopTurn('Conversation source is unavailable');
  // Published long replies retain the logical text already verified with the sender.
  if(current.author.bot) return {current,changed:false};
  const attachments=attachmentMetadata(current);
  const oldAttachments=attachmentMetadata(payload.message);
  if(payload.message.content===current.content && JSON.stringify(oldAttachments)===JSON.stringify(attachments)) return {current,changed:false};
  const profile=collaborationProfile(bridge.env), addressed=mentions(current,profile);
  if(stopping(controlText(bridge,current)) || (addressed.length && !addressed.includes(profile.selfBot)) ||
      (policy?.mode==='mentions' && !addressed.includes(profile.selfBot))) return stopTurn('Conversation source was stopped or addressed to another speaker');
  const latest={...payload.message,content:current.content,attachments,edited_timestamp:current.edited_timestamp || null};
  // An archived turn can display a live edit without rewriting the completed work or its history.
  if (archived) {
    row.payload=JSON.stringify({...payload,message:latest});
    return {current,changed:false};
  }
  // Retention cleanup can scrub the stored message while Discord returns its edit.
  const conversation = row.source === 'conversation';
  const saved=await bridge.db.batch([
    bridge.sql(`UPDATE requests SET payload=json_set(payload,'$.message',json(?)),revision=revision+1,input_revision=input_revision+1
      WHERE id=? AND revision=? AND source=? AND cancelled_at IS NULL AND (source!='conversation' OR status!='done')
      AND COALESCE(json_extract(payload,'$.message.edited_timestamp'),'')<=?
      ${conversation ? "AND created_at>? AND json_type(payload,'$.message.content')='text'" : ''}`,
      JSON.stringify(latest),row.id,row.revision,row.source,current.edited_timestamp || '',...(conversation ? [conversationCutoff(bridge.env,row.channel_id)] : [])),
    bridge.sql(`UPDATE conversation_messages SET content=?,attachments=? WHERE scope_key=? AND message_id=? AND changes()=1`,
      latest.content,attachments.length?JSON.stringify(attachments):null,payload.conversation.scope_key,row.message_id)
  ]);
  if(!saved[0].meta.changes) throw changed('Conversation changed concurrently; read the latest turn');
  row.payload=JSON.stringify({...payload,message:latest});
  row.revision++;
  if(row.input_revision!=null) row.input_revision++;
  return {current,changed:true};
}
