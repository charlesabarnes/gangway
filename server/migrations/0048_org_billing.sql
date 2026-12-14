-- 0048: an org's own people see its plan and change or cancel it. Granted as a default to roles
-- that already manage the org's people. The owner re-maps it.
INSERT OR IGNORE INTO permissions (id, feature, description) VALUES
  ('org.billing', 'orgs', 'See your own org''s plan and what it costs, change it and cancel it');
INSERT OR IGNORE INTO role_permissions (role_id, permission_id)
  SELECT DISTINCT role_id, 'org.billing' FROM role_permissions
  WHERE permission_id = 'org.members';
