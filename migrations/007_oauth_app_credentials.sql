CREATE TABLE IF NOT EXISTS user_oauth_apps (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('youtube', 'meta', 'tiktok')),
  client_id TEXT NOT NULL,
  client_secret_enc BYTEA NOT NULL,
  secret_last4 TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, provider)
);

ALTER TABLE user_oauth_apps ENABLE ROW LEVEL SECURITY;
