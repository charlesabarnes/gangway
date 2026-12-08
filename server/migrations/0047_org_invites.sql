-- 0047: an org invites a person by email. Only a hash of the emailed token is kept, so the table
-- alone lets nobody in. One open invite per org and address; revoking deletes the row.
CREATE TABLE org_invites (
  id          TEXT PRIMARY KEY,
  org_id      TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  role_id     TEXT NOT NULL REFERENCES roles(id),
  token_hash  TEXT NOT NULL UNIQUE,
  invited_by  TEXT NOT NULL,
  created_at  INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL,
  accepted_at INTEGER,
  accepted_by TEXT REFERENCES users(id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX org_invites_open ON org_invites(org_id, email) WHERE accepted_at IS NULL;

-- users.manage stays home-only. This one lets any org's roles manage that org's own people;
-- granted as a default to roles that hold the server-wide one. The owner re-maps it.
INSERT OR IGNORE INTO permissions (id, feature, description) VALUES
  ('org.members', 'orgs', 'Invite people to your own org, remove them and change their roles there');
INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
  SELECT DISTINCT role_id, 'org.members' FROM role_permissions
  WHERE permission_id = 'users.manage';
