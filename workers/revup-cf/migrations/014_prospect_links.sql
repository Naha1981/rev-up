-- Tracked prospect links.
--
-- workers/revup-cf/src/index.ts already reads and writes cf_prospect_link:
--   INSERT INTO cf_prospect_link(id,workspace_id,slug,prospect_name,target_url)
--   UPDATE cf_prospect_link SET click_count=click_count+1, first_clicked_at=COALESCE(...), last_clicked_at=now()
--          WHERE lower(slug)=lower($1) RETURNING target_url
--   SELECT * FROM cf_prospect_link WHERE workspace_id=$1 ORDER BY created_at DESC LIMIT 100
--
-- No earlier migration creates it, so on a database built only from this
-- directory the table is absent. The /t/<slug> handler then throws, the catch
-- sends the visitor to "/" instead of the target, and no click is counted.
--
-- Isolated only. No data is written by this file.

BEGIN;

CREATE TABLE IF NOT EXISTS cf_prospect_link (
  id               uuid PRIMARY KEY,
  workspace_id     uuid NOT NULL,
  slug             text NOT NULL,
  prospect_name    text NOT NULL,
  target_url       text NOT NULL,
  click_count      integer NOT NULL DEFAULT 0,
  first_clicked_at timestamptz,
  last_clicked_at  timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- The redirect handler looks the row up by lower(slug), so that is the unique key.
CREATE UNIQUE INDEX IF NOT EXISTS cf_prospect_link_slug_key
  ON cf_prospect_link (lower(slug));

-- The prospect list reads one workspace's links newest first.
CREATE INDEX IF NOT EXISTS cf_prospect_link_workspace_created_idx
  ON cf_prospect_link (workspace_id, created_at DESC);

COMMIT;
