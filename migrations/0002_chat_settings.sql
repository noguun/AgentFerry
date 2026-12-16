-- Task intake and optional chat can be stopped independently.
CREATE TABLE chat_settings (
  principal_id TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  mode TEXT NOT NULL CHECK(mode IN ('all','mentions','off')),
  PRIMARY KEY(principal_id,channel_id)
);
