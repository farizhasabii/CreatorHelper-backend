ALTER TABLE posts
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;

ALTER TABLE post_targets
  ADD COLUMN IF NOT EXISTS scheduled_at TIMESTAMPTZ;

ALTER TABLE post_targets
  DROP CONSTRAINT IF EXISTS post_targets_status_check;

ALTER TABLE post_targets
  ADD CONSTRAINT post_targets_status_check
  CHECK (status IN ('scheduled', 'queued', 'uploading', 'processing', 'published', 'failed', 'cancelled'));

CREATE INDEX IF NOT EXISTS idx_post_targets_scheduled_due
  ON post_targets(scheduled_at)
  WHERE status = 'scheduled';
