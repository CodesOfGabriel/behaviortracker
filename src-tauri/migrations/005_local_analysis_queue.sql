ALTER TABLE local_tracking_jobs ADD COLUMN submission_json TEXT;
ALTER TABLE local_tracking_jobs ADD COLUMN started_at TEXT;
CREATE INDEX idx_local_tracking_pending ON local_tracking_jobs(state, experiment_id);
