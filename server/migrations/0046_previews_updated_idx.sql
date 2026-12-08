-- The operator pages every org's previews by when they last changed.
CREATE INDEX previews_updated_idx ON previews(updated_at, id);
