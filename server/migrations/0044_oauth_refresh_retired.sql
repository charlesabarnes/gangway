-- 0044: every refresh token a grant has rotated away, not only the last one.
--
-- A retired refresh token that comes back is replay and revokes its grant. With one remembered
-- token, a thief who refreshed twice pushed the real client's token out of memory, and the
-- real client's next refresh no longer revoked anything.
CREATE TABLE oauth_refresh_retired (
  hash       TEXT PRIMARY KEY,
  grant_id   TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  retired_at INTEGER NOT NULL
);
CREATE INDEX oauth_refresh_retired_grant_idx ON oauth_refresh_retired(grant_id);

INSERT INTO oauth_refresh_retired (hash, grant_id, retired_at)
  SELECT prev_refresh_hash, id, COALESCE(rotated_at, 0) FROM oauth_grants
   WHERE prev_refresh_hash IS NOT NULL;
