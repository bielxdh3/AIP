PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

ALTER TABLE agent_voice_settings
  ADD COLUMN voice_enabled INTEGER NOT NULL DEFAULT 0 CHECK (voice_enabled IN (0, 1));

INSERT INTO schema_migrations (version, applied_at)
VALUES (31, unixepoch('subsec') * 1000);

COMMIT;
