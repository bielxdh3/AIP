PRAGMA foreign_keys = ON;
BEGIN IMMEDIATE;

CREATE TABLE mcp_servers (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  owner_user_id TEXT NOT NULL REFERENCES users(id) ON DELETE RESTRICT,
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  transport TEXT NOT NULL CHECK (transport IN ('stdio', 'http')),
  config_json TEXT NOT NULL CHECK (json_valid(config_json)),
  enabled INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (owner_user_id, name)
);

CREATE TABLE mcp_catalog (
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('tool', 'resource', 'prompt')),
  action_id TEXT NOT NULL CHECK (length(action_id) BETWEEN 1 AND 512),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 512),
  description TEXT NOT NULL CHECK (length(description) <= 2048),
  schema_json TEXT NOT NULL CHECK (json_valid(schema_json)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (server_id, action_kind, action_id)
);

CREATE TABLE mcp_permissions (
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  action_kind TEXT NOT NULL,
  action_id TEXT NOT NULL,
  enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, server_id, action_kind, action_id),
  FOREIGN KEY (server_id, action_kind, action_id)
    REFERENCES mcp_catalog(server_id, action_kind, action_id) ON DELETE CASCADE
);

CREATE TABLE mcp_pending_calls (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL,
  action_kind TEXT NOT NULL DEFAULT 'tool' CHECK (action_kind = 'tool'),
  action_id TEXT NOT NULL,
  arguments_json TEXT NOT NULL CHECK (json_valid(arguments_json)),
  status TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'consumed', 'rejected')),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (server_id, action_kind, action_id)
    REFERENCES mcp_catalog(server_id, action_kind, action_id) ON DELETE CASCADE
);

CREATE TABLE mcp_audit_log (
  id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 80),
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  server_id TEXT NOT NULL REFERENCES mcp_servers(id) ON DELETE CASCADE,
  action_kind TEXT NOT NULL CHECK (action_kind IN ('tool', 'resource', 'prompt')),
  action_id TEXT NOT NULL CHECK (length(action_id) BETWEEN 1 AND 512),
  event TEXT NOT NULL CHECK (length(event) BETWEEN 1 AND 40),
  result TEXT NOT NULL CHECK (length(result) BETWEEN 1 AND 24),
  code TEXT CHECK (code IS NULL OR length(code) BETWEEN 1 AND 64),
  created_at INTEGER NOT NULL
);
CREATE INDEX mcp_audit_agent_created ON mcp_audit_log(agent_id, created_at DESC);

INSERT INTO schema_migrations (version, applied_at)
VALUES (31, unixepoch('subsec') * 1000);

COMMIT;
