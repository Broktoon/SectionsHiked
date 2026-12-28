// Main app logic: dashboard, trail selection, view switching.
// Requires auth.js, db.js, trails.js, and map.js to be loaded first.

let _currentUser = null;
let _allSegments = [];
let _currentTrail = null;
let _pendingStart = null;
let _pendingEnd = null;
let _pendingStates = null;
let _drawerOpen = false;
let _floraEntries = [];
let _formModeActive = false;

// User settings. Every key the app reads has a default here, so a profile
// that has never saved a setting (or a database without the settings column
// yet) behaves exactly as the defaults say.
const SETTINGS_DEFAULTS = {
  // Count a hike on every trail that shares its ground (shared-miles.js).
  // Off by default: it changes what the progress bars mean, so it is the
  // hiker's choice to make.
  share_overlapping_miles: false,
};
let _settings = { ...SETTINGS_DEFAULTS };
let _settingsSaveable = true;

// The rows shown and counted on one trail: its own, plus other trails' hikes
// projected onto it when the hiker has chosen to share overlapping miles.
function trailSegments(trailId) {
  return segmentsForTrail(_allSegments, trailId, _settings.share_overlapping_miles);
}

const TRAIL_GROUPS = [
  { category: 'nst',   heading: 'National Scenic Trails' },
  { category: 'other', heading: 'Other Trails' },
];
const trailCategory = t => t.category ?? 'nst';

const DEFAULT_MILE_NOTE = 'Miles are northbound (NOBO) — the same numbers on trail signs and in guidebooks like the AWOL.';
const DEFAULT_MILE_LABEL = 'Northbound mile';

const STATE_NAMES = {
  AL:'Alabama', AZ:'Arizona', CA:'California', CO:'Colorado',
  CT:'Connecticut', DC:'District of Columbia', FL:'Florida',
  GA:'Georgia', ID:'Idaho', MA:'Massachusetts', MD:'Maryland',
  ME:'Maine', MI:'Michigan', MN:'Minnesota', MS:'Mississippi',
  MT:'Montana', NC:'North Carolina', ND:'North Dakota', NH:'New Hampshire',
  NJ:'New Jersey', NM:'New Mexico', NY:'New York', OH:'Ohio',
  OR:'Oregon', PA:'Pennsylvania', TN:'Tennessee', VA:'Virginia',
  VT:'Vermont', WA:'Washington', WI:'Wisconsin', WV:'West Virginia',
  WY:'Wyoming',
};

function haversine(lat1, lng1, lat2, lng2) {
  const R = 3958.8; // miles
  const toRad = d => d * Math.PI / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.asin(Math.sqrt(a));
}

function segmentMiles(seg) {
  if (seg.start_mile != null && seg.end_mile != null) {
    return Math.abs(seg.end_mile - seg.start_mile);
  }
  return haversine(seg.start_lat, seg.start_lng, seg.end_lat, seg.end_lng);
}

// Progress counts SPINE mileage only, against the trail's spine-length
// totalMiles. A side route is additional to the spine and an alternate
// substitutes for part of it, so neither belongs in that fraction — a Mount
// Vernon Trail hike would otherwise advance a Potomac Heritage thru-hike.
//
// Those miles are still recorded, and the two completion badges (spine
// complete; spine plus every alternate and side route) read route_kind
// directly. Rows written before the column existed default to 'spine', which
// is right: no trail offered a loggable off-spine route until Potomac Heritage.
function isSpineSegment(seg) {
  return (seg.route_kind ?? 'spine') === 'spine';
}

// Total length of a set of [lo, hi] mile spans, counting ground once however
// many spans cover it. Sort by start, then walk: a span that begins at or
// before the running end extends it, otherwise the run is banked and a new one
// starts.
//
// Spans that merely TOUCH (…310.1][310.1…) merge, which is the normal case
// when one segment is entered as the continuation of another. Spans separated
// by any real distance do not, and no tolerance is applied to close small
// gaps: an unwalked quarter mile between two segments is unwalked, and
// absorbing it would be inventing a fact the hiker never stated.
function _unionSpanMiles(spans) {
  if (spans.length === 0) return 0;
  const sorted = spans.slice().sort((a, b) => a[0] - b[0]);
  let total = 0;
  let [lo, hi] = sorted[0];
  for (let i = 1; i < sorted.length; i++) {
    const [s, e] = sorted[i];
    if (s <= hi) {
      if (e > hi) hi = e;          // overlapping or touching: extend
    } else {
      total += hi - lo;            // disjoint: bank the run, start another
      lo = s; hi = e;
    }
  }
  return total + (hi - lo);
}

// Miles of SPINE actually covered — ground, not rows.
//
// This used to sum each row's own length, so two segments overlapping by a
// mile reported that mile twice and progress could run past 100%. Overlap was
// awkward to create while saved segment lines swallowed map taps; once they
// stopped, it became one tap away.
//
// Spans are unioned per trail AND per route, because a mile number only means
// something on one axis: a side route's mile restarts at zero, so its mile 3
// and the spine's mile 3 are hundreds of miles apart and must never merge.
// isSpineSegment has already dropped off-spine rows, but rows written before
// route_kind existed default to 'spine', so keying on the route as well is a
// cheap guard against one of those actually being elsewhere.
//
// Each span is sorted low-to-high before use. start_mile is simply whichever
// end was tapped FIRST, so a row can hold the higher mile in start_mile; left
// alone that is a negative span, which would subtract from the total.
//
// This is not a statement about which way anyone walked. Nothing here records
// or reads travel direction, and nothing should: a stretch of trail is hiked
// or it is not. The old sum hid the same normalisation inside
// Math.abs(end_mile - start_mile); a union cannot, so it is spelled out.
// Anything about out-and-back lives in trip_type, and only there.
//
// Rows with no miles — a cross-route hike the router could not link — have no
// position on any axis and so cannot be unioned. They are added separately, at
// their straight-line distance. Two such rows over the same ground will still
// double-count; that is the honest limit of a row that states no miles, and
// dropping them would be worse.
function spineMiles(segments) {
  const byAxis = new Map();
  let unplaced = 0;

  for (const seg of segments) {
    if (!isSpineSegment(seg)) continue;
    if (seg.start_mile == null || seg.end_mile == null) {
      unplaced += segmentMiles(seg);
      continue;
    }
    const key = (seg.trail_id ?? '') + '|' + (seg.route_id ?? 'main');
    if (!byAxis.has(key)) byAxis.set(key, []);
    byAxis.get(key).push([
      Math.min(seg.start_mile, seg.end_mile),
      Math.max(seg.start_mile, seg.end_mile),
    ]);
  }

  let total = unplaced;
  for (const spans of byAxis.values()) total += _unionSpanMiles(spans);
  return total;
}

function formatDate(dateStr) {
  // dateStr is 'YYYY-MM-DD'
  const [y, m, d] = dateStr.split('-');
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${months[parseInt(m, 10) - 1]} ${parseInt(d, 10)}, ${y}`;
}

function _trailCardHtml(trail) {
  const miles = spineMiles(trailSegments(trail.id));
  const pct = Math.min(100, (miles / trail.totalMiles) * 100);
  const statsText = miles > 0
    ? `${miles.toFixed(1)} of ${trail.totalMiles.toLocaleString()} mi &mdash; ${pct < 0.1 ? '<0.1' : pct.toFixed(1)}%`
    : `0 of ${trail.totalMiles.toLocaleString()} mi`;
  // A trail with no logo artwork shows a text mark instead of a broken image.
  const art = trail.image
    ? `<img src="/images/${trail.image}" alt="${trail.name} logo" loading="lazy">`
    : `<span class="trail-card-mark" aria-hidden="true">${trail.mark ?? trail.name}</span>`;
  return `
    <button class="trail-card" data-trail-id="${trail.id}" type="button">
      <div class="trail-card-img">${art}</div>
      <div class="trail-card-body">
        <div class="trail-card-name">${trail.name}</div>
        <div class="trail-progress-bar">
          <div class="trail-progress-fill" style="width:${pct}%"></div>
        </div>
        <div class="trail-stats">${statsText}</div>
      </div>
    </button>`;
}

function renderDashboard() {
  const groups = document.getElementById('trail-groups');
  groups.innerHTML = TRAIL_GROUPS.map(g => {
    const trails = TRAILS.filter(t => trailCategory(t) === g.category);
    if (trails.length === 0) return '';
    return `
      <section class="trail-group">
        <h3 class="trail-group-heading">${g.heading}</h3>
        <div class="trail-grid">${trails.map(_trailCardHtml).join('')}</div>
      </section>`;
  }).join('');

  groups.querySelectorAll('.trail-card').forEach(card => {
    card.addEventListener('click', () => showTrail(card.dataset.trailId));
  });
}

function renderTrailInfo(trail, segments) {
  // Trail facts
  const statesText = trail.states.length === 1
    ? trail.states[0]
    : `${trail.states.length} (${trail.states.join(' \xB7 ')})`;

  document.getElementById('info-total-miles').textContent = trail.totalMiles.toLocaleString() + ' mi';
  document.getElementById('info-states').textContent = statesText;
  document.getElementById('info-start').textContent = trail.termini[0];
  document.getElementById('info-end').textContent = trail.termini[1];

  // Progress facts
  const miles = spineMiles(segments);
  const pct = Math.min(100, (miles / trail.totalMiles) * 100);

  document.getElementById('info-hiked').textContent =
    miles > 0 ? `${miles.toFixed(1)} mi` : '—';
  document.getElementById('info-pct').textContent =
    pct > 0 ? (pct < 0.1 ? '<0.1%' : `${pct.toFixed(1)}%`) : '—';
  // Count hikes, not rows: one hike can be several rows, either split where it
  // crossed routes or projected here from another trail. Same grouping as the
  // hike log, so this always matches its "See all N hikes".
  const sessions = groupHikes(segments, _allSegments).length;
  document.getElementById('info-sessions').textContent =
    sessions > 0 ? sessions : '—';

  const dates = [...new Set(
    segments.filter(s => s.date_begun).map(s => s.date_begun)
  )].sort();
  document.getElementById('info-days').textContent =
    dates.length > 0 ? dates.length : '—';
  document.getElementById('info-first').textContent =
    dates.length > 0 ? formatDate(dates[0]) : '—';
  document.getElementById('info-last').textContent =
    dates.length > 1 ? formatDate(dates[dates.length - 1]) : '—';

  renderRecentHikes(trail);
}

function initTrailSelector() {
  const list = document.getElementById('trail-selector-list');
  list.innerHTML = TRAIL_GROUPS.map(g => {
    const trails = TRAILS.filter(t => trailCategory(t) === g.category);
    if (trails.length === 0) return '';
    return `<div class="trail-selector-group">${g.heading}</div>`
      + trails.map(t =>
        `<button class="trail-selector-item" data-trail-id="${t.id}" type="button">${t.name}</button>`
      ).join('');
  }).join('');

  list.querySelectorAll('.trail-selector-item').forEach(btn => {
    btn.addEventListener('click', () => {
      closeTrailSelector();
      showTrail(btn.dataset.trailId);
    });
  });

  document.getElementById('trail-selector-btn').addEventListener('click', e => {
    e.stopPropagation();
    document.getElementById('trail-selector-menu').classList.toggle('hidden');
  });

  document.getElementById('trail-selector-dashboard').addEventListener('click', () => {
    closeTrailSelector();
    showDashboard();
  });

  document.addEventListener('click', () => closeTrailSelector());
}

function closeTrailSelector() {
  document.getElementById('trail-selector-menu').classList.add('hidden');
}

// `focusRows` (optional) are one hike's rows on this trail: the map opens on
// that hike instead of the whole trail.
async function showTrail(trailId, focusRows) {
  const trail = TRAILS.find(t => t.id === trailId);
  if (!trail) return;

  exitSelectMode();
  exitFormMode();
  closeSegmentDrawer();
  _currentTrail = trail;

  document.getElementById('dashboard-view').classList.add('hidden');
  hideHikeLog();
  document.getElementById('map-view').classList.remove('hidden');
  document.getElementById('map-trail-name').textContent = trail.name;
  // Not every trail numbers its miles northbound: the C&O counts towpath
  // mileposts upstream from Georgetown.
  document.getElementById('mile-note').textContent = trail.mileNote ?? DEFAULT_MILE_NOTE;
  document.querySelectorAll('.form-endpoint-mile-label').forEach(el => {
    el.textContent = trail.mileLabel ?? DEFAULT_MILE_LABEL;
  });

  const segments = trailSegments(trailId);
  renderTrailInfo(trail, segments);
  await loadTrail(trail, segments);
  // Refit rather than only invalidating: the first fit inside loadTrail ran
  // before this view had its real size, and invalidateSize keeps the old zoom.
  requestAnimationFrame(() => {
    // The hiker may have moved on while the trail was loading.
    if (focusRows && _currentTrail === trail && !isHikeLogOpen()) focusSegments(focusRows);
    else if (typeof refitTrail === 'function') refitTrail();
    else if (_map) _map.invalidateSize();
  });
}

function showDashboard() {
  exitSelectMode();
  exitFormMode();
  closeSegmentDrawer();
  _currentTrail = null;
  document.getElementById('map-view').classList.add('hidden');
  hideHikeLog();
  document.getElementById('dashboard-view').classList.remove('hidden');
}

function _renderFloraChips() {
  const list = document.getElementById('flora-tag-list');
  list.innerHTML = _floraEntries.map((entry, i) => `
    <span class="tag-chip">
      ${entry}
      <button type="button" class="tag-remove-btn" data-idx="${i}" aria-label="Remove">&#10005;</button>
    </span>`).join('');
  list.querySelectorAll('.tag-remove-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      _floraEntries.splice(parseInt(btn.dataset.idx, 10), 1);
      _renderFloraChips();
    });
  });
}

function _addFloraEntry() {
  const input = document.getElementById('drawer-flora-input');
  const val = input.value.trim();
  if (!val) return;
  _floraEntries.push(val);
  input.value = '';
  _renderFloraChips();
  input.focus();
}

function openSegmentDrawer(start, end, states) {
  _pendingStart = start;
  _pendingEnd = end;
  _pendingStates = states ?? null;
  _drawerOpen = true;
  _floraEntries = [];

  const miles = (start.mile != null && end.mile != null)
    ? Math.abs(end.mile - start.mile)
    : haversine(start.lat, start.lng, end.lat, end.lng);
  let summary;
  if (start.mile != null && end.mile != null) {
    const lo = Math.min(start.mile, end.mile).toFixed(1);
    const hi = Math.max(start.mile, end.mile).toFixed(1);
    summary = `${miles.toFixed(1)} mi · Mile ${lo} → ${hi}`;
  } else {
    summary = `~${miles.toFixed(1)} mi`;
  }
  if (states) summary += ` · ${states}`;
  document.getElementById('drawer-segment-summary').textContent = summary;

  const today = new Date().toISOString().slice(0, 10);
  document.getElementById('drawer-date-begun').value = today;
  document.getElementById('drawer-date-completed').value = '';
  document.getElementById('drawer-duration-val').value = '';
  document.getElementById('drawer-duration-unit').value = 'hours';
  // Clear any previous choice: nothing is preselected, so a skipped field
  // stores NULL rather than carrying the last hike's answer forward.
  document.querySelectorAll('input[name="trip-type"]').forEach(r => { r.checked = false; });
  document.getElementById('drawer-notes').value = '';
  document.getElementById('drawer-flora-input').value = '';
  document.getElementById('drawer-error').classList.add('hidden');
  _renderFloraChips();

  const saveBtn = document.getElementById('drawer-save-btn');
  saveBtn.disabled = false;
  saveBtn.textContent = 'Save';

  const drawer = document.getElementById('segment-drawer');
  drawer.classList.remove('hidden');
  requestAnimationFrame(() => requestAnimationFrame(() => drawer.classList.add('open')));
}

function closeSegmentDrawer() {
  if (!_drawerOpen) return;
  _drawerOpen = false;
  const drawer = document.getElementById('segment-drawer');
  drawer.classList.remove('open');
  drawer.addEventListener('transitionend', () => drawer.classList.add('hidden'), { once: true });
}

function cancelSegment() {
  exitSelectMode();
  exitFormMode();
  closeSegmentDrawer();
}

async function saveSegment() {
  const dateBegun = document.getElementById('drawer-date-begun').value;
  if (!dateBegun) {
    const errEl = document.getElementById('drawer-error');
    errEl.textContent = 'Please enter a start date.';
    errEl.classList.remove('hidden');
    return;
  }

  const durationVal = document.getElementById('drawer-duration-val').value;
  const durationUnit = document.getElementById('drawer-duration-unit').value;
  const unitMultiplier = { minutes: 1, hours: 60, days: 1440 };
  const durationMinutes = durationVal
    ? Math.round(parseFloat(durationVal) * unitMultiplier[durationUnit])
    : null;

  const common = {
    user_id: _currentUser.id,
    trail_id: _currentTrail.id,
    date_begun: dateBegun,
    date_completed: document.getElementById('drawer-date-completed').value || null,
    duration_minutes: durationMinutes,
    // One outing is one trip type, so this sits in `common` and every leg of a
    // split hike carries the same value. A leg of an out-and-back is not itself
    // an out-and-back. Null when the hiker skipped the field.
    trip_type: document.querySelector('input[name="trip-type"]:checked')?.value ?? null,
    notes: document.getElementById('drawer-notes').value.trim() || null,
    flora_fauna: _floraEntries.length > 0 ? JSON.stringify(_floraEntries) : null,
  };

  // One row is one continuous span on ONE route. A hike whose ends sit on
  // different routes is split at the junction into a leg each, sharing a
  // hike_group_id so a later `hikes` table can adopt them without a backfill.
  // Without this the row would subtract a route-local mile from a spine mile
  // and store the difference as distance hiked.
  const startRoute = _pendingStart.route_id ?? 'main';
  const endRoute = _pendingEnd.route_id ?? 'main';
  let legs;
  if (startRoute === endRoute) {
    legs = [{
      route_id: startRoute, route_kind: _pendingStart.route_kind ?? 'spine',
      start: _pendingStart, end: _pendingEnd,
    }];
  } else {
    legs = typeof splitAtJunction === 'function'
      ? splitAtJunction(_pendingStart, _pendingEnd)
      : null;
    if (!legs) {
      // The two routes do not meet anywhere we know of — which is the common
      // case, not the rare one: only 19 of Potomac Heritage's 172 off-spine
      // routes touch the spine at all. Refusing the entry here blocked a
      // perfectly reasonable hike, so it is accepted as a single row instead,
      // with NO mile values. That is the honest record: the two ends are on
      // different axes, so there is no on-trail distance to state, and
      // segmentMiles falls back to straight-line distance when miles are null.
      legs = [{
        route_id: startRoute, route_kind: _pendingStart.route_kind ?? 'spine',
        start: { ..._pendingStart, mile: null },
        end: { ..._pendingEnd, mile: null },
        unlinked: true,
      }];
    }
  }

  const groupId = legs.length > 1
    ? (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()))
    : null;

  const rows = legs.map(leg => ({
    ...common,
    start_lat: leg.start.lat,
    start_lng: leg.start.lng,
    end_lat: leg.end.lat,
    end_lng: leg.end.lng,
    // `mile` subtracts to a real distance on every route now. It used to
    // need dist_mile alongside it, because an alternate's mile was
    // interpolated onto the spine axis. See _snapRecord in map.js.
    start_mile: leg.start.mile,
    end_mile: leg.end.mile,
    route_id: leg.route_id === 'main' ? null : leg.route_id,
    route_kind: leg.route_kind,
    hike_group_id: groupId,
    states: leg.unlinked ? _pendingStates
      : (legs.length === 1 ? _pendingStates
        : _getStatesForSegment(leg.start.mile, leg.end.mile, leg.route_id)),
  }));

  const saveBtn = document.getElementById('drawer-save-btn');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  try {
    const saved = rows.length === 1 ? [await addSegment(rows[0])] : await addSegments(rows);
    for (const row of saved) {
      _allSegments.push(row);
      addSegmentToMap(row);
    }
    if (saved.length > 1) addSegmentJoiners(saved);
    exitSelectMode();
    closeSegmentDrawer();
    renderTrailInfo(_currentTrail, trailSegments(_currentTrail.id));
    renderDashboard();
  } catch (e) {
    const errEl = document.getElementById('drawer-error');
    errEl.textContent = 'Save failed. Please try again.';
    errEl.classList.remove('hidden');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }
}

// Populate a state <select> from the currently loaded points.json.
// States appear in northbound (NOBO) order with their mile range shown.
function _buildStateOptions(selectEl) {
  const points = getLoadedPoints();
  selectEl.innerHTML = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = points ? '— select state —' : '(loading trail data…)';
  placeholder.disabled = true;
  placeholder.selected = true;
  selectEl.appendChild(placeholder);

  if (!points || points.length === 0) return;

  // Derive NOBO state order from mile-sorted points
  const sorted = [...points].sort((a, b) => (a.mile ?? 0) - (b.mile ?? 0));
  const stateOrder = [];
  const seen = new Set();
  for (const p of sorted) {
    if (p.state && !seen.has(p.state)) { seen.add(p.state); stateOrder.push(p.state); }
  }

  // Compute mile range per state
  const ranges = new Map();
  for (const p of points) {
    if (!p.state) continue;
    if (!ranges.has(p.state)) ranges.set(p.state, { min: p.mile, max: p.mile });
    const r = ranges.get(p.state);
    if (p.mile < r.min) r.min = p.mile;
    if (p.mile > r.max) r.max = p.mile;
  }

  for (const state of stateOrder) {
    const r = ranges.get(state);
    const opt = document.createElement('option');
    opt.value = state;
    const name = STATE_NAMES[state] || state;
    const range = r ? ` (Miles ${Math.round(r.min)}–${Math.round(r.max)})` : '';
    opt.textContent = name + range;
    selectEl.appendChild(opt);
  }
}

function _showModeToggle() {
  document.getElementById('track-segment-btn').classList.add('hidden');
  document.getElementById('track-mode-toggle').classList.remove('hidden');
}

function _hideModeToggle() {
  document.getElementById('track-mode-toggle').classList.add('hidden');
  document.getElementById('track-segment-btn').classList.remove('hidden');
}

function enterFormMode() {
  _formModeActive = true;
  _hideModeToggle();

  // Reset and populate the form
  document.getElementById('form-start-state').value = '';
  document.getElementById('form-start-mile').value = '';
  document.getElementById('form-end-state').value = '';
  document.getElementById('form-end-mile').value = '';
  document.getElementById('form-mode-error').classList.add('hidden');

  _buildStateOptions(document.getElementById('form-start-state'));
  _buildStateOptions(document.getElementById('form-end-state'));

  document.getElementById('form-mode-panel').classList.remove('hidden');
  document.getElementById('form-start-state').focus();
}

function exitFormMode() {
  if (!_formModeActive) return;
  _formModeActive = false;
  document.getElementById('form-mode-panel').classList.add('hidden');
  document.getElementById('track-segment-btn').classList.remove('hidden');
}

function _previewAndContinue() {
  const errEl = document.getElementById('form-mode-error');
  errEl.classList.add('hidden');

  const startState = document.getElementById('form-start-state').value;
  const endState   = document.getElementById('form-end-state').value;
  const startRaw   = document.getElementById('form-start-mile').value;
  const endRaw     = document.getElementById('form-end-mile').value;

  if (!startState || !endState) {
    errEl.textContent = 'Please select a state for both start and end.';
    errEl.classList.remove('hidden');
    return;
  }
  if (startRaw === '' || endRaw === '') {
    errEl.textContent = 'Please enter a mile for both start and end.';
    errEl.classList.remove('hidden');
    return;
  }

  const startMile = parseFloat(startRaw);
  const endMile   = parseFloat(endRaw);
  if (!isFinite(startMile) || !isFinite(endMile)) {
    errEl.textContent = 'Please enter valid mile numbers.';
    errEl.classList.remove('hidden');
    return;
  }

  const startSnap = snapByMile(startMile, startState);
  const endSnap   = snapByMile(endMile, endState);

  if (!startSnap || !endSnap) {
    errEl.textContent = 'No trail data found for the selected state. Please choose a different trail.';
    errEl.classList.remove('hidden');
    return;
  }

  if (startSnap.mile === endSnap.mile) {
    errEl.textContent = 'Start and end resolve to the same point. Please enter a wider range.';
    errEl.classList.remove('hidden');
    return;
  }

  // Hide form panel, draw map preview, open metadata drawer (via onSegmentChosen callback)
  exitFormMode();
  enterFormPreview(startSnap, endSnap);
}

function initSegmentTracking() {
  onSegmentChosen = function(start, end, states) {
    openSegmentDrawer(start, end, states);
  };

  onSegmentDelete = async function(id, layer, seg) {
    if (seg && seg.projected) {
      const from = TRAILS.find(t => t.id === seg.source_trail_id);
      const name = from ? from.name : seg.source_trail_id;
      if (!confirm(`This hike was logged on the ${name}. Deleting it removes it from both trails.`)) return;
    }
    try {
      await deleteSegment(id);
      _allSegments = _allSegments.filter(s => s.id !== id);
      if (_currentTrail) {
        const segs = trailSegments(_currentTrail.id);
        // Redraw rather than drop one layer: a shared hike can show here as
        // several rows (one per route it crosses), all from the one deleted.
        redrawSegments(segs);
        renderTrailInfo(_currentTrail, segs);
      } else {
        removeSegmentLayer(layer);
      }
      renderDashboard();
    } catch (e) {
      console.error('Delete failed:', e);
    }
  };

  document.getElementById('track-segment-btn').addEventListener('click', () => {
    if (_currentTrail) _showModeToggle();
  });

  document.getElementById('mode-map-btn').addEventListener('click', () => {
    _hideModeToggle();
    if (_currentTrail) enterSelectMode(_currentTrail);
  });

  document.getElementById('mode-form-btn').addEventListener('click', () => {
    enterFormMode();
  });

  document.getElementById('mode-cancel-btn').addEventListener('click', () => {
    _hideModeToggle();
  });

  document.getElementById('form-mode-cancel-btn').addEventListener('click', cancelSegment);
  document.getElementById('form-preview-btn').addEventListener('click', _previewAndContinue);

  document.getElementById('select-cancel-btn').addEventListener('click', cancelSegment);
  document.getElementById('drawer-cancel-btn').addEventListener('click', cancelSegment);
  document.getElementById('drawer-close-btn').addEventListener('click', cancelSegment);

  document.getElementById('drawer-form').addEventListener('submit', e => {
    e.preventDefault();
    saveSegment();
  });

  document.getElementById('flora-add-btn').addEventListener('click', _addFloraEntry);
  document.getElementById('drawer-flora-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); _addFloraEntry(); }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') cancelSegment();
  });
}

// ---------------------------------------------------------------- settings
//
// A small panel opened from the header, meant to grow into general User
// Settings. Each option is a key in SETTINGS_DEFAULTS and one checkbox here;
// all of them are saved together to profiles.settings.

function _openSettings() {
  document.getElementById('setting-share-miles').checked = !!_settings.share_overlapping_miles;
  document.getElementById('settings-status').textContent = _settingsSaveable
    ? ''
    : 'Settings can’t be saved right now, so changes apply to this visit only.';
  const panel = document.getElementById('settings-panel');
  panel.classList.remove('hidden');
  document.getElementById('settings-close-btn').focus();
}

function _closeSettings() {
  document.getElementById('settings-panel').classList.add('hidden');
}

// Redraw everything that depends on which rows a trail shows.
function _applySettings() {
  renderDashboard();
  if (_currentTrail) {
    const segs = trailSegments(_currentTrail.id);
    renderTrailInfo(_currentTrail, segs);
    if (typeof redrawSegments === 'function') redrawSegments(segs);
  }
  if (isHikeLogOpen()) renderHikeLog();
}

async function _changeSetting(key, value) {
  _settings = { ..._settings, [key]: value };
  _applySettings();
  const status = document.getElementById('settings-status');
  if (!_settingsSaveable) return;
  status.textContent = 'Saving…';
  try {
    await saveUserSettings(_currentUser.id, _settings);
    status.textContent = 'Saved.';
  } catch (e) {
    console.error('Settings save failed:', e);
    status.textContent = 'Couldn’t save. This change applies to this visit only.';
  }
}

function initSettings() {
  // Name the trails that actually overlap, from the data, so the explanation
  // stays true as overlaps are added.
  const names = id => (TRAILS.find(t => t.id === id) || {}).name ?? id;
  const pairs = sharedTrailPairs().map(([a, b]) => `${names(a)} and ${names(b)}`);
  document.getElementById('setting-share-miles-pairs').textContent = pairs.length
    ? `Currently: ${pairs.join('; ')}.`
    : 'No trails overlap yet.';

  document.getElementById('settings-btn').addEventListener('click', _openSettings);
  document.getElementById('settings-close-btn').addEventListener('click', _closeSettings);
  document.getElementById('settings-panel').addEventListener('click', e => {
    if (e.target.id === 'settings-panel') _closeSettings();   // backdrop
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') _closeSettings();
  });
  document.getElementById('setting-share-miles').addEventListener('change', e => {
    _changeSetting('share_overlapping_miles', e.target.checked);
  });
}

async function initApp(user) {
  _currentUser = user;
  const [segments, settings] = await Promise.all([
    getAllSegments(user.id).catch(e => { console.error('Failed to load segments:', e); return []; }),
    getUserSettings(user.id),
    loadSharedMiles(),
  ]);
  _allSegments = segments;
  _settingsSaveable = settings !== null;
  _settings = { ...SETTINGS_DEFAULTS, ...(settings ?? {}) };
  renderDashboard();
  initTrailSelector();
  initSegmentTracking();
  initHikeLog();
  initSettings();
}
