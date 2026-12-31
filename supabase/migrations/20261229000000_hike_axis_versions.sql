-- Keep logged hikes right when a trail's data changes.
--
-- A hike's start and end coordinates are facts. Its miles are positions on one
-- version of our mile axis, and go stale when that axis is rebuilt. These
-- columns let scripts/resnap-hikes.js re-measure hikes as part of a data
-- release. See "When trail data changes" in CLAUDE.md for the policy.

-- Which version of the trail's data start_mile and end_mile were measured on:
-- the trail's `dataVersion` in public/js/trails.js. Null means not recorded,
-- which is the truth for every row written before this column existed; the
-- script works those out by testing the row against the data itself.
ALTER TABLE hike_segments ADD COLUMN IF NOT EXISTS axis_version text;

-- Trail miles covered on the ground as it was when hiked. Equal to
-- |end_mile - start_mile| until a stretch is relocated: hike 5 miles of trail
-- that later becomes 7, and the span on the axis (progress) grows to 7 while
-- this stays 5. Not doubled for an out-and-back; trip_type records that.
-- Null where the row has no miles.
ALTER TABLE hike_segments ADD COLUMN IF NOT EXISTS hiked_miles float;

UPDATE hike_segments
  SET hiked_miles = round(abs(end_mile - start_mile)::numeric, 3)
  WHERE hiked_miles IS NULL AND start_mile IS NOT NULL AND end_mile IS NOT NULL;

-- Set when a release moved something the hiker should look at: 'relocated' when
-- a stretch inside the hike was, 'end-*' when an end could only be estimated.
-- The app shows it if the user's `review_major_reroutes` setting is on, and
-- clears it once they answer. Editing the hike's ends replaces the row, which
-- clears it too.
ALTER TABLE hike_segments ADD COLUMN IF NOT EXISTS review_reason text;

ALTER TABLE hike_segments DROP CONSTRAINT IF EXISTS hike_segments_review_reason_check;
ALTER TABLE hike_segments ADD CONSTRAINT hike_segments_review_reason_check
  CHECK (review_reason IS NULL OR review_reason IN ('relocated', 'end-relocated', 'end-off-trail'));

-- What changed, for telling the hiker, and whether each relocated stretch
-- counts as hiked. An array; the entries are described in js/reroutes.js.
ALTER TABLE hike_segments ADD COLUMN IF NOT EXISTS trail_changes jsonb;

ALTER TABLE hike_segments DROP CONSTRAINT IF EXISTS hike_segments_trail_changes_is_array;
ALTER TABLE hike_segments ADD CONSTRAINT hike_segments_trail_changes_is_array
  CHECK (trail_changes IS NULL OR jsonb_typeof(trail_changes) = 'array');

-- What a row said before each re-measure, so a bad release can be undone and
-- "why did my mileage change?" has an answer. One row per hike per release.
CREATE TABLE IF NOT EXISTS hike_segment_revisions (
  id            uuid primary key default gen_random_uuid(),
  segment_id    uuid not null references hike_segments on delete cascade,
  user_id       uuid not null references auth.users,
  revised_at    timestamptz not null default now(),
  -- 'update': the trail itself changed. 'correction': our data was wrong.
  change_type   text not null check (change_type IN ('update', 'correction')),
  from_version  text,
  to_version    text not null,
  route_id      text,
  start_lat     float not null,
  start_lng     float not null,
  end_lat       float not null,
  end_lng       float not null,
  start_mile    float,
  end_mile      float,
  hiked_miles   float,
  states        text,
  review_reason text,
  trail_changes jsonb
);

CREATE INDEX IF NOT EXISTS hike_segment_revisions_segment_idx
  ON hike_segment_revisions (segment_id, revised_at);

-- Users may read the history of their own hikes. Only a release writes it, so
-- there is deliberately no insert, update or delete policy.
ALTER TABLE hike_segment_revisions ENABLE ROW LEVEL SECURITY;

CREATE POLICY "Users can view own hike revisions"
  ON hike_segment_revisions FOR SELECT
  USING (auth.uid() = user_id);

REVOKE ALL ON public.hike_segment_revisions FROM anon, authenticated;
GRANT SELECT ON public.hike_segment_revisions TO authenticated;
