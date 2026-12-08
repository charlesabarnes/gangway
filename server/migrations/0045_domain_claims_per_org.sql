-- 0045: a domain name is claimed once per org, and proven by one org at a time.
--
-- The name was unique on the whole server, so a claim nobody had proven still kept every other
-- org off that name. Now each org may hold its own claim, only one of them can be active, and
-- only an active claim stands in another org's way.
CREATE TABLE domains_next (
  id            TEXT PRIMARY KEY,
  org_id        TEXT NOT NULL DEFAULT '00000000000000000000000000' REFERENCES orgs(id),
  name          TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('wildcard','exact')),
  project_id    TEXT REFERENCES projects(id) ON DELETE CASCADE,
  preview_id    TEXT REFERENCES previews(id) ON DELETE CASCADE,
  status        TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','active','failed')),
  claim_id      TEXT NOT NULL UNIQUE,
  routing_ok    INTEGER NOT NULL DEFAULT 0 CHECK (routing_ok IN (0,1)),
  last_error    TEXT,
  checked_at    INTEGER,
  verified_at   INTEGER,
  created_by    TEXT,
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL,
  CHECK (project_id IS NULL OR preview_id IS NULL),
  CHECK (kind = 'exact' OR preview_id IS NULL),
  UNIQUE (org_id, name)
);
INSERT INTO domains_next (id, org_id, name, kind, project_id, preview_id, status, claim_id,
                          routing_ok, last_error, checked_at, verified_at, created_by,
                          created_at, updated_at)
  SELECT id, org_id, name, kind, project_id, preview_id, status, claim_id, routing_ok,
         last_error, checked_at, verified_at, created_by, created_at, updated_at
    FROM domains;
DROP TABLE domains;
ALTER TABLE domains_next RENAME TO domains;
CREATE INDEX domains_project_idx ON domains(project_id);
CREATE INDEX domains_preview_idx ON domains(preview_id);
CREATE UNIQUE INDEX domains_one_active ON domains(name) WHERE status = 'active';
