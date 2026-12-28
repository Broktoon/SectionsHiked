// hike-log.js — the "Recent hikes" list on a trail page and the Hike Log screen.
//
// Both work from the rows app.js already holds in memory (_allSegments), so
// there is no paging and nothing extra to load.
//
// A HIKE IS NOT ALWAYS ONE ROW. An outing that crosses between routes is stored
// as one row per route, sharing a hike_group_id, and a hike shared from an
// overlapping trail (shared-miles.js) can project onto several routes at once.
// groupHikes() folds all of those back into the single outing the hiker
// remembers, and everything here lists, counts and deletes outings.
//
// Notes and flora/fauna are free text typed by the user: anything that goes
// into innerHTML must pass through escapeHtml().
//
// Uses globals from app.js (_allSegments, _currentTrail, trailSegments,
// segmentMiles, formatDate, showTrail, showDashboard, renderDashboard,
// renderTrailInfo), map.js (redrawSegments, focusSegments) and db.js.

const RECENT_HIKE_COUNT = 3;

const TRIP_TYPE_LABELS = {
  'one-way': 'One-way',
  'out-and-back': 'Out & back',
  'loop': 'Loop',
};

let _logFilter = '';            // trail id, or '' for every trail
let _logReturnTrailId = null;   // trail page the log was opened from, if any

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, c => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

function trailName(trailId) {
  return (TRAILS.find(t => t.id === trailId) || {}).name ?? trailId;
}

// ------------------------------------------------------------ rows -> hikes

// `rows` are what one view shows: a trail's own rows plus any projected onto
// it, or simply every stored row. Newest first by the date HIKED, not the date
// logged; created_at only breaks ties within a day.
function groupHikes(rows, allRows) {
  const byId = new Map(allRows.map(r => [r.id, r]));
  const hikes = new Map();

  for (const row of rows) {
    // Notes, duration and the rest live only on the stored row.
    const stored = row.projected ? (byId.get(row.source_id) ?? row) : row;
    const key = stored.hike_group_id ?? stored.id;
    if (!hikes.has(key)) {
      hikes.set(key, {
        key,
        trailId: row.trail_id,          // the trail whose miles are shown
        loggedOn: stored.trail_id,      // the trail it was recorded under
        info: stored,                   // details are the same on every leg
        rows: [],
        stored: new Map(),
      });
    }
    const hike = hikes.get(key);
    hike.rows.push(row);
    hike.stored.set(stored.id, stored);
  }

  const lowMile = r => Math.min(r.start_mile ?? Infinity, r.end_mile ?? Infinity);
  const offSpine = r => ((r.route_kind ?? 'spine') === 'spine' ? 0 : 1);
  for (const hike of hikes.values()) {
    hike.rows.sort((a, b) => offSpine(a) - offSpine(b) || (lowMile(a) < lowMile(b) ? -1 : 1));
  }

  const date = h => h.info.date_begun ?? '';
  const logged = h => h.info.created_at ?? '';
  return [...hikes.values()].sort((a, b) =>
    date(b).localeCompare(date(a)) || logged(b).localeCompare(logged(a)));
}

function hikesForTrail(trailId) {
  return groupHikes(trailSegments(trailId), _allSegments);
}

// ------------------------------------------------------------ describing one

function _hikeMilesText(hike) {
  const miles = hike.rows.reduce((sum, r) => sum + segmentMiles(r), 0);
  // A row with no miles is measured in a straight line, so say it is rough.
  const rough = hike.rows.some(r => r.start_mile == null || r.end_mile == null);
  return `${rough ? '~' : ''}${miles.toFixed(1)} mi`;
}

// A side route or alternate counts its own miles from zero, so its range is
// labelled: unlabelled it would read as a position on the main trail.
function _hikeRangeText(hike) {
  const kinds = { side: ' (side route)', alternate: ' (alternate)' };
  return hike.rows
    .filter(r => r.start_mile != null && r.end_mile != null)
    .map(r => {
      const lo = Math.min(r.start_mile, r.end_mile).toFixed(1);
      const hi = Math.max(r.start_mile, r.end_mile).toFixed(1);
      return `Mile ${lo} → ${hi}${kinds[r.route_kind] ?? ''}`;
    })
    .join(' + ');
}

function _hikeStatesText(hike) {
  const states = new Set();
  for (const row of hike.stored.values()) {
    (row.states ?? '').split(' · ').forEach(s => { if (s) states.add(s); });
  }
  return [...states].join(' · ');
}

function _durationText(minutes) {
  if (!minutes) return '';
  const unit = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
  if (minutes % 1440 === 0) return unit(minutes / 1440, 'day');
  const hours = Math.floor(minutes / 60), rest = minutes % 60;
  return [hours && unit(hours, 'hr'), rest && `${rest} min`].filter(Boolean).join(' ');
}

// Stored as a JSON array of entries; plain text is accepted as one entry.
function _floraList(raw) {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) return parsed.map(String);
  } catch (e) { /* not JSON */ }
  return [String(raw)];
}

function _hikeDateText(hike) {
  return hike.info.date_begun ? formatDate(hike.info.date_begun) : 'No date';
}

function _hikeHeadlineHtml(hike) {
  const where = [_hikeRangeText(hike), _hikeStatesText(hike)].filter(Boolean).join(' · ');
  return `
    <span class="hike-date">${escapeHtml(_hikeDateText(hike))}</span>
    <span class="hike-miles">${escapeHtml(_hikeMilesText(hike))}</span>
    <span class="hike-where">${escapeHtml(where)}</span>`;
}

function _loggedOnHtml(hike) {
  return hike.loggedOn === hike.trailId ? ''
    : `<span class="hike-shared">Logged on ${escapeHtml(trailName(hike.loggedOn))}</span>`;
}

// ------------------------------------------------- recent hikes (trail page)

function renderRecentHikes(trail) {
  const hikes = hikesForTrail(trail.id);
  const list = document.getElementById('recent-hikes-list');
  const seeAll = document.getElementById('recent-see-all');

  seeAll.classList.toggle('hidden', hikes.length === 0);
  seeAll.textContent = hikes.length === 1 ? 'See hike details →' : `See all ${hikes.length} hikes →`;

  if (hikes.length === 0) {
    list.innerHTML = '<p class="hike-empty">No hikes logged on this trail yet.</p>';
    return;
  }

  const recent = hikes.slice(0, RECENT_HIKE_COUNT);
  list.innerHTML = recent.map((hike, i) => {
    const extra = [
      _durationText(hike.info.duration_minutes),
      TRIP_TYPE_LABELS[hike.info.trip_type],
      hike.info.notes,
    ].filter(Boolean).map(escapeHtml).join(' · ');
    return `
      <button type="button" class="hike-row" data-idx="${i}" title="Show on map">
        ${_hikeHeadlineHtml(hike)}
        ${extra ? `<span class="hike-extra">${extra}</span>` : ''}
        ${_loggedOnHtml(hike)}
      </button>`;
  }).join('');

  list.querySelectorAll('.hike-row').forEach(btn => {
    btn.addEventListener('click', () => focusSegments(recent[Number(btn.dataset.idx)].rows));
  });
}

// ------------------------------------------------------------ hike log screen

function isHikeLogOpen() {
  return !document.getElementById('log-view').classList.contains('hidden');
}

// Opened from a trail page the log starts on that trail; from the dashboard it
// starts on all of them.
function showHikeLog(trailId) {
  exitSelectMode();
  exitFormMode();
  closeSegmentDrawer();
  _logReturnTrailId = trailId ?? null;
  _logFilter = trailId ?? '';
  document.getElementById('log-back-btn').textContent =
    `← ${trailId ? trailName(trailId) : 'Dashboard'}`;
  document.getElementById('dashboard-view').classList.add('hidden');
  document.getElementById('map-view').classList.add('hidden');
  document.getElementById('log-view').classList.remove('hidden');
  renderHikeLog();
  document.getElementById('log-view').scrollTop = 0;
}

function hideHikeLog() {
  document.getElementById('log-view').classList.add('hidden');
}

function _renderLogFilter() {
  const select = document.getElementById('log-trail-filter');
  const used = TRAILS.filter(t => t.id === _logFilter || trailSegments(t.id).length > 0);
  select.innerHTML = '<option value="">All trails</option>' + used.map(t =>
    `<option value="${escapeHtml(t.id)}">${escapeHtml(t.name)}</option>`).join('');
  select.value = _logFilter;
}

function _hikeDetailsHtml(hike) {
  const { info } = hike;
  const facts = [
    info.date_completed && info.date_completed !== info.date_begun
      && ['Completed', formatDate(info.date_completed)],
    info.duration_minutes && ['Duration', _durationText(info.duration_minutes)],
    TRIP_TYPE_LABELS[info.trip_type] && ['Trip type', TRIP_TYPE_LABELS[info.trip_type]],
    _floraList(info.flora_fauna).length
      && ['Flora / fauna', _floraList(info.flora_fauna).join(', ')],
    info.notes && ['Notes', info.notes],
  ].filter(Boolean);

  return facts.length
    ? `<dl class="hike-facts">${facts.map(([label, text]) =>
        `<dt>${label}</dt><dd>${escapeHtml(text)}</dd>`).join('')}</dl>`
    : '<p class="hike-empty">No notes or other details were recorded.</p>';
}

function renderHikeLog() {
  _renderLogFilter();
  // Across every trail, use the stored rows: a hike shared between two trails
  // is still one hike and is listed once, under the trail it was logged on.
  const hikes = _logFilter ? hikesForTrail(_logFilter) : groupHikes(_allSegments, _allSegments);
  const list = document.getElementById('log-list');
  document.getElementById('log-count').textContent =
    `${hikes.length} hike${hikes.length === 1 ? '' : 's'}`;

  if (hikes.length === 0) {
    list.innerHTML = '<p class="hike-empty">No hikes logged yet. Open a trail and choose “Track a Segment” to add one.</p>';
    return;
  }

  const years = new Map();
  hikes.forEach((hike, i) => {
    const year = hike.info.date_begun ? hike.info.date_begun.slice(0, 4) : 'No date';
    if (!years.has(year)) years.set(year, []);
    years.get(year).push(i);
  });

  list.innerHTML = [...years].map(([year, idxs]) => `
    <section class="log-year">
      <h3 class="log-year-heading">${escapeHtml(year)}
        <span class="log-year-count">${idxs.length} hike${idxs.length === 1 ? '' : 's'}</span></h3>
      ${idxs.map(i => `
        <details class="log-hike">
          <summary class="hike-row">
            ${_hikeHeadlineHtml(hikes[i])}
            ${_logFilter ? '' : `<span class="hike-trail">${escapeHtml(trailName(hikes[i].trailId))}</span>`}
            ${_loggedOnHtml(hikes[i])}
          </summary>
          <div class="log-hike-body">
            ${_hikeDetailsHtml(hikes[i])}
            <div class="log-hike-actions">
              <button type="button" class="btn btn-outline log-map-btn" data-idx="${i}">Show on map</button>
              <button type="button" class="btn log-delete-btn" data-idx="${i}">Delete</button>
            </div>
          </div>
        </details>`).join('')}
    </section>`).join('');

  list.querySelectorAll('.log-map-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      const hike = hikes[Number(btn.dataset.idx)];
      showTrail(hike.trailId, hike.rows);
    });
  });
  list.querySelectorAll('.log-delete-btn').forEach(btn => {
    btn.addEventListener('click', () => _deleteHike(hikes[Number(btn.dataset.idx)], btn));
  });
}

// Deletes the whole outing: every stored row of it, in one request.
async function _deleteHike(hike, btn) {
  // Every stored leg, including any that does not show on the filtered trail.
  const group = hike.info.hike_group_id;
  const ids = _allSegments
    .filter(s => hike.stored.has(s.id) || (group && s.hike_group_id === group))
    .map(s => s.id);

  const shared = hike.loggedOn === hike.trailId ? ''
    : ` It was logged on the ${trailName(hike.loggedOn)} and will be removed from both trails.`;
  if (!confirm(`Delete this hike (${_hikeDateText(hike)}, ${_hikeMilesText(hike)})?${shared} This can’t be undone.`)) return;

  btn.disabled = true;
  btn.textContent = 'Deleting…';
  try {
    await deleteSegments(ids);
  } catch (e) {
    console.error('Delete failed:', e);
    btn.disabled = false;
    btn.textContent = 'Delete failed. Try again';
    return;
  }
  const gone = new Set(ids);
  _allSegments = _allSegments.filter(s => !gone.has(s.id));
  renderDashboard();
  if (_currentTrail) {
    // The trail page is still loaded behind the log; keep it in step.
    renderTrailInfo(_currentTrail, trailSegments(_currentTrail.id));
    redrawSegments(trailSegments(_currentTrail.id));
  }
  renderHikeLog();
}

function initHikeLog() {
  document.getElementById('dashboard-log-btn').addEventListener('click', () => showHikeLog());
  document.getElementById('recent-see-all').addEventListener('click', () => {
    if (_currentTrail) showHikeLog(_currentTrail.id);
  });
  document.getElementById('log-back-btn').addEventListener('click', () => {
    if (_logReturnTrailId) showTrail(_logReturnTrailId);
    else showDashboard();
  });
  document.getElementById('log-trail-filter').addEventListener('change', e => {
    _logFilter = e.target.value;
    renderHikeLog();
  });
}

if (typeof module !== 'undefined' && module.exports) {
  module.exports = { groupHikes, escapeHtml, _durationText, _floraList };
}
