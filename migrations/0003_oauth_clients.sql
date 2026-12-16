-- Retain tombstones. Issued credentials cannot be revived by reusing a client ID.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  registration TEXT,
  generation INTEGER NOT NULL DEFAULT 1
);

-- A deployment pins the allowlist even when the old Worker is still draining.
-- In local tests and fresh unmanaged databases the Worker can initialize it.
CREATE TABLE oauth_policy (
  id INTEGER PRIMARY KEY CHECK(id=1),
  snapshot TEXT NOT NULL,
  managed INTEGER NOT NULL CHECK(managed IN (0,1))
);
INSERT INTO oauth_policy VALUES (1,'{}',0);

CREATE INDEX oauth_grants_client ON oauth_grants(client_id);
CREATE INDEX oauth_codes_client ON oauth_codes(client_id);
CREATE INDEX subscription_grant ON subscription_auth(oauth_grant_id);

CREATE TRIGGER revoke_client_access AFTER UPDATE OF generation ON oauth_clients
WHEN NEW.generation<>OLD.generation BEGIN
  UPDATE oauth_codes SET used=1 WHERE client_id=OLD.client_id AND used=0;
  UPDATE oauth_grants SET revoked=1 WHERE client_id=OLD.client_id AND revoked=0;
  UPDATE outbox SET failed_reason='client_revoked'
    WHERE delivered_at IS NULL AND failed_reason IS NULL AND subscription_id IN
      (SELECT a.subscription_id FROM subscription_auth a JOIN oauth_grants g ON a.oauth_grant_id=g.id
       WHERE g.client_id=OLD.client_id);
  UPDATE subscriptions SET active=0,secret='',old_secret=NULL,rotate_until=0,verified_until=0
    WHERE id IN (SELECT a.subscription_id FROM subscription_auth a JOIN oauth_grants g ON a.oauth_grant_id=g.id
                 WHERE g.client_id=OLD.client_id);
END;

CREATE TRIGGER sync_oauth_policy AFTER UPDATE OF snapshot ON oauth_policy
WHEN NEW.snapshot IS NOT OLD.snapshot BEGIN
  INSERT INTO oauth_clients(client_id,registration)
    SELECT key,value FROM json_each(NEW.snapshot) WHERE 1
    UNION ALL
    SELECT client_id,NULL FROM oauth_clients
      WHERE registration IS NOT NULL AND client_id NOT IN (SELECT key FROM json_each(NEW.snapshot))
    ON CONFLICT(client_id) DO UPDATE SET registration=excluded.registration,generation=generation+1
      WHERE registration IS NOT excluded.registration;
END;
