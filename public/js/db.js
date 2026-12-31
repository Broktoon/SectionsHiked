// All Supabase database calls live here.
// Requires auth.js to be loaded first (provides window.sb).

async function getAllSegments(userId) {
  const { data, error } = await sb.from('hike_segments')
    // route_kind is selected because progress counts SPINE mileage only — a
    // Mount Vernon Trail hike must not land in the same total as a C&O mile.
    // This list is explicit, so a new column has to be added here or it never
    // reaches the caller.
    .select('id, trail_id, start_lat, start_lng, end_lat, end_lng, start_mile, end_mile, hiked_miles, '
      // Read by reroutes.js.
      + 'review_reason, trail_changes, '
      + 'states, date_begun, route_kind, route_id, hike_group_id, '
      // Read by the hike log (hike-log.js).
      + 'date_completed, duration_minutes, trip_type, notes, flora_fauna, created_at')
    .eq('user_id', userId);
  if (error) throw error;
  return data ?? [];
}

async function getSegments(userId, trailId) {
  const { data, error } = await sb.from('hike_segments')
    .select('*')
    .eq('user_id', userId)
    .eq('trail_id', trailId)
    .order('hiked_date', { ascending: false });
  if (error) throw error;
  return data ?? [];
}

async function addSegment(seg) {
  const { data, error } = await sb.from('hike_segments')
    .insert(seg)
    .select()
    .single();
  if (error) throw error;
  return data;
}

// One hike that crosses between routes becomes several rows — one per
// continuous span on one route — inserted together so a partial write cannot
// leave half an outing recorded. They share a hike_group_id.
async function addSegments(segs) {
  const { data, error } = await sb.from('hike_segments')
    .insert(segs)
    .select();
  if (error) throw error;
  return data ?? [];
}

// User settings live as one JSON object on the user's profile row. Returns
// null rather than throwing when they cannot be read (the column does not
// exist until migration 20261213000000 is applied), so the app falls back to
// its defaults instead of failing to start.
async function getUserSettings(userId) {
  const { data, error } = await sb.from('profiles')
    .select('settings')
    .eq('id', userId)
    .single();
  if (error) {
    console.warn('User settings unavailable:', error.message);
    return null;
  }
  return data?.settings ?? {};
}

async function saveUserSettings(userId, settings) {
  const { error } = await sb.from('profiles')
    .update({ settings })
    .eq('id', userId);
  if (error) throw error;
}

// The same fields on every row of one hike, in a single request: editing a
// hike's details only. Returns the updated rows.
async function updateSegments(ids, fields) {
  const { data, error } = await sb.from('hike_segments')
    .update(fields)
    .in('id', ids)
    .select();
  if (error) throw error;
  return data ?? [];
}

// Every row of one hike, in a single request so a failure cannot leave half of
// an outing behind.
async function deleteSegments(ids) {
  const { error } = await sb.from('hike_segments')
    .delete()
    .in('id', ids);
  if (error) throw error;
}

async function deleteSegment(id) {
  const { error } = await sb.from('hike_segments')
    .delete()
    .eq('id', id);
  if (error) throw error;
}
