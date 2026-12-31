-- Before going live: let people delete their account, and make table
-- permissions the same on every database.

-- 1. ACCOUNT DELETION
--
-- Deleting a user was impossible: every table pointed at auth.users with no
-- delete rule, so the profile row alone blocked it. Now a user's rows go with
-- the user, whether deleted from the app or from the Supabase dashboard.
ALTER TABLE public.profiles
  DROP CONSTRAINT profiles_id_fkey,
  ADD CONSTRAINT profiles_id_fkey
    FOREIGN KEY (id) REFERENCES auth.users (id) ON DELETE CASCADE;

ALTER TABLE public.hike_sections
  DROP CONSTRAINT hike_sections_user_id_fkey,
  ADD CONSTRAINT hike_sections_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE CASCADE;

ALTER TABLE public.hike_section_revisions
  DROP CONSTRAINT hike_section_revisions_user_id_fkey,
  ADD CONSTRAINT hike_section_revisions_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE CASCADE;

ALTER TABLE public.badges
  DROP CONSTRAINT badges_user_id_fkey,
  ADD CONSTRAINT badges_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES auth.users (id) ON DELETE CASCADE;

-- Called from Settings in the app. It takes no argument on purpose: the only
-- account it can ever delete is the caller's own.
CREATE FUNCTION public.delete_my_account()
RETURNS void
LANGUAGE plpgsql
SECURITY DEFINER SET search_path = ''
AS $$
BEGIN
  IF auth.uid() IS NULL THEN
    RAISE EXCEPTION 'Not signed in';
  END IF;
  DELETE FROM auth.users WHERE id = auth.uid();
END;
$$;

REVOKE ALL ON FUNCTION public.delete_my_account() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.delete_my_account() TO authenticated;

-- 2. TABLE PERMISSIONS
--
-- Row level security decides which ROWS a user reaches; these decide whether a
-- role reaches the table at all. Supabase projects differ in what they grant
-- by default (the production project gave the anonymous role everything), so
-- state it outright. Nobody signed out needs any table.
REVOKE ALL ON public.profiles, public.hike_sections,
              public.hike_section_revisions, public.badges
  FROM anon, authenticated;

GRANT SELECT, UPDATE                 ON public.profiles               TO authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hike_sections          TO authenticated;
GRANT SELECT                         ON public.hike_section_revisions TO authenticated;
GRANT SELECT, INSERT                 ON public.badges                 TO authenticated;

-- And for tables added later: nothing until a migration grants it.
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon, authenticated;

-- 3. The temporary view from 20261231000000. The deployed app has used
-- hike_sections since commit 885345f.
DROP VIEW public.hike_segments;
