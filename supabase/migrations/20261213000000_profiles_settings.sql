-- Per-user settings, as one JSON object on the user's own profile row.
--
-- The first setting is `share_overlapping_miles`: where two trails share the
-- same ground (today the C&O Canal Towpath and the Potomac Heritage Trail), a
-- hike logged on one also counts toward the other. It is read entirely in the
-- browser (js/shared-miles.js); nothing in the database depends on it. Hikes
-- are still stored once, under the trail they were logged on.
--
-- WHY JSONB ON PROFILES rather than a column per setting or a settings table:
-- this is the start of a general "User Settings" panel, and each new option
-- should be an app change, not a migration. The app supplies a default for
-- every key it reads, so an empty object means "all defaults" and a key that
-- has never been written needs no backfill. If a setting ever has to be
-- queried or enforced in SQL, promote it to a real column then.
--
-- RLS is unchanged: "Users can update own profile" already limits writes to
-- the user's own row, and authenticated already has SELECT and UPDATE on
-- profiles.
ALTER TABLE profiles ADD COLUMN IF NOT EXISTS settings jsonb NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE profiles DROP CONSTRAINT IF EXISTS profiles_settings_is_object;
ALTER TABLE profiles ADD CONSTRAINT profiles_settings_is_object
  CHECK (jsonb_typeof(settings) = 'object');
