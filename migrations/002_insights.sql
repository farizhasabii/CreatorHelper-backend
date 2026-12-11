CREATE TABLE IF NOT EXISTS target_insights (
  post_target_id UUID PRIMARY KEY REFERENCES post_targets(id) ON DELETE CASCADE,
  views BIGINT,
  likes BIGINT,
  comments BIGINT,
  shares BIGINT,
  saves BIGINT,
  reach BIGINT,
  engagement_rate NUMERIC(6,2),
  raw_metrics JSONB NOT NULL DEFAULT '{}',
  fetch_error TEXT,
  fetched_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_target_insights_fetched_at ON target_insights(fetched_at DESC);
