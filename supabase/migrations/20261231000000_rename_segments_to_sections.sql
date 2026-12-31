-- "Section" replaces "segment" everywhere, to match the site's name.
--
-- A hiker's logged piece of trail is a HIKE SECTION: hike_sections,
-- hike_section_id. Plain section_id is already the trail data's own named
-- sections (points.json, *_meta.json), so it is never used for a hike.
--
-- Renames only: no row is touched, and row level security, policies, grants and
-- foreign keys stay with the tables.

ALTER TABLE public.hike_segments RENAME TO hike_sections;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_pkey TO hike_sections_pkey;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_user_id_fkey TO hike_sections_user_id_fkey;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_route_kind_check TO hike_sections_route_kind_check;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_trip_type_check TO hike_sections_trip_type_check;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_review_reason_check TO hike_sections_review_reason_check;
ALTER TABLE public.hike_sections RENAME CONSTRAINT hike_segments_trail_changes_is_array TO hike_sections_trail_changes_is_array;
ALTER INDEX public.hike_segments_group_idx RENAME TO hike_sections_group_idx;
ALTER POLICY "Users can manage own hike segments" ON public.hike_sections
  RENAME TO "Users can manage own hike sections";

ALTER TABLE public.hike_segment_revisions RENAME TO hike_section_revisions;
ALTER TABLE public.hike_section_revisions RENAME COLUMN segment_id TO hike_section_id;
ALTER TABLE public.hike_section_revisions RENAME CONSTRAINT hike_segment_revisions_pkey TO hike_section_revisions_pkey;
ALTER TABLE public.hike_section_revisions RENAME CONSTRAINT hike_segment_revisions_user_id_fkey TO hike_section_revisions_user_id_fkey;
ALTER TABLE public.hike_section_revisions RENAME CONSTRAINT hike_segment_revisions_segment_id_fkey TO hike_section_revisions_hike_section_id_fkey;
ALTER TABLE public.hike_section_revisions RENAME CONSTRAINT hike_segment_revisions_change_type_check TO hike_section_revisions_change_type_check;
-- Rebuilt, not renamed: an index keeps the old name of a renamed column.
DROP INDEX public.hike_segment_revisions_segment_idx;
CREATE INDEX hike_section_revisions_hike_section_idx
  ON public.hike_section_revisions (hike_section_id, revised_at);

-- TEMPORARY. The app as deployed before this migration, and any browser tab
-- still open on it, reads and writes the old name. Drop this view in the next
-- migration. security_invoker makes the table's own policies apply through it.
CREATE VIEW public.hike_segments WITH (security_invoker = true) AS
  SELECT * FROM public.hike_sections;
REVOKE ALL ON public.hike_segments FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.hike_segments TO authenticated;
