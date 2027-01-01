// Main app logic: dashboard, trail selection, view switching.
// Requires auth.js, db.js, trails.js, and map.js to be loaded first.

let _currentUser = null;
let _allHikeSections = [];
let _currentTrail = null;
let _pendingStart = null;
let _pendingEnd = null;
let _pendingStates = null;
let _drawerOpen = false;
let _floraEntries = [];
let _formModeActive = false;

// The hike being edited, or null. See "editing a hike" below.
let _edit = null;

// User settings. Every key the app reads has a default here, so a profile
// that has never saved a setting (or a database without the settings column
// yet) behaves exactly as the defaults say.
const SETTINGS_DEFAULTS = {
  // Count a hike on every trail that shares its ground (shared-miles.js).
  // Off by default: it changes what the progress bars mean, so it is the
  // hiker's choice to make.
  share_overlapping_miles: false,
  // Ask the hiker about hikes on a relocated stretch of trail (reroutes.js).
  // Off means credit is kept without asking. Small moves never ask.
  review_major_reroutes: true,
};
let _settings = { ...SETTINGS_DEFAULTS };
let _settingsSaveable = true;

// The rows shown and counted on one trail: its own, plus other trails' hikes
// projected onto it when the hiker has chosen to share overlapping miles.
function trailHikeSections(trailId) {
  return hikeSectionsForTrail(_allHikeSections, trailId, _settings.share_overlapping_miles);
}

const TRAIL_GROUPS = [
  { category: 'nst',   heading: 'National Scenic Trails' },
  { category: 'other', heading: 'Other Trails' },
];
const trailCategory = t => t.category ?? 'nst';

const DIRECTION_WORDS = { NOBO: 'northbound', SOBO: 'southbound', EABO: 'eastbound', WEBO: 'westbound' };

// Which way a trail's miles count up, in words: from its direction and termini
// in trails.js, unless the trail carries its own wording.
function mileNote(trail) {
  return trail.mileNote ?? `Miles are ${DIRECTION_WORDS[trail.direction]} (${trail.direction}), from ${trail.termini[0]} to ${trail.termini[1]}, and may differ from trail signs and guidebooks.`;
}

function mileLabel(trail) {
  const word = DIRECTION_WORDS[trail.direction];
  return trail.mileLabel ?? `${word[0].toUpperCase()}${word.slice(1)} mile`;
}

const STATE_NAMES = {
  AL:'Alabama', AZ:'Arizona', CA:'California', CO:'Colorado',
  CT:'Connecticut', DC:'District of Columbia', FL:'Florida',
  GA:'Georgia', ID:'Idaho', MA:'Massachusetts', MD:'Maryland',
  ME:'Maine', MI:'Michigan', MN:'Minnesota', MS:'Mississippi',
  MT:'Montana', NC:'North Carolina', 'NC-TN':'North Carolina / Tennessee',
  ND:'North Dakota', NH:'New Hampshire',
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

function hikeSectionMiles(section) {
  if (section.start_mile != null && section.end_mile != null) {
    return Math.abs(section.end_mile - section.start_mile);
  }
  return haversine(section.start_lat, section.start_lng, section.end_lat, section.end_lng);
}

// Trail miles covered on the ground as it was when hiked. The same as the span
// on the mile axis until a stretch is relocated: progress then follows the new
// line, while this keeps what was walked (see "When trail data changes" in
// CLAUDE.md). For describing a hike, never for progress.
function hikedMiles(section) {
  return section.hiked_miles ?? hikeSectionMiles(section);
}

// PROGRESS is a share of the trail's main route, so its denominator is the main
// route's length and every hike is turned into a span of main-route miles:
//   - on the main route, that is the hike itself;
//   - on an alternate, it is the stretch the alternate replaces, in proportion
//     (half of the Gila earns half of the 178.5 miles it replaces). The same
//     rule as a relocated stretch, and as the trails' own completion rules
//     where they have one: IATA takes either side of its bifurcation, CDTC
//     does not consider alternates. User decision 2026-12-31;
//   - on a side route it is nothing: that is extra, and replaces no miles.
//
// So progress and the distance walked are two numbers (walkedMiles below). The
// two completion badges will read route_kind directly: "every route" still
// means walking every route.
//
// Rows written before route_kind existed default to 'spine', which is right: no
// trail offered a loggable off-spine route until Potomac Heritage.
function creditedSpan(section) {
  const ends = [section.start_mile, section.end_mile];
  const kind = section.route_kind ?? 'spine';
  if (kind === 'alternate') {
    const trail = TRAILS.find(t => t.id === section.trail_id);
    const alt = trail?.alternates?.[section.route_id];
    if (!alt) return null;
    const [from, to] = alt.replaces;
    const onMain = mile => from + (to - from) * Math.min(1, Math.max(0, mile / alt.miles));
    return ends.map(onMain).sort((a, b) => a - b);
  }
  return kind === 'spine' ? ends.sort((a, b) => a - b) : null;
}

// Total length of a set of [lo, hi] mile spans, counting ground once however
// many spans cover it. Sort by start, then walk: a span that begins at or
// before the running end extends it, otherwise the run is banked and a new one
// starts.
//
// Spans that merely TOUCH (…310.1][310.1…) merge, which is the normal case
// when one section is entered as the continuation of another. Spans separated
// by any real distance do not, and no tolerance is applied to close small
// gaps: an unwalked quarter mile between two sections is unwalked, and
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

// Miles of ground covered by `sections`, counting each stretch once.
//
// This used to sum each row's own length, so two sections overlapping by a
// mile reported that mile twice and progress could run past 100%.
//
// `spanOf` says which miles a row covers, `axisOf` which axis they are on. Spans
// are unioned per trail AND per axis, because a mile number only means something
// on one axis: an alternate's mile restarts at zero, so its mile 3 and the main
// route's mile 3 are hundreds of miles apart and must never merge.
//
// Spans run low to high. start_mile is simply whichever end was tapped FIRST,
// so a row can hold the higher mile in start_mile. That is not a statement
// about which way anyone walked. Nothing here records or reads travel
// direction, and nothing should: a stretch of trail is hiked or it is not.
// Anything about out-and-back lives in trip_type, and only there.
//
// Rows with no miles — a cross-route hike the router could not link — have no
// position on any axis and so cannot be unioned. They are added separately, at
// their straight-line distance. Two such rows over the same ground will still
// double-count; that is the honest limit of a row that states no miles, and
// dropping them would be worse.
function _coveredMiles(sections, spanOf, axisOf) {
  const byAxis = new Map();
  let unplaced = 0;

  for (const section of sections) {
    if (section.start_mile == null || section.end_mile == null) {
      if ((section.route_kind ?? 'spine') === 'spine') unplaced += hikeSectionMiles(section);
      continue;
    }
    const key = (section.trail_id ?? '') + '|' + axisOf(section);
    for (const part of creditedPieces(section)) {
      const span = spanOf(part);
      if (!span) continue;
      if (!byAxis.has(key)) byAxis.set(key, []);
      byAxis.get(key).push(span);
    }
  }

  let total = unplaced;
  for (const spans of byAxis.values()) total += _unionSpanMiles(spans);
  return total;
}

// Main-route miles earned. An alternate and the stretch it replaces land on the
// same axis, so hiking both counts that stretch once.
function progressMiles(sections) {
  return _coveredMiles(sections, creditedSpan, () => 'main');
}

// Miles walked on the main route and its alternates, each on its own axis. Side
// routes are left out, as they are from progress.
function walkedMiles(sections) {
  return _coveredMiles(
    sections,
    s => (s.route_kind === 'side' ? null : [s.start_mile, s.end_mile].sort((a, b) => a - b)),
    s => s.route_id ?? 'main',
  );
}

function formatDate(dateStr) {
  // dateStr is 'YYYY-MM-DD'
  const [y, m, d] = dateStr.split('-');
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  return `${months[parseInt(m, 10) - 1]} ${parseInt(d, 10)}, ${y}`;
}

function _trailCardHtml(trail) {
  const miles = progressMiles(trailHikeSections(trail.id));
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
  renderReviewCount();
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

function renderTrailInfo(trail, sections) {
  // Trail facts
  const statesText = trail.states.length === 1
    ? trail.states[0]
    : `${trail.states.length} (${trail.states.join(' \xB7 ')})`;

  document.getElementById('info-total-miles').textContent = trail.totalMiles.toLocaleString() + ' mi';
  document.getElementById('info-states').textContent = statesText;
  document.getElementById('info-start').textContent = trail.termini[0];
  document.getElementById('info-end').textContent = trail.termini[1];

  // Progress facts
  const miles = progressMiles(sections);
  const walked = walkedMiles(sections);
  const pct = Math.min(100, (miles / trail.totalMiles) * 100);

  document.getElementById('info-hiked').textContent =
    walked > 0 ? `${walked.toFixed(1)} mi` : '—';
  // The two differ only once an alternate has been hiked, so say why then.
  const note = document.getElementById('info-alt-note');
  note.classList.toggle('hidden', Math.abs(miles - walked) < 0.05);
  note.textContent = `Your progress is ${miles.toFixed(1)} mi: an alternate route counts as the stretch of main trail it replaces.`;
  document.getElementById('info-pct').textContent =
    pct > 0 ? (pct < 0.1 ? '<0.1%' : `${pct.toFixed(1)}%`) : '—';
  // Count hikes, not rows: one hike can be several rows, either split where it
  // crossed routes or projected here from another trail. Same grouping as the
  // hike log, so this always matches its "See all N hikes".
  const sessions = groupHikes(sections, _allHikeSections).length;
  document.getElementById('info-sessions').textContent =
    sessions > 0 ? sessions : '—';

  const dates = [...new Set(
    sections.filter(s => s.date_begun).map(s => s.date_begun)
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

  // Every trail's hikes, as from the dashboard, with the way back to this trail.
  document.getElementById('trail-selector-log').addEventListener('click', () => {
    closeTrailSelector();
    _endEdit();
    showHikeLog(_currentTrail?.id, { all: true });
  });

  document.addEventListener('click', () => closeTrailSelector());
}

function closeTrailSelector() {
  document.getElementById('trail-selector-menu').classList.add('hidden');
}

async function showTrail(trailId) {
  const trail = TRAILS.find(t => t.id === trailId);
  if (!trail) return;

  exitSelectMode();
  exitFormMode();
  closeHikeSectionDrawer();
  _endEdit();
  _currentTrail = trail;

  document.getElementById('dashboard-view').classList.add('hidden');
  hideHikeLog();
  document.getElementById('map-view').classList.remove('hidden');
  document.getElementById('map-trail-name').textContent = trail.name;
  document.getElementById('mile-note').textContent = mileNote(trail);
  const notice = document.getElementById('trail-notice');
  notice.textContent = trail.notice ?? '';
  notice.classList.toggle('hidden', !trail.notice);
  document.querySelectorAll('.form-endpoint-mile-label').forEach(el => {
    el.textContent = mileLabel(trail);
  });

  const sections = trailHikeSections(trailId);
  renderTrailInfo(trail, sections);
  if (!await loadTrail(trail, sections)) return;   // another trail was opened
  // Refit rather than only invalidating: the first fit inside loadTrail ran
  // before this view had its real size, and invalidateSize keeps the old zoom.
  requestAnimationFrame(() => {
    // The hike log may have been opened, taking the map, during the load.
    if (isHikeLogOpen()) syncLogMap();
    else if (_edit) return;           // startEditHike has framed the hike
    else if (typeof refitTrail === 'function') refitTrail();
    else if (_map) _map.invalidateSize();
  });
}

function showDashboard() {
  exitSelectMode();
  exitFormMode();
  closeHikeSectionDrawer();
  _endEdit();
  _currentTrail = null;
  document.getElementById('map-view').classList.add('hidden');
  hideHikeLog();
  document.getElementById('dashboard-view').classList.remove('hidden');
}

function _renderFloraChips() {
  const list = document.getElementById('flora-tag-list');
  list.innerHTML = _floraEntries.map((entry, i) => `
    <span class="tag-chip">
      ${escapeHtml(entry)}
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

// `start` and `end` are null when editing a hike's details only; its points
// stay as they are and the summary describes the hike as saved.
function openHikeSectionDrawer(start, end, states) {
  _pendingStart = start;
  _pendingEnd = end;
  _pendingStates = states ?? null;
  _drawerOpen = true;
  _floraEntries = [];

  // Described from the rows it will be saved as: miles on two routes cannot be
  // subtracted from each other.
  let summary;
  if (!start) {
    summary = _edit.summary;
  } else {
    const hike = { rows: _hikeSectionRows({}) };
    const rowStates = new Set(hike.rows.flatMap(r => (r.states ?? '').split(' · ')).filter(Boolean));
    summary = [_hikeMilesText(hike), _hikeRangeText(hike), [...rowStates].join(' · ')]
      .filter(Boolean).join(' · ');
  }
  document.getElementById('drawer-section-summary').textContent = summary;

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
  if (_edit) _fillDrawerFromHike(_edit.info);
  _renderFloraChips();

  document.querySelector('#section-drawer .drawer-title').textContent =
    _edit ? 'Edit Hike' : 'Track a Section';
  const saveBtn = document.getElementById('drawer-save-btn');
  saveBtn.disabled = false;
  saveBtn.textContent = _edit ? 'Save changes' : 'Save';

  const drawer = document.getElementById('section-drawer');
  drawer.classList.remove('hidden');
  requestAnimationFrame(() => requestAnimationFrame(() => drawer.classList.add('open')));
}

function closeHikeSectionDrawer() {
  if (!_drawerOpen) return;
  _drawerOpen = false;
  const drawer = document.getElementById('section-drawer');
  drawer.classList.remove('open');
  drawer.addEventListener('transitionend', () => drawer.classList.add('hidden'), { once: true });
}

function cancelHikeSection() {
  if (_edit) { cancelEditHike(); return; }
  exitSelectMode();
  exitFormMode();
  closeHikeSectionDrawer();
}

// The drawer's fields, as stored. Null when the required start date is missing.
function _drawerDetails() {
  const dateBegun = document.getElementById('drawer-date-begun').value;
  if (!dateBegun) {
    const errEl = document.getElementById('drawer-error');
    errEl.textContent = 'Please enter a start date.';
    errEl.classList.remove('hidden');
    return null;
  }

  const durationVal = document.getElementById('drawer-duration-val').value;
  const durationUnit = document.getElementById('drawer-duration-unit').value;
  const unitMultiplier = { minutes: 1, hours: 60, days: 1440 };
  const durationMinutes = durationVal
    ? Math.round(parseFloat(durationVal) * unitMultiplier[durationUnit])
    : null;

  return {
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
}

// The rows one hike between _pendingStart and _pendingEnd is stored as.
function _hikeSectionRows(details) {
  const common = { user_id: _currentUser.id, trail_id: _currentTrail.id, ...details };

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
      // hikeSectionMiles falls back to straight-line distance when miles are null.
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
    hiked_miles: leg.start.mile == null || leg.end.mile == null ? null
      : Math.round(Math.abs(leg.end.mile - leg.start.mile) * 1000) / 1000,
    axis_version: _currentTrail.dataVersion,
    route_id: leg.route_id === 'main' ? null : leg.route_id,
    route_kind: leg.route_kind,
    hike_group_id: groupId,
    states: leg.unlinked ? _pendingStates
      : (legs.length === 1 ? _pendingStates
        : _getStatesForHikeSection(leg.start.mile, leg.end.mile, leg.route_id)),
  }));

  return rows;
}

async function saveHikeSection() {
  const details = _drawerDetails();
  if (!details) return;
  if (_edit) { saveEditedHike(details); return; }
  const rows = _hikeSectionRows(details);

  const saveBtn = document.getElementById('drawer-save-btn');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  try {
    const saved = rows.length === 1 ? [await addHikeSection(rows[0])] : await addHikeSections(rows);
    for (const row of saved) {
      _allHikeSections.push(row);
      addHikeSectionToMap(row);
    }
    if (saved.length > 1) addHikeSectionJoiners(saved);
    exitSelectMode();
    closeHikeSectionDrawer();
    renderTrailInfo(_currentTrail, trailHikeSections(_currentTrail.id));
    renderDashboard();
  } catch (e) {
    const errEl = document.getElementById('drawer-error');
    errEl.textContent = 'Save failed. Please try again.';
    errEl.classList.remove('hidden');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save';
  }
}

// Populate a state <select> from the main route's points.
// States appear in mile order with their mile range shown.
function _buildStateOptions(selectEl) {
  const points = getMainRoutePoints();
  selectEl.innerHTML = '';

  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = points ? '— select state —' : '(loading trail data…)';
  placeholder.disabled = true;
  placeholder.selected = true;
  selectEl.appendChild(placeholder);

  if (!points || points.length === 0) return;

  // Derive state order from mile-sorted points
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
  document.getElementById('track-section-btn').classList.add('hidden');
  document.getElementById('track-mode-toggle').classList.remove('hidden');
}

function _hideModeToggle() {
  document.getElementById('track-mode-toggle').classList.add('hidden');
  // While editing, the Track button stays away: this is not a new hike.
  document.getElementById('track-section-btn').classList.toggle('hidden', !!_edit);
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

  const hint = document.getElementById('form-mode-edit-hint');
  hint.classList.add('hidden');
  if (_edit) {
    // Fill in the hike's current ends, so only what changes needs typing.
    const fill = (which, snap) => {
      const sel = document.getElementById(`form-${which}-state`);
      if (snap.state && [...sel.options].some(o => o.value === snap.state)) sel.value = snap.state;
      document.getElementById(`form-${which}-mile`).value = snap.mile != null ? snap.mile : '';
    };
    fill('start', _edit.start);
    fill('end', _edit.end);
    hint.textContent = 'These are the hike’s current start and end. Change either one, then continue.';
    hint.classList.remove('hidden');
  }

  document.getElementById('form-mode-panel').classList.remove('hidden');
  document.getElementById('form-start-state').focus();
}

function exitFormMode() {
  if (!_formModeActive) return;
  _formModeActive = false;
  document.getElementById('form-mode-panel').classList.add('hidden');
  document.getElementById('track-section-btn').classList.toggle('hidden', !!_edit);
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

  // Hide form panel, draw map preview, open metadata drawer (via onHikeSectionChosen callback)
  exitFormMode();
  enterFormPreview(startSnap, endSnap);
}

function initHikeSectionTracking() {
  onHikeSectionChosen = function(start, end, states) {
    openHikeSectionDrawer(start, end, states);
  };

  onHikeSectionDelete = async function(id, layer, section) {
    if (section && section.projected) {
      const from = TRAILS.find(t => t.id === section.source_trail_id);
      const name = from ? from.name : section.source_trail_id;
      if (!confirm(`This hike was logged on the ${name}. Deleting it removes it from both trails.`)) return;
    }
    try {
      await deleteHikeSection(id);
      _allHikeSections = _allHikeSections.filter(s => s.id !== id);
      if (_currentTrail) {
        const sections = trailHikeSections(_currentTrail.id);
        // Redraw rather than drop one layer: a shared hike can show here as
        // several rows (one per route it crosses), all from the one deleted.
        redrawHikeSections(sections);
        renderTrailInfo(_currentTrail, sections);
      } else {
        removeHikeSectionLayer(layer);
      }
      renderDashboard();
    } catch (e) {
      console.error('Delete failed:', e);
    }
  };

  document.getElementById('track-section-btn').addEventListener('click', () => {
    if (_currentTrail) _showModeToggle();
  });

  document.getElementById('mode-map-btn').addEventListener('click', () => {
    _hideModeToggle();
    if (!_currentTrail) return;
    if (_edit) {
      document.getElementById('select-continue-btn').classList.remove('hidden');
      enterEditPointsMode(_currentTrail, _edit.start, _edit.end);
    } else {
      enterSelectMode(_currentTrail);
    }
  });

  document.getElementById('mode-form-btn').addEventListener('click', () => {
    enterFormMode();
  });

  document.getElementById('mode-cancel-btn').addEventListener('click', () => {
    if (_edit) { cancelEditHike(); return; }
    _hideModeToggle();
  });

  document.getElementById('mode-details-btn').addEventListener('click', () => {
    if (!_edit) return;
    document.getElementById('track-mode-toggle').classList.add('hidden');
    _edit.detailsOnly = true;
    openHikeSectionDrawer(null, null, null);
  });
  document.getElementById('select-continue-btn').addEventListener('click', continueEditPoints);
  document.getElementById('edit-cancel-btn').addEventListener('click', cancelEditHike);
  onEditPointsChanged = ok => {
    document.getElementById('select-continue-btn').disabled = !ok;
  };

  document.getElementById('form-mode-cancel-btn').addEventListener('click', cancelHikeSection);
  document.getElementById('form-preview-btn').addEventListener('click', _previewAndContinue);

  document.getElementById('select-cancel-btn').addEventListener('click', cancelHikeSection);
  document.getElementById('drawer-cancel-btn').addEventListener('click', cancelHikeSection);
  document.getElementById('drawer-close-btn').addEventListener('click', cancelHikeSection);

  document.getElementById('drawer-form').addEventListener('submit', e => {
    e.preventDefault();
    saveHikeSection();
  });

  document.getElementById('flora-add-btn').addEventListener('click', _addFloraEntry);
  document.getElementById('drawer-flora-input').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); _addFloraEntry(); }
  });

  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') cancelHikeSection();
  });
}

// ---------------------------------------------------------- editing a hike
//
// Started from the Hike Log. The hike is opened on the trail it was LOGGED on,
// whatever trail the log was showing, because its miles are that trail's. The
// usual Map / Form choice then opens with the hike's ends already placed, plus
// "Non-map details only" for changing everything but the ends.
//
// SAVING. Details only: one update to every stored row of the hike. New ends:
// the hike is saved again from scratch, because moving an end can change how
// many rows it is (one per route crossed), and the old rows are then deleted.
// Insert first, so a failure part way leaves a duplicate the hiker can see and
// delete, never a lost hike. The new rows keep the old created_at.
//
// Overlapping trails need nothing here. A hike is stored once, on the trail it
// was logged on, and every other trail's copy is projected from it at read
// time (shared-miles.js), so it follows the edit: moved onto shared ground it
// starts counting on the other trail, moved off it stops.

// The hike's two ends. A hike stored as several legs has its legs' shared ends
// at each junction; the two ends that meet no other leg are the hike's own.
function _hikeEnds(rows) {
  const ends = [];
  rows.forEach((r, leg) => {
    ends.push({ leg, lat: r.start_lat, lng: r.start_lng, route: r.route_id ?? 'main' });
    ends.push({ leg, lat: r.end_lat, lng: r.end_lng, route: r.route_id ?? 'main' });
  });
  let open = ends;
  if (rows.length > 1) {
    open = ends.filter(a => !ends.some(b => b.leg !== a.leg
      && haversine(a.lat, a.lng, b.lat, b.lng) <= ROUTE_LINK_TOL * 2));
    if (open.length !== 2) open = [ends[0], ends[ends.length - 1]];
  }
  return open.map(e => snapAt(e.lat, e.lng, e.route));
}

function _fillDrawerFromHike(info) {
  document.getElementById('drawer-date-begun').value = info.date_begun ?? '';
  document.getElementById('drawer-date-completed').value = info.date_completed ?? '';
  const m = info.duration_minutes;
  const [val, unit] = !m ? ['', 'hours']
    : m % 1440 === 0 ? [m / 1440, 'days']
    : m % 60 === 0 ? [m / 60, 'hours']
    : [m, 'minutes'];
  document.getElementById('drawer-duration-val').value = val;
  document.getElementById('drawer-duration-unit').value = unit;
  document.querySelectorAll('input[name="trip-type"]').forEach(r => {
    r.checked = r.value === info.trip_type;
  });
  document.getElementById('drawer-notes').value = info.notes ?? '';
  _floraEntries = _floraList(info.flora_fauna);
}

// `hike` comes from the Hike Log (groupHikes). `back` is how to put the log
// back as it was: { trailId, filter }.
async function startEditHike(hike, back) {
  const group = hike.info.hike_group_id;
  const ids = _allHikeSections
    .filter(s => hike.stored.has(s.id) || (group && s.hike_group_id === group))
    .map(s => s.id);
  const rows = _allHikeSections.filter(s => ids.includes(s.id));
  const trailId = hike.loggedOn;

  await showTrail(trailId);
  if (_currentTrail?.id !== trailId || isHikeLogOpen()) return;   // moved on meanwhile

  const [start, end] = _hikeEnds(rows);
  if (!start || !end) {
    alert('This trail’s data could not be loaded, so the hike can’t be edited right now.');
    returnToHikeLog(back, hike.key);
    return;
  }
  _edit = {
    ids, info: hike.info, start, end, back, key: hike.key,
    detailsOnly: false,
    summary: [_hikeMilesText(hike), _hikeRangeText(hike), _hikeStatesText(hike)]
      .filter(Boolean).join(' · '),
  };

  // The hike is drawn by its handles and preview while it is edited, not as
  // a saved line underneath them.
  const editing = new Set(ids);
  redrawHikeSections(trailHikeSections(trailId).filter(s => !editing.has(s.source_id ?? s.id)));
  focusHikeSections(rows, { keep: true });

  document.getElementById('edit-banner-text').textContent =
    `Editing your hike of ${_hikeDateText(hike)} (${_hikeMilesText(hike)})`;
  document.getElementById('edit-banner').classList.remove('hidden');

  // Form mode asks for a main-trail mile, so it can only place ends there.
  const formOk = start.route_id === 'main' && end.route_id === 'main'
    && start.mile != null && end.mile != null;
  const formBtn = document.getElementById('mode-form-btn');
  formBtn.disabled = !formOk;
  formBtn.title = formOk ? '' : 'Form mode places ends on the main trail only. Use Map for this hike.';
  document.getElementById('mode-details-btn').classList.remove('hidden');
  _showModeToggle();
  document.getElementById('map-view').scrollTop = 0;
}

// Clear the editing state and put the trail page back to normal. Called on
// every way out, including the trail selector.
function _endEdit() {
  if (!_edit) return;
  _edit = null;
  exitSelectMode();
  exitFormMode();
  closeHikeSectionDrawer();
  _hideModeToggle();
  document.getElementById('edit-banner').classList.add('hidden');
  document.getElementById('mode-details-btn').classList.add('hidden');
  const formBtn = document.getElementById('mode-form-btn');
  formBtn.disabled = false;
  formBtn.title = '';
  _clearFocusHalo();
  if (_currentTrail) redrawHikeSections(trailHikeSections(_currentTrail.id));
}

function cancelEditHike() {
  if (!_edit) return;
  const { back, key } = _edit;
  _endEdit();
  returnToHikeLog(back, key);
}

async function saveEditedHike(details) {
  const edit = _edit;
  const saveBtn = document.getElementById('drawer-save-btn');
  const errEl = document.getElementById('drawer-error');
  saveBtn.disabled = true;
  saveBtn.textContent = 'Saving…';

  let key = edit.key;
  let warning = null;
  try {
    if (edit.detailsOnly) {
      const updated = await updateHikeSections(edit.ids, details);
      const byId = new Map(updated.map(r => [r.id, r]));
      _allHikeSections = _allHikeSections.map(s => byId.has(s.id) ? { ...s, ...byId.get(s.id) } : s);
    } else {
      const rows = _hikeSectionRows(details).map(r => (
        edit.info.created_at ? { ...r, created_at: edit.info.created_at } : r));
      const saved = await addHikeSections(rows);
      _allHikeSections.push(...saved);
      key = saved[0].hike_group_id ?? saved[0].id;
      try {
        await deleteHikeSections(edit.ids);
        const gone = new Set(edit.ids);
        _allHikeSections = _allHikeSections.filter(s => !gone.has(s.id));
      } catch (e) {
        console.error('Old copy not removed:', e);
        warning = 'Your changes were saved, but the old copy of this hike couldn’t be removed. '
          + 'It is still in the Hike Log; delete it there.';
      }
    }
  } catch (e) {
    console.error('Edit failed:', e);
    errEl.textContent = 'Save failed. Your hike is unchanged; please try again.';
    errEl.classList.remove('hidden');
    saveBtn.disabled = false;
    saveBtn.textContent = 'Save changes';
    return;
  }

  _endEdit();
  renderDashboard();
  if (warning) alert(warning);
  returnToHikeLog(edit.back, key);
}

// ---------------------------------------------------------------- settings
//
// A small panel opened from the header, meant to grow into general User
// Settings. Each option is a key in SETTINGS_DEFAULTS and one checkbox here;
// all of them are saved together to profiles.settings.

function _openSettings() {
  _toggleDeleteAccount(false);
  document.getElementById('setting-share-miles').checked = !!_settings.share_overlapping_miles;
  document.getElementById('setting-review-reroutes').checked = !!_settings.review_major_reroutes;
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
    const sections = trailHikeSections(_currentTrail.id);
    renderTrailInfo(_currentTrail, sections);
    if (typeof redrawHikeSections === 'function') redrawHikeSections(sections);
  }
  if (isHikeLogOpen()) { renderHikeLog(); syncLogMap(); }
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
  document.getElementById('setting-review-reroutes').addEventListener('change', e => {
    _changeSetting('review_major_reroutes', e.target.checked);
  });
  initDeleteAccount();
}

// Delete account: a second step that needs the username typed, since nothing
// can bring the hikes back.
function _toggleDeleteAccount(open) {
  document.getElementById('delete-account-form').classList.toggle('hidden', !open);
  document.getElementById('delete-account-btn').setAttribute('aria-expanded', String(open));
  document.getElementById('delete-account-confirm').value = '';
  document.getElementById('delete-account-submit').disabled = true;
  document.getElementById('delete-account-error').classList.add('hidden');
}

function initDeleteAccount() {
  const form = document.getElementById('delete-account-form');
  const input = document.getElementById('delete-account-confirm');
  const submit = document.getElementById('delete-account-submit');
  const matches = () => input.value.trim().toLowerCase()
    === document.getElementById('username-label').textContent.trim().toLowerCase();

  document.getElementById('delete-account-btn').addEventListener('click', () => {
    const open = form.classList.contains('hidden');
    _toggleDeleteAccount(open);
    if (open) input.focus();
  });
  input.addEventListener('input', () => { submit.disabled = !matches(); });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    if (!matches()) return;
    submit.disabled = true;
    try {
      await deleteAccount();
    } catch (err) {
      console.error('Account deletion failed:', err);
      const box = document.getElementById('delete-account-error');
      box.textContent = 'Your account could not be deleted. Please try again, or email hiker@trailtemps.com.';
      box.classList.remove('hidden');
      submit.disabled = false;
    }
  });
}

async function initApp(user) {
  _currentUser = user;
  const [sections, settings] = await Promise.all([
    getAllHikeSections(user.id).catch(e => { console.error('Failed to load sections:', e); return []; }),
    getUserSettings(user.id),
    loadSharedMiles(),
  ]);
  _allHikeSections = sections;
  _settingsSaveable = settings !== null;
  _settings = { ...SETTINGS_DEFAULTS, ...(settings ?? {}) };
  renderDashboard();
  initTrailSelector();
  initHikeSectionTracking();
  initHikeLog();
  initSettings();
}
