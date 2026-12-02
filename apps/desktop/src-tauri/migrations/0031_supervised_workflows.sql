PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE workflow_runs (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  idempotency_key TEXT NOT NULL CHECK (length(idempotency_key) BETWEEN 1 AND 128),
  status TEXT NOT NULL CHECK (
    status IN ('starting', 'running', 'awaiting_rust', 'awaiting_approval',
               'completed', 'denied', 'cancelled', 'failed')
  ),
  steps_json TEXT NOT NULL CHECK (length(steps_json) BETWEEN 2 AND 8192),
  expires_at INTEGER NOT NULL,
  revision INTEGER NOT NULL DEFAULT 0 CHECK (revision >= 0),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_user_id, idempotency_key)
);
CREATE INDEX workflow_runs_agent_status
  ON workflow_runs(agent_id, status, updated_at DESC);

CREATE TABLE workflow_checkpoints (
  run_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE,
  sequence INTEGER NOT NULL CHECK (sequence > 0),
  status TEXT NOT NULL CHECK (
    status IN ('running', 'awaiting_rust', 'awaiting_approval',
               'completed', 'denied', 'cancelled', 'failed')
  ),
  checkpoint_json TEXT NOT NULL CHECK (length(checkpoint_json) BETWEEN 2 AND 32768),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (run_id, sequence)
);

INSERT INTO schema_migrations (version, applied_at)
VALUES (31, unixepoch('subsec') * 1000);
COMMIT;
