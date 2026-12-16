-- Initial public schema. Use an empty D1 for each bot.
CREATE TABLE requests (
 id TEXT PRIMARY KEY, source TEXT NOT NULL, channel_id TEXT NOT NULL,
 message_id TEXT, user_id TEXT NOT NULL, payload TEXT NOT NULL,
 created_at INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
 claim_token TEXT, lease_until INTEGER NOT NULL DEFAULT 0,
 thread_id TEXT, thread_state TEXT, reply_id TEXT, reply_text TEXT,
 scope_channel_id TEXT,
 principal_id TEXT,
 progress_id TEXT,
 cancelled_at INTEGER,
 ready_at INTEGER NOT NULL DEFAULT 0,
 revision INTEGER NOT NULL DEFAULT 0,
 read_revision INTEGER NOT NULL DEFAULT 0,
 first_claimed_at INTEGER,
 completed_at INTEGER,
 progress_due_at INTEGER,
 progress_channel_id TEXT,
 deadline_at INTEGER,
 input_revision INTEGER,
 intake_received_at INTEGER,
 has_chat_additions INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE cursors (channel_id TEXT PRIMARY KEY, message_id TEXT NOT NULL);

CREATE TABLE locks (name TEXT PRIMARY KEY, owner TEXT NOT NULL, expires INTEGER NOT NULL);

CREATE TABLE poll_rotation (id INTEGER PRIMARY KEY CHECK(id=1), last_thread_id TEXT NOT NULL);

CREATE TABLE subscriptions (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, name TEXT NOT NULL,
 channel_id TEXT NOT NULL, user_id TEXT NOT NULL, url TEXT NOT NULL,
 secret TEXT NOT NULL, old_secret TEXT, rotate_until INTEGER NOT NULL DEFAULT 0,
 expires_at INTEGER NOT NULL, verified_until INTEGER NOT NULL,
 active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE outbox (
 id TEXT NOT NULL REFERENCES requests(id), subscription_id TEXT NOT NULL REFERENCES subscriptions(id),
 delivered_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
 next_at INTEGER NOT NULL DEFAULT 0, lease_until INTEGER NOT NULL DEFAULT 0,
 failed_reason TEXT, generation INTEGER NOT NULL DEFAULT 0, first_delivered_at INTEGER, PRIMARY KEY (id, subscription_id)
);

CREATE TABLE oauth_codes (
 hash TEXT PRIMARY KEY, login_nonce TEXT UNIQUE NOT NULL, client_id TEXT NOT NULL,
 redirect_uri TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL,
 challenge TEXT NOT NULL, principal_id TEXT NOT NULL, expires_at INTEGER NOT NULL, used INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE oauth_grants (
 id TEXT PRIMARY KEY, client_id TEXT NOT NULL, resource TEXT NOT NULL, scope TEXT NOT NULL,
 principal_id TEXT NOT NULL, access_hash TEXT UNIQUE NOT NULL, refresh_hash TEXT UNIQUE NOT NULL,
 access_expires INTEGER NOT NULL, refresh_expires INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE oauth_spent_refresh (
 hash TEXT PRIMARY KEY, grant_id TEXT NOT NULL REFERENCES oauth_grants(id), expires_at INTEGER NOT NULL
);

CREATE TABLE oauth_limits (bucket TEXT PRIMARY KEY, count INTEGER NOT NULL, expires_at INTEGER NOT NULL);

CREATE TABLE event_subscription_attempts (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, started_at INTEGER NOT NULL,
 finished_at INTEGER, stage TEXT NOT NULL, outcome TEXT NOT NULL,
 callback_origin TEXT, error_code INTEGER, reason TEXT, callback_http_status INTEGER
);

CREATE TABLE request_actions (
 request_id TEXT NOT NULL REFERENCES requests(id), action_key TEXT NOT NULL,
 name TEXT NOT NULL, target TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, result TEXT,
 PRIMARY KEY(request_id, action_key)
);

CREATE TABLE request_messages (
 message_id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id),
 channel_id TEXT NOT NULL, payload TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE channel_settings (
 principal_id TEXT NOT NULL, channel_id TEXT NOT NULL, mode TEXT NOT NULL,
 PRIMARY KEY(principal_id,channel_id)
);

CREATE TABLE message_sends (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, client_key TEXT NOT NULL, request_id TEXT,
 fingerprint TEXT NOT NULL, channel_id TEXT NOT NULL, state TEXT NOT NULL,
 created_at INTEGER NOT NULL, message_id TEXT, error_status INTEGER, target_message_id TEXT, verification_hash TEXT,
 input_fingerprint TEXT,
 logical_revision INTEGER,
 sent_at INTEGER
);

CREATE TABLE scheduled_messages (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 text TEXT NOT NULL, due_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'scheduled',
 created_at INTEGER NOT NULL, message_id TEXT,
 attempt_token TEXT,
 started_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE file_uploads (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, token_hash TEXT NOT NULL,
 filename TEXT NOT NULL, size INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 state TEXT NOT NULL DEFAULT 'uploading', content_hash TEXT
);

CREATE TABLE file_chunks (
 upload_id TEXT NOT NULL REFERENCES file_uploads(id) ON DELETE CASCADE,
 chunk_index INTEGER NOT NULL, digest TEXT NOT NULL, bytes BLOB NOT NULL,
 PRIMARY KEY(upload_id,chunk_index)
);

CREATE TABLE ingest_receipts(message_id TEXT PRIMARY KEY, result TEXT NOT NULL);

CREATE TABLE recovery_log(id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, request_id TEXT NOT NULL, resolution TEXT NOT NULL, reason TEXT NOT NULL, created_at INTEGER NOT NULL);

CREATE TABLE collaboration_config (id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER NOT NULL DEFAULT 0);

CREATE TABLE agent_channels (name TEXT PRIMARY KEY, state TEXT NOT NULL, channel_id TEXT);

CREATE TABLE peer_jobs (
 id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE REFERENCES requests(id),
 parent_id TEXT NOT NULL, channel_id TEXT NOT NULL, expires_at INTEGER NOT NULL, fingerprint TEXT NOT NULL,
 metadata TEXT
);

CREATE TABLE peer_outbox (
 id TEXT PRIMARY KEY, handoff_id TEXT NOT NULL, kind TEXT NOT NULL,
 channel_id TEXT NOT NULL, payload TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
 lease_until INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
 message_id TEXT, last_error TEXT,
 files TEXT NOT NULL DEFAULT '[]',
 sent_at INTEGER,
 failure_alerted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE peer_cancellations (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, channel_id TEXT NOT NULL, user_id TEXT NOT NULL);

CREATE TABLE deferred_peer_tasks (
 id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, scope_channel_id TEXT NOT NULL,
 channel_id TEXT NOT NULL, message TEXT NOT NULL, expires_at INTEGER NOT NULL
);

CREATE TABLE message_routes (
 principal_id TEXT NOT NULL, profile_key TEXT NOT NULL, channel_id TEXT NOT NULL,
 message_id TEXT NOT NULL, recipients TEXT NOT NULL,
 PRIMARY KEY(principal_id,profile_key,channel_id,message_id)
);

CREATE TABLE collaboration_panel (
 id INTEGER PRIMARY KEY CHECK(id=1), message_id TEXT, fingerprint TEXT,
 state TEXT NOT NULL DEFAULT 'new', lease_until INTEGER NOT NULL DEFAULT 0,
 last_error TEXT
);

CREATE TABLE collaboration_alerts (
 id TEXT PRIMARY KEY, request_id TEXT, reason TEXT NOT NULL, created_at INTEGER NOT NULL
);

CREATE TABLE conversation_state (
 scope_key TEXT PRIMARY KEY, channel_id TEXT NOT NULL, principal_id TEXT NOT NULL,
 cursor_id TEXT NOT NULL, baseline_order TEXT NOT NULL,
 human_order TEXT NOT NULL DEFAULT '00000000000000000000',
 paused_reason TEXT, send_owner TEXT, send_until INTEGER NOT NULL DEFAULT 0,
 room_key TEXT,
 group_id TEXT NOT NULL DEFAULT '',
 forgotten_before INTEGER NOT NULL DEFAULT 0,
 latest_order TEXT NOT NULL DEFAULT '00000000000000000000',
 typing_until INTEGER NOT NULL DEFAULT 0,
 spontaneous_until INTEGER NOT NULL DEFAULT 0,
 primary_override TEXT,
 primary_override_order TEXT,
 hint_scope TEXT,
 hint_author TEXT,
 has_sends INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE conversation_messages (
 scope_key TEXT NOT NULL REFERENCES conversation_state(scope_key), message_id TEXT NOT NULL,
 sort_id TEXT NOT NULL, author_id TEXT NOT NULL, is_bot INTEGER NOT NULL,
 content TEXT NOT NULL, normalized TEXT NOT NULL, created_at INTEGER NOT NULL,
 processed INTEGER NOT NULL DEFAULT 0, reply_to TEXT, primary_bot TEXT, reactions TEXT, attachments TEXT,
 PRIMARY KEY(scope_key,message_id)
);

CREATE TABLE conversation_sends (
 delivery_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL REFERENCES conversation_state(scope_key),
 request_id TEXT UNIQUE, input_hash TEXT NOT NULL, text TEXT NOT NULL,
 created_at INTEGER NOT NULL, message_id TEXT,
 last_delivery_key TEXT,
 interrupted INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE channel_poll_backoff (
 principal_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 next_poll_at INTEGER NOT NULL, failures INTEGER NOT NULL DEFAULT 0,
 reason TEXT NOT NULL CHECK(reason IN ('inactive','unavailable')),
 last_message_id TEXT NOT NULL DEFAULT '0', listed INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(principal_id,channel_id)
);

CREATE TABLE subscription_auth (
 subscription_id TEXT PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
 oauth_grant_id TEXT
);

CREATE TABLE origin_progress (
 origin_key TEXT PRIMARY KEY, bot_id TEXT, channel_id TEXT,
 message_id TEXT, create_started_at INTEGER NOT NULL DEFAULT 0,
 fingerprint TEXT, lease_until INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE public_conversation_channels (
  principal_id TEXT NOT NULL, guild_id TEXT NOT NULL, channel_id TEXT NOT NULL,
  PRIMARY KEY (principal_id, guild_id, channel_id)
);

CREATE TABLE intake_pauses (
  principal_id TEXT NOT NULL, channel_id TEXT NOT NULL, since_id TEXT NOT NULL,
  until_id TEXT, PRIMARY KEY (principal_id,channel_id,since_id)
);

CREATE TABLE operation_approvals (
  id TEXT PRIMARY KEY, request_id TEXT NOT NULL REFERENCES requests(id), action_key TEXT NOT NULL,
  revision INTEGER NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, channel_id TEXT NOT NULL,
  user_id TEXT NOT NULL, expires_at INTEGER NOT NULL, state TEXT NOT NULL,
  UNIQUE(request_id,action_key,revision)
);

CREATE TABLE command_registration (
  revision TEXT PRIMARY KEY, ready INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL
);

CREATE TABLE team_origins (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
  owner_id TEXT NOT NULL, agent TEXT NOT NULL,
  PRIMARY KEY (guild_id, channel_id, message_id, owner_id)
);

CREATE TABLE shared_notes (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  project TEXT NOT NULL,
  note_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT,
  agent TEXT NOT NULL,
  request_id TEXT NOT NULL,
  origin_channel_id TEXT NOT NULL,
  message_channel_id TEXT NOT NULL,
  message_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (guild_id, channel_id, project, note_key)
) WITHOUT ROWID;

CREATE TABLE shared_note_history (
  guild_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  project TEXT NOT NULL,
  note_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  agent TEXT NOT NULL,
  request_id TEXT NOT NULL,
  origin_channel_id TEXT NOT NULL,
  message_channel_id TEXT NOT NULL,
  message_id TEXT,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL,
  PRIMARY KEY (guild_id, channel_id, project, note_key, revision)
) WITHOUT ROWID;

CREATE TABLE discord_http_failures (
  principal_id TEXT NOT NULL, slot INTEGER NOT NULL, family TEXT NOT NULL, status INTEGER NOT NULL,
  hour INTEGER NOT NULL, count INTEGER NOT NULL, last_at INTEGER NOT NULL, retry_after_ms INTEGER,
  PRIMARY KEY(principal_id,slot,family,status)
);

CREATE TABLE diagnostic_subscription_windows (
 subscription_id TEXT PRIMARY KEY REFERENCES subscriptions(id) ON DELETE CASCADE,
 since_ms INTEGER NOT NULL
);

CREATE TABLE bridge_setting_versions (
 principal_id TEXT NOT NULL, channel_id TEXT NOT NULL, kind TEXT NOT NULL,
 version INTEGER NOT NULL, value TEXT NOT NULL, created_at INTEGER NOT NULL,
 PRIMARY KEY(principal_id,channel_id,kind,version)
);

CREATE TABLE bridge_tool_policies (
 principal_id TEXT NOT NULL, channel_id TEXT NOT NULL,
 version INTEGER NOT NULL, value TEXT NOT NULL,
 PRIMARY KEY(principal_id,channel_id)
);

CREATE TABLE bridge_policy_audit (
 id INTEGER PRIMARY KEY, principal_id TEXT NOT NULL, request_id TEXT,
 user_id TEXT NOT NULL, tool TEXT NOT NULL, scopes TEXT NOT NULL, decision TEXT NOT NULL,
 created_at INTEGER NOT NULL
);

CREATE TABLE "handoffs" (
 id TEXT PRIMARY KEY, parent_id TEXT NOT NULL REFERENCES requests(id), channel_id TEXT NOT NULL,
 task TEXT NOT NULL, state TEXT NOT NULL, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
 result TEXT, round_no INTEGER NOT NULL DEFAULT 1, max_rounds INTEGER NOT NULL DEFAULT 1,
 request_key TEXT NOT NULL DEFAULT 'initial', input_hash TEXT, returned_at INTEGER, review TEXT,
 recipient TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0, series TEXT NOT NULL DEFAULT 'single',
 UNIQUE(parent_id,round_no,recipient), UNIQUE(parent_id,request_key,recipient)
);

CREATE TABLE speech_budget (
  guild_id TEXT NOT NULL, channel_id TEXT NOT NULL, topic TEXT NOT NULL,
  human_order TEXT NOT NULL, delivery_key TEXT NOT NULL, reserved_at INTEGER NOT NULL, baseline INTEGER NOT NULL,
  PRIMARY KEY(guild_id,channel_id,topic,human_order,delivery_key)
);

CREATE TABLE speech_deliveries (
 message_id TEXT NOT NULL, recipient TEXT NOT NULL, channel_id TEXT NOT NULL,
 sender_bot TEXT NOT NULL, guild_id TEXT NOT NULL, owner_id TEXT NOT NULL,
 expires_at INTEGER NOT NULL, next_at INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(message_id,recipient)
);

CREATE TABLE intake_transitions (
 principal_id TEXT NOT NULL, channel_id TEXT NOT NULL, order_id TEXT NOT NULL, paused INTEGER NOT NULL,
 PRIMARY KEY(principal_id,channel_id,order_id)
);

CREATE TABLE bridge_command_runs (interaction_id TEXT PRIMARY KEY, stop_plan TEXT, result TEXT);

CREATE TABLE pending_conversation_receipts (
  principal_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
  group_id TEXT, expires_at INTEGER NOT NULL, next_at INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (principal_id,channel_id,message_id)
);

CREATE TABLE conversation_message_sweeps (
 channel_id TEXT NOT NULL, principal_id TEXT NOT NULL, swept_before INTEGER NOT NULL,
 PRIMARY KEY(channel_id,principal_id)
) WITHOUT ROWID;

CREATE TABLE bridge_identity (
  id INTEGER PRIMARY KEY CHECK(id=1),
  binding_hash TEXT NOT NULL,
  principal_id TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE retired_bridge_keys (key_hash TEXT PRIMARY KEY);

CREATE INDEX requests_pending ON requests(status, created_at);

CREATE INDEX requests_threads ON requests(thread_id) WHERE thread_id IS NOT NULL;

CREATE INDEX subscriptions_active ON subscriptions(principal_id, active, expires_at);

CREATE INDEX event_delivery_due ON outbox(delivered_at, failed_reason, next_at);

CREATE INDEX oauth_codes_expiry ON oauth_codes(expires_at);

CREATE INDEX oauth_grants_expiry ON oauth_grants(refresh_expires);

CREATE INDEX request_actions_pending ON request_actions(request_id, state);

CREATE INDEX request_messages_parent ON request_messages(request_id, created_at);

CREATE INDEX message_sends_request ON message_sends(request_id,state);

CREATE INDEX scheduled_messages_due ON scheduled_messages(state,due_at);

CREATE INDEX peer_outbox_pending ON peer_outbox(state,lease_until);

CREATE INDEX deferred_peer_tasks_scope ON deferred_peer_tasks(principal_id,scope_channel_id,expires_at);

CREATE INDEX requests_work_status ON requests(scope_channel_id,status,created_at);

CREATE INDEX conversation_history ON conversation_messages(scope_key,sort_id);

CREATE INDEX requests_ready_scope ON requests(scope_channel_id,created_at,id)
 WHERE cancelled_at IS NULL AND status IN ('pending','claimed');

CREATE INDEX conversation_groups ON conversation_state(room_key,group_id);

CREATE INDEX conversation_parent ON conversation_messages(message_id,scope_key);

CREATE INDEX conversation_retention ON conversation_messages(created_at);

CREATE INDEX conversation_deliveries_by_scope ON conversation_sends(scope_key,created_at);

CREATE INDEX conversation_speech_retention ON conversation_sends(created_at) WHERE text!='';

CREATE UNIQUE INDEX conversation_active_request ON requests(principal_id,json_extract(payload,'$.conversation.scope_key'))
 WHERE source='conversation' AND status IN ('pending','claimed') AND cancelled_at IS NULL;

CREATE INDEX conversation_request_retention ON requests(created_at) WHERE source='conversation';

CREATE INDEX requests_ready_scope_priority ON requests(scope_channel_id,
 CASE WHEN source!='conversation' THEN 0 WHEN json_extract(payload,'$.conversation.addressed')=1 THEN 1 ELSE 2 END,created_at,id)
 WHERE cancelled_at IS NULL AND status IN ('pending','claimed');

CREATE INDEX conversation_sent_message ON conversation_sends(message_id) WHERE message_id IS NOT NULL;

CREATE UNIQUE INDEX intake_pause_active ON intake_pauses(principal_id,channel_id) WHERE until_id IS NULL;

CREATE INDEX requests_deadlines ON requests(deadline_at) WHERE deadline_at IS NOT NULL AND cancelled_at IS NULL AND status!='done';

CREATE INDEX bridge_policy_audit_time ON bridge_policy_audit(principal_id,created_at);

CREATE INDEX handoffs_waiting ON handoffs(state,expires_at);

CREATE INDEX speech_budget_delivery ON speech_budget(delivery_key);

CREATE INDEX speech_budget_expiry ON speech_budget(reserved_at);

CREATE INDEX requests_poll_threads ON requests(scope_channel_id,thread_id,channel_id,user_id) WHERE thread_id IS NOT NULL;

CREATE INDEX requests_poll_work_channels ON requests(scope_channel_id,channel_id,user_id)
 WHERE cancelled_at IS NULL AND status IN ('pending','claimed','waiting_peer','sending');

CREATE INDEX requests_poll_work_threads ON requests(scope_channel_id,thread_id,user_id)
 WHERE thread_id IS NOT NULL AND cancelled_at IS NULL AND status IN ('pending','claimed','waiting_peer','sending');

CREATE INDEX speech_deliveries_due ON speech_deliveries(next_at,message_id);

CREATE INDEX approval_waiting_request ON operation_approvals(request_id,revision,expires_at) WHERE state='pending';

CREATE INDEX shared_notes_recent
ON shared_notes(guild_id, channel_id, project, updated_at DESC, note_key)
WHERE text IS NOT NULL;

CREATE INDEX requests_unfinished ON requests(principal_id,scope_channel_id,id)
 WHERE cancelled_at IS NULL AND status!='done';

CREATE INDEX requests_recent_completions ON requests(principal_id,scope_channel_id,completed_at)
 WHERE source!='conversation' AND cancelled_at IS NULL AND status='done';

CREATE INDEX conversation_retained_payload ON requests(created_at)
 WHERE source='conversation' AND (json_type(payload,'$.message.content') IS NOT NULL OR reply_text IS NOT NULL);

CREATE INDEX conversation_pending_speech ON conversation_sends(created_at)
 WHERE message_id IS NULL AND request_id IS NOT NULL AND last_delivery_key IS NULL AND interrupted=0;

CREATE INDEX pending_conversation_due ON pending_conversation_receipts(next_at,message_id);

CREATE INDEX message_sends_speech_part ON message_sends(channel_id,message_id,verification_hash,created_at)
 WHERE verification_hash IS NOT NULL AND (logical_revision IS NOT NULL OR request_id IS NULL);

CREATE INDEX conversation_sends_last_part ON conversation_sends(last_delivery_key)
 WHERE last_delivery_key IS NOT NULL;

CREATE INDEX conversation_additions_due ON requests(created_at)
 WHERE source='conversation' AND has_chat_additions=1;

CREATE INDEX requests_progress_due ON requests(principal_id,scope_channel_id,progress_due_at,id)
 WHERE progress_due_at IS NOT NULL;

CREATE INDEX conversation_text_window ON conversation_messages(scope_key,sort_id)
 WHERE content!='' OR attachments IS NOT NULL;

CREATE INDEX peer_unreported_failures ON peer_outbox(failure_alerted)
 WHERE failure_alerted=0 AND kind!='alert' AND state IN ('failed','cancelled') AND last_error IS NOT NULL;

CREATE INDEX conversation_topics_without_sends ON conversation_state(has_sends)
 WHERE room_key IS NOT NULL AND has_sends=0;

CREATE TRIGGER queue_request_event AFTER INSERT ON requests BEGIN
 INSERT INTO outbox(id, subscription_id, next_at)
 SELECT NEW.id, id, NEW.ready_at FROM subscriptions
 WHERE active=1 AND expires_at>NEW.created_at AND principal_id=NEW.principal_id
 AND channel_id=NEW.scope_channel_id AND user_id=NEW.user_id;
END;

CREATE TRIGGER task_deadline_alert AFTER UPDATE OF cancelled_at ON requests
WHEN OLD.cancelled_at IS NULL AND NEW.deadline_at IS NOT NULL AND NEW.cancelled_at >= NEW.deadline_at
BEGIN
  INSERT OR IGNORE INTO collaboration_alerts(id,request_id,reason,created_at)
    VALUES('alert:deadline:' || NEW.id, NEW.id, 'タスクの期限切れ', NEW.cancelled_at);
  INSERT OR IGNORE INTO peer_outbox(id,handoff_id,kind,channel_id,payload)
    SELECT 'alert:deadline:' || NEW.id, NEW.id, 'alert', channel_id,
      json_object('allowed_mentions',json_object('parse',json_array()), 'embeds',json_array(json_object(
        'title','タスクの期限切れ','description','作業を停止しました。依頼ID ' || NEW.id,
        'footer',json_object('text','alert:deadline:' || NEW.id))))
    FROM agent_channels WHERE name='bridge' AND state='ready';
END;

CREATE TRIGGER diagnostic_subscription_started AFTER INSERT ON subscriptions WHEN NEW.active=1 BEGIN
 INSERT INTO diagnostic_subscription_windows VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER))
 ON CONFLICT(subscription_id) DO UPDATE SET since_ms=excluded.since_ms;
END;

CREATE TRIGGER diagnostic_subscription_resumed AFTER UPDATE OF active,expires_at,channel_id,user_id,principal_id ON subscriptions
WHEN NEW.active=1 AND (OLD.active=0 OR OLD.expires_at<=unixepoch('subsec')*1000
 OR NEW.channel_id!=OLD.channel_id OR NEW.user_id!=OLD.user_id OR NEW.principal_id!=OLD.principal_id) BEGIN
 INSERT INTO diagnostic_subscription_windows VALUES(NEW.id,CAST(unixepoch('subsec')*1000 AS INTEGER))
 ON CONFLICT(subscription_id) DO UPDATE SET since_ms=excluded.since_ms;
END;

CREATE TRIGGER bridge_policy_version AFTER INSERT ON bridge_setting_versions
WHEN NEW.kind='tools' BEGIN
  DELETE FROM bridge_tool_policies WHERE principal_id=NEW.principal_id AND channel_id=NEW.channel_id AND NEW.value='{}';
  INSERT INTO bridge_tool_policies(principal_id,channel_id,version,value)
   SELECT NEW.principal_id,NEW.channel_id,NEW.version,NEW.value WHERE NEW.value!='{}'
   ON CONFLICT(principal_id,channel_id) DO UPDATE SET version=excluded.version,value=excluded.value;
END;

CREATE TRIGGER bridge_mode_insert AFTER INSERT ON channel_settings BEGIN
 INSERT INTO bridge_setting_versions
 SELECT NEW.principal_id,NEW.channel_id,'mode',COALESCE(MAX(version),0)+1,json_quote(NEW.mode),unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id=NEW.principal_id AND channel_id=NEW.channel_id AND kind='mode';
END;

CREATE TRIGGER bridge_mode_update AFTER UPDATE OF mode ON channel_settings WHEN OLD.mode!=NEW.mode BEGIN
 INSERT INTO bridge_setting_versions
 SELECT NEW.principal_id,NEW.channel_id,'mode',COALESCE(MAX(version),0)+1,json_quote(NEW.mode),unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id=NEW.principal_id AND channel_id=NEW.channel_id AND kind='mode';
END;

CREATE TRIGGER bridge_mode_delete AFTER DELETE ON channel_settings BEGIN
 INSERT INTO bridge_setting_versions
 SELECT OLD.principal_id,OLD.channel_id,'mode',COALESCE(MAX(version),0)+1,'null',unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id=OLD.principal_id AND channel_id=OLD.channel_id AND kind='mode';
END;

CREATE TRIGGER bridge_collaboration_update AFTER UPDATE OF enabled ON collaboration_config WHEN OLD.enabled!=NEW.enabled BEGIN
 INSERT INTO bridge_setting_versions
 SELECT 'installation','*','collaboration',COALESCE(MAX(version),0)+1,CASE WHEN NEW.enabled THEN 'true' ELSE 'false' END,unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id='installation' AND channel_id='*' AND kind='collaboration';
END;

CREATE TRIGGER bridge_lead_insert AFTER INSERT ON conversation_state WHEN NEW.primary_override IS NOT NULL BEGIN
 INSERT INTO bridge_setting_versions
 SELECT NEW.principal_id,NEW.channel_id,'topic:'||NEW.group_id,COALESCE(MAX(version),0)+1,json_quote(NEW.primary_override),unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id=NEW.principal_id AND channel_id=NEW.channel_id AND kind='topic:'||NEW.group_id;
END;

CREATE TRIGGER bridge_lead_update AFTER UPDATE OF primary_override ON conversation_state WHEN NEW.primary_override IS NOT OLD.primary_override BEGIN
 INSERT INTO bridge_setting_versions
 SELECT NEW.principal_id,NEW.channel_id,'topic:'||NEW.group_id,COALESCE(MAX(version),0)+1,json_quote(NEW.primary_override),unixepoch()*1000
 FROM bridge_setting_versions WHERE principal_id=NEW.principal_id AND channel_id=NEW.channel_id AND kind='topic:'||NEW.group_id;
END;

CREATE TRIGGER schedule_origin_progress AFTER UPDATE OF first_claimed_at,status,cancelled_at,reply_id ON requests
WHEN NEW.source IN ('message','interaction') AND NEW.first_claimed_at IS NOT NULL AND
 (NEW.first_claimed_at IS NOT OLD.first_claimed_at OR NEW.status!=OLD.status OR
  NEW.cancelled_at IS NOT OLD.cancelled_at OR NEW.reply_id IS NOT OLD.reply_id)
BEGIN
 UPDATE requests SET progress_due_at=CASE
  WHEN NEW.progress_id IS NOT NULL OR EXISTS(SELECT 1 FROM handoffs WHERE parent_id=NEW.id) THEN 0
  WHEN (NEW.status='done' OR NEW.cancelled_at IS NOT NULL)
   AND COALESCE(NEW.completed_at,NEW.cancelled_at,unixepoch()*1000)<NEW.first_claimed_at+60000 THEN NULL
  ELSE NEW.first_claimed_at+60000 END WHERE id=NEW.id;
END;

CREATE TRIGGER advance_team_input AFTER INSERT ON request_messages
WHEN COALESCE(json_extract(NEW.payload,'$._bridge_source'),'message') NOT IN ('handoff_result','handoff_timeout','handoff_failure')
BEGIN
 UPDATE requests SET input_revision=input_revision+1 WHERE id=NEW.request_id AND input_revision IS NOT NULL;
END;

CREATE TRIGGER approval_decision_wake AFTER UPDATE OF state ON operation_approvals
WHEN OLD.state='pending' AND NEW.state IN ('approved','denied') BEGIN
  UPDATE requests SET payload=json_set(payload,'$.last_approval',
    json_object('id',NEW.id,'operation',NEW.name,'decision',NEW.state,'revision',NEW.revision)) WHERE id=NEW.request_id;
  INSERT INTO outbox(id,subscription_id,next_at,generation)
    SELECT r.id,s.id,MAX(r.lease_until+1,r.ready_at,unixepoch()*1000+15000),1
    FROM requests r JOIN subscriptions s ON s.principal_id=r.principal_id AND s.channel_id=r.scope_channel_id AND s.user_id=r.user_id
    WHERE r.id=NEW.request_id AND r.status IN ('claimed','pending') AND r.cancelled_at IS NULL AND s.active=1 AND s.expires_at>unixepoch()*1000
    ON CONFLICT(id,subscription_id) DO UPDATE SET delivered_at=NULL,attempts=0,next_at=excluded.next_at,
      lease_until=0,failed_reason=NULL,generation=outbox.generation+1;
END;

CREATE TRIGGER approval_wait_insert AFTER INSERT ON operation_approvals WHEN NEW.state='pending' BEGIN
  UPDATE requests SET payload=json_set(payload,'$.last_approval',
    json_object('id',NEW.id,'operation',NEW.name,'decision','pending','revision',NEW.revision,'expires_at',NEW.expires_at)) WHERE id=NEW.request_id;
  INSERT INTO outbox(id,subscription_id,next_at)
    SELECT r.id,s.id,MAX(NEW.expires_at,r.lease_until+1,r.ready_at)
    FROM requests r JOIN subscriptions s ON s.principal_id=r.principal_id AND s.channel_id=r.scope_channel_id AND s.user_id=r.user_id
    WHERE r.id=NEW.request_id AND r.cancelled_at IS NULL AND s.active=1 AND s.expires_at>unixepoch()*1000
    ON CONFLICT(id,subscription_id) DO UPDATE SET delivered_at=NULL,attempts=0,next_at=excluded.next_at,
      lease_until=0,failed_reason=NULL,generation=outbox.generation+1;
END;

CREATE TRIGGER approval_wait_renew AFTER UPDATE OF id,expires_at ON operation_approvals WHEN NEW.state='pending' BEGIN
  UPDATE requests SET payload=json_set(payload,'$.last_approval',
    json_object('id',NEW.id,'operation',NEW.name,'decision','pending','revision',NEW.revision,'expires_at',NEW.expires_at)) WHERE id=NEW.request_id;
  INSERT INTO outbox(id,subscription_id,next_at)
    SELECT r.id,s.id,MAX(NEW.expires_at,r.lease_until+1,r.ready_at)
    FROM requests r JOIN subscriptions s ON s.principal_id=r.principal_id AND s.channel_id=r.scope_channel_id AND s.user_id=r.user_id
    WHERE r.id=NEW.request_id AND r.cancelled_at IS NULL AND s.active=1 AND s.expires_at>unixepoch()*1000
    ON CONFLICT(id,subscription_id) DO UPDATE SET delivered_at=NULL,attempts=0,next_at=excluded.next_at,
      lease_until=0,failed_reason=NULL,generation=outbox.generation+1;
END;

CREATE TRIGGER approval_post_rejected AFTER DELETE ON operation_approvals WHEN OLD.state='pending' BEGIN
  UPDATE requests SET payload=json_remove(payload,'$.last_approval') WHERE id=OLD.request_id AND json_extract(payload,'$.last_approval.id')=OLD.id;
  UPDATE outbox SET next_at=(SELECT MAX(lease_until+1,ready_at) FROM requests WHERE id=OLD.request_id)
    WHERE id=OLD.request_id AND delivered_at IS NULL AND failed_reason IS NULL;
END;

CREATE TRIGGER mark_chat_additions AFTER INSERT ON request_messages BEGIN
 UPDATE requests SET has_chat_additions=1
  WHERE id=NEW.request_id AND source='conversation' AND has_chat_additions=0;
END;

CREATE TRIGGER cancel_conversation_receipts AFTER UPDATE OF cancelled_at ON requests
WHEN NEW.source='conversation' AND OLD.cancelled_at IS NULL AND NEW.cancelled_at IS NOT NULL BEGIN
  UPDATE outbox SET failed_reason='cancelled'
   WHERE id=NEW.id AND delivered_at IS NULL AND failed_reason IS NULL;
END;

CREATE TRIGGER preserve_cancelled_conversation_receipt BEFORE UPDATE OF failed_reason ON outbox
WHEN OLD.failed_reason='cancelled' AND NEW.failed_reason IS NOT 'cancelled'
 AND OLD.delivered_at IS NULL AND NEW.delivered_at IS NULL
 AND EXISTS(SELECT 1 FROM requests r WHERE r.id=OLD.id AND r.source='conversation' AND r.cancelled_at IS NOT NULL)
BEGIN
  SELECT RAISE(IGNORE);
END;

CREATE TRIGGER approval_revision_wake AFTER UPDATE OF revision ON requests
WHEN NEW.cancelled_at IS NULL AND OLD.revision!=NEW.revision AND EXISTS(
  SELECT 1 FROM operation_approvals a WHERE a.request_id=OLD.id AND a.revision=OLD.revision AND a.state='pending'
) BEGIN
  UPDATE outbox SET delivered_at=NULL,attempts=0,next_at=MAX(NEW.lease_until+1,NEW.ready_at),lease_until=0,
    failed_reason=NULL,generation=generation+1 WHERE id=NEW.id;
END;

CREATE TRIGGER invalidate_message_sweep AFTER INSERT ON conversation_messages BEGIN
 DELETE FROM conversation_message_sweeps WHERE swept_before>=NEW.created_at
  AND (channel_id,principal_id)=(SELECT channel_id,principal_id FROM conversation_state WHERE scope_key=NEW.scope_key);
END;

CREATE TRIGGER invalidate_moved_message_sweep AFTER UPDATE OF scope_key,created_at ON conversation_messages BEGIN
 DELETE FROM conversation_message_sweeps WHERE swept_before>=NEW.created_at
  AND (channel_id,principal_id)=(SELECT channel_id,principal_id FROM conversation_state WHERE scope_key=NEW.scope_key);
END;

CREATE TRIGGER pin_speech_topic AFTER INSERT ON conversation_sends BEGIN
 UPDATE conversation_state SET has_sends=1 WHERE scope_key=NEW.scope_key AND room_key IS NOT NULL AND has_sends=0;
END;

CREATE TRIGGER unpin_speech_topic AFTER DELETE ON conversation_sends BEGIN
 UPDATE conversation_state SET has_sends=0 WHERE scope_key=OLD.scope_key AND has_sends=1
  AND NOT EXISTS(SELECT 1 FROM conversation_sends WHERE scope_key=OLD.scope_key);
END;

CREATE TRIGGER move_speech_topic AFTER UPDATE OF scope_key ON conversation_sends WHEN NEW.scope_key!=OLD.scope_key BEGIN
 UPDATE conversation_state SET has_sends=0 WHERE scope_key=OLD.scope_key AND has_sends=1
  AND NOT EXISTS(SELECT 1 FROM conversation_sends WHERE scope_key=OLD.scope_key);
 UPDATE conversation_state SET has_sends=1 WHERE scope_key=NEW.scope_key AND room_key IS NOT NULL AND has_sends=0;
END;

CREATE TRIGGER ignore_retention_pause BEFORE UPDATE OF paused_reason ON conversation_state
WHEN NEW.paused_reason='expired' AND OLD.paused_reason IS NULL
BEGIN
 SELECT RAISE(IGNORE);
END;

CREATE TRIGGER expire_speech_slots AFTER INSERT ON speech_budget
WHEN EXISTS(SELECT 1 FROM speech_budget WHERE reserved_at<NEW.reserved_at-604800000)
BEGIN
  DELETE FROM speech_budget WHERE rowid IN (
    SELECT old.slot FROM (
      SELECT rowid AS slot,guild_id,channel_id,topic,human_order FROM speech_budget
       WHERE reserved_at<NEW.reserved_at-604800000 ORDER BY reserved_at LIMIT 64
    ) old WHERE NOT EXISTS(SELECT 1 FROM speech_budget fresh
        WHERE (fresh.guild_id,fresh.channel_id,fresh.topic,fresh.human_order)=(old.guild_id,old.channel_id,old.topic,old.human_order)
          AND fresh.reserved_at>=NEW.reserved_at-604800000)
  );
END;

CREATE TRIGGER retire_bridge_key AFTER UPDATE OF key_hash ON bridge_identity
WHEN OLD.key_hash<>NEW.key_hash BEGIN
  INSERT INTO retired_bridge_keys(key_hash) VALUES(OLD.key_hash);
  UPDATE oauth_codes SET used=1 WHERE principal_id=OLD.principal_id AND used=0;
  UPDATE oauth_grants SET revoked=1 WHERE principal_id=OLD.principal_id AND revoked=0;
  UPDATE outbox SET failed_reason='credential_rotated'
    WHERE delivered_at IS NULL AND failed_reason IS NULL AND subscription_id IN
      (SELECT id FROM subscriptions WHERE principal_id=OLD.principal_id);
  UPDATE subscriptions SET active=0,secret='',old_secret=NULL,rotate_until=0,verified_until=0
    WHERE principal_id=OLD.principal_id;
  UPDATE file_uploads SET expires_at=0,token_hash=''
    WHERE principal_id=OLD.principal_id AND token_hash!='internal-peer';
END;

INSERT INTO poll_rotation VALUES (1, '');
INSERT INTO collaboration_config VALUES (1,0);
INSERT INTO collaboration_panel(id) VALUES (1);
INSERT INTO bridge_setting_versions VALUES ('installation','*','collaboration',1,'false',unixepoch()*1000);
