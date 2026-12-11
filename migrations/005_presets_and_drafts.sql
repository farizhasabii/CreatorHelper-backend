CREATE TABLE IF NOT EXISTS caption_presets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  footer_text TEXT NOT NULL DEFAULT '',
  default_hashtags TEXT[] NOT NULL DEFAULT '{}',
  default_platforms TEXT[] NOT NULL DEFAULT '{}',
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_caption_presets_user ON caption_presets(user_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS post_drafts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title TEXT NOT NULL DEFAULT '',
  base_description TEXT NOT NULL DEFAULT '',
  media_asset_id UUID REFERENCES media_assets(id) ON DELETE SET NULL,
  selected_platforms TEXT[] NOT NULL DEFAULT '{}',
  platform_drafts JSONB NOT NULL DEFAULT '{}',
  platform_options JSONB NOT NULL DEFAULT '{}',
  scheduled_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_post_drafts_user ON post_drafts(user_id, updated_at DESC);
