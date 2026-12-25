-- Migrations only ever add things: during a deploy the old version still runs
-- for a moment next to the new one.
-- Days are calendar days in TIMEZONE. The app computes them, the database only stores them.

CREATE TABLE sites (
  id smallint PRIMARY KEY,
  name text NOT NULL,
  urls text[] NOT NULL CHECK (cardinality(urls) > 0),   -- the current one first
  active boolean NOT NULL DEFAULT true,
  scanner_notes text
);

CREATE TABLE institutions (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  name text NOT NULL UNIQUE,
  city text,
  configured boolean NOT NULL DEFAULT false,            -- named in the config, so an import never removes it
  logo_url text CHECK (logo_url ~* '^https://'),        -- only ever set by the config
  logo_bytes bytea CHECK (octet_length(logo_bytes) <= 524288),
  logo_type text CHECK (logo_type IN ('image/png', 'image/jpeg', 'image/webp', 'image/svg+xml', 'image/x-icon')),
  logo_fetched_at timestamptz,
  logo_tried_at timestamptz,
  CHECK (num_nonnulls(logo_bytes, logo_type, logo_fetched_at) IN (0, 3))
);

CREATE TABLE rubrics (
  version int PRIMARY KEY,                              -- the highest one is active
  definition jsonb NOT NULL
);

CREATE TABLE imports (
  id boolean PRIMARY KEY DEFAULT true CHECK (id),       -- one row at most
  as_of date NOT NULL,
  meta json,                                            -- json, not jsonb: kept word for word
  imported_at timestamptz NOT NULL
);

CREATE TABLE scan_runs (
  id uuid PRIMARY KEY,
  day date NOT NULL,                                    -- day of started_at
  started_at timestamptz NOT NULL,
  finished_at timestamptz,
  payload_sha256 text,
  answer jsonb,                                         -- given again when the same result is sent twice
  CHECK (finished_at >= started_at),
  CHECK (num_nonnulls(finished_at, payload_sha256, answer) IN (0, 3))
);

CREATE TABLE site_checks (
  run_id uuid NOT NULL REFERENCES scan_runs,
  site_id smallint NOT NULL REFERENCES sites,
  outcome text NOT NULL CHECK (outcome IN ('ok', 'partial', 'old_copy', 'failed', 'not_checked')),
  why text,                                             -- why the server lowered the outcome
  message text,                                         -- what the scanner said
  checked_at timestamptz,
  content_as_of timestamptz,
  content_day date,
  listed_count int CHECK (listed_count >= 0),
  PRIMARY KEY (run_id, site_id),
  CHECK (outcome <> 'ok' OR num_nonnulls(checked_at, content_as_of, content_day, listed_count) = 4)
);
CREATE INDEX ON site_checks (site_id, outcome, content_day);

CREATE TABLE postings (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  external_id text NOT NULL,                            -- the current one, see posting_ids
  site_id smallint NOT NULL REFERENCES sites,
  institution_id int NOT NULL REFERENCES institutions,
  unit text,
  city text,
  title text NOT NULL CHECK (btrim(title) <> ''),
  topic text,
  link text NOT NULL CHECK (link ~* '^https?://'),      -- keeps javascript: links out
  detail_link text CHECK (detail_link ~* '^https?://'),
  posted_on date,
  deadline_on date,
  starts text,
  contract text,
  salary text,
  language text,
  degree_note text,
  note text,                                            -- a remark for the details, not history
  first_seen_on date NOT NULL,
  last_seen_on date NOT NULL,                           -- day of the page content, not of the check
  baseline boolean NOT NULL DEFAULT false,
  duplicate_of int,
  duplicate_note text,
  raw json,                                             -- the original object of an import
  data_as_of timestamptz NOT NULL,                      -- start of the run that last set fields
  opened_at timestamptz,
  is_primary boolean NOT NULL GENERATED ALWAYS AS (duplicate_of IS NULL) STORED,
  points_to_primary boolean GENERATED ALWAYS AS (CASE WHEN duplicate_of IS NOT NULL THEN true END) STORED,
  CHECK (duplicate_of <> id),
  UNIQUE (id, is_primary),
  -- A duplicate can only point to a primary, so there are no chains.
  FOREIGN KEY (duplicate_of, points_to_primary) REFERENCES postings (id, is_primary) DEFERRABLE INITIALLY DEFERRED
);
CREATE INDEX ON postings (duplicate_of);

CREATE TABLE posting_ids (                              -- every current and former external id
  external_id text PRIMARY KEY,
  posting_id int NOT NULL REFERENCES postings DEFERRABLE INITIALLY DEFERRED,
  UNIQUE (posting_id, external_id)
);
ALTER TABLE postings ADD FOREIGN KEY (id, external_id)
  REFERENCES posting_ids (posting_id, external_id) DEFERRABLE INITIALLY DEFERRED;

CREATE TABLE posting_changes (
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id int NOT NULL REFERENCES postings,
  run_id uuid REFERENCES scan_runs,                     -- null: imported
  changed_on date,
  recorded_at timestamptz NOT NULL,                     -- when it became visible in the dashboard
  field text NOT NULL CHECK (field IN ('title', 'deadline_on', 'link', 'duplicate_of', 'note')),
  old_value text,
  new_value text,
  note text,
  UNIQUE (posting_id, run_id, field)
);

CREATE TABLE ratings (                                  -- the chosen levels, never a score
  posting_id int PRIMARY KEY REFERENCES postings,
  rubric_version int NOT NULL REFERENCES rubrics,
  parts jsonb NOT NULL,
  exclusions text[] NOT NULL,
  basis text NOT NULL CHECK (basis IN ('ad_read', 'title_only')),
  rated_at timestamptz NOT NULL
);

CREATE TABLE badges (                                   -- a log, rows are only added; the newest one of a posting counts, and the strongest of its group
  id int GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  posting_id int NOT NULL REFERENCES postings,
  badge text CHECK (badge IN ('interested', 'applying', 'applied', 'not_interested')),
  at timestamptz NOT NULL,
  imported boolean NOT NULL DEFAULT false
);
CREATE INDEX ON badges (posting_id);

-- Only a good check can mark a posting as gone. Nobody looks at a site that was switched off, so its postings are not listed.
CREATE VIEW posting_listing AS
SELECT p.id,
  coalesce(p.duplicate_of, p.id) AS primary_id,
  l.listed,
  CASE
    WHEN l.listed THEN NULL
    WHEN p.last_seen_on < i.as_of THEN p.last_seen_on + 1
    ELSE (SELECT min(c.content_day) FROM site_checks c
          WHERE c.site_id = p.site_id AND c.outcome = 'ok' AND c.content_day > p.last_seen_on)
  END AS gone_on
FROM postings p
JOIN sites s ON s.id = p.site_id
LEFT JOIN imports i ON true
LEFT JOIN (SELECT site_id, max(content_day) AS day FROM site_checks WHERE outcome = 'ok' GROUP BY site_id) ok
  ON ok.site_id = p.site_id
CROSS JOIN LATERAL (SELECT s.active AND p.last_seen_on >= coalesce(ok.day, i.as_of, p.last_seen_on) AS listed) l;
