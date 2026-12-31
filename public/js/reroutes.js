// reroutes.js — what a hiker sees and decides when trail data changes.
//
// scripts/resnap-hikes.js re-measures stored hikes when a trail's data changes
// (see "When trail data changes" in CLAUDE.md) and leaves two things on a row:
//
//   trail_changes  one entry per change worth telling the hiker about:
//     { kind: 'relocation', version, old_miles, new_miles, credited,
//       lo, hi, lo_at: [lat, lng], hi_at: [lat, lng] }
//         old_miles of the hike were replaced by new_miles, now at miles
//         lo-hi. `credited` is the hiker's choice and starts true.
//     { kind: 'correction', version, was, now }
//         our data was wrong, and the hike's length was corrected.
//   review_reason  set when a hiker should look at the hike, until they do
//
// THE SETTING IS READ HERE, NOT BY THE SCRIPT. Every relocation is recorded
// the same way for everyone; `review_major_reroutes` only decides whether the
// hiker is asked. So it can be turned on or off at any time, like the
// overlapping-miles setting, and nothing stored has to change.

// The parts of a hike that count: all of it, less any relocated stretch the
// hiker has said they have not walked. Returns rows like the one given.
function creditedPieces(section) {
  const skip = (section.trail_changes ?? [])
    .filter(c => c.kind === 'relocation' && !c.credited && c.hi > c.lo)
    .sort((a, b) => a.lo - b.lo);
  if (skip.length === 0 || section.start_mile == null || section.end_mile == null) return [section];

  const forward = section.start_mile <= section.end_mile;
  const start = { mile: section.start_mile, lat: section.start_lat, lng: section.start_lng };
  const end = { mile: section.end_mile, lat: section.end_lat, lng: section.end_lng };
  const last = forward ? end : start;
  let from = forward ? start : end;
  const out = [];
  const add = to => {
    if (to.mile - from.mile < 0.001) return;
    const [a, b] = forward ? [from, to] : [to, from];
    out.push({
      ...section,
      start_mile: a.mile, start_lat: a.lat, start_lng: a.lng,
      end_mile: b.mile, end_lat: b.lat, end_lng: b.lng,
    });
  };
  for (const c of skip) {
    add({ mile: Math.min(c.lo, last.mile), lat: c.lo_at[0], lng: c.lo_at[1] });
    if (c.hi > from.mile) from = { mile: c.hi, lat: c.hi_at[0], lng: c.hi_at[1] };
  }
  add(last);
  return out;
}

const _storedRows = hike => [...hike.stored.values()];
const _relocations = hike => _storedRows(hike)
  .flatMap(r => (r.trail_changes ?? []).filter(c => c.kind === 'relocation'));

function hikeNeedsReview(hike) {
  return _settings.review_major_reroutes && _storedRows(hike).some(r => r.review_reason);
}

const _hikesToReview = () => groupHikes(_allHikeSections, _allHikeSections).filter(hikeNeedsReview);

// The dashboard is the first thing seen after signing in, so this is where the
// hiker is asked.
function renderReviewCount() {
  const hikes = _hikesToReview();
  const n = hikes.length;
  document.getElementById('dashboard-log-btn').textContent = n ? `Hike Log (${n} to review)` : 'Hike Log';
  document.getElementById('review-notice').classList.toggle('hidden', !n);
  if (!n) return;
  const names = [...new Set(hikes.map(h => trailName(h.loggedOn)))];
  const many = names.length > 1;
  const list = many ? `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}` : names[0];
  document.getElementById('review-notice-text').textContent =
    `The ${list} ${many ? 'have' : 'has'} changed where you hiked. Should the new `
    + `${many ? 'routes' : 'route'} count toward your progress on ${many ? 'those trails' : 'that trail'}?`;
}

function openFirstReview() {
  const [hike] = _hikesToReview();
  showHikeLog();
  if (hike) selectHike(hike.key);
}

function reviewBadgeHtml(hike) {
  return hikeNeedsReview(hike) ? '<span class="hike-review-badge">Needs review</span>' : '';
}

// The block inside an open hike in the Hike Log: what changed, and, for a
// relocation, the choice. The choice stays available after it is made.
function rerouteNoteHtml(hike, idx) {
  const review = hikeNeedsReview(hike);
  const rows = _storedRows(hike);
  const relocated = _relocations(hike);
  const mi = x => `${x.toFixed(1)} mi`;
  const lines = [];
  const buttons = [];
  const button = (act, label) => buttons.push(
    `<button type="button" class="btn btn-outline reroute-btn" data-idx="${idx}" data-act="${act}">${label}</button>`);

  if (relocated.length) {
    const sum = k => relocated.reduce((t, c) => t + c[k], 0);
    const credited = relocated.every(c => c.credited);
    lines.push(`<strong>This trail was rerouted.</strong> ${mi(sum('old_miles'))} of this hike `
      + `${relocated.length > 1 ? 'were' : 'was'} replaced by ${mi(sum('new_miles'))} of new trail. `
      + (review ? `Should the new route count toward your progress on the ${escapeHtml(trailName(hike.loggedOn))}? `
          + 'Your logged mileage stays the same either way.'
        : credited ? 'The new route counts toward your progress.'
          : 'The new route does not count toward your progress.'));
    // With the setting off nothing is asked, so a counted route is only stated.
    // An earlier "no" can always be taken back.
    if (review) {
      button('keep', 'Yes, count it');
      button('drop', 'No, don’t count it');
    } else if (!credited) button('keep', 'Count it');
    else if (_settings.review_major_reroutes) button('drop', 'Don’t count it');
  }
  // Estimated ends matter only until the hiker has looked.
  if (review && rows.some(r => r.review_reason === 'end-relocated')) {
    lines.push('This hike started or ended on the old route, so that end is our best estimate. '
      + 'Use Edit Hike to move it.');
  }
  if (review && rows.some(r => r.review_reason === 'end-off-trail')) {
    lines.push('One end of this hike is no longer close to the trail, so we moved it to the '
      + 'nearest point. Use Edit Hike if that is wrong.');
  }
  if (review && !relocated.length) button('keep', 'Looks right');
  for (const c of rows.flatMap(r => r.trail_changes ?? [])) {
    if (c.kind === 'correction') {
      lines.push(`We corrected our mileage for this trail: this hike went from ${mi(c.was)} to ${mi(c.now)}.`);
    }
  }
  if (!lines.length) return '';
  return `<div class="reroute-note${review ? ' review' : ''}">
    ${lines.map(l => `<p>${l}</p>`).join('')}
    ${buttons.length ? `<div class="reroute-actions">${buttons.join('')}</div>` : ''}
    <p class="reroute-error hidden" role="alert">Couldn’t save. Please try again.</p>
  </div>`;
}

// Save the hiker's answer on every row of the hike. Miles hiked is untouched:
// the choice is only about whether the new ground counts.
async function answerReroute(hike, act, btn) {
  const block = btn.closest('.reroute-note');
  block.querySelectorAll('button').forEach(b => { b.disabled = true; });
  try {
    for (const row of _storedRows(hike)) {
      const changes = row.trail_changes?.map(c => (
        c.kind === 'relocation' ? { ...c, credited: act === 'keep' } : c)) ?? null;
      if (!row.review_reason && !changes) continue;
      const [saved] = await updateHikeSections([row.id], { review_reason: null, trail_changes: changes });
      if (!saved) throw new Error('no row updated: ' + row.id);
      _allHikeSections = _allHikeSections.map(s => (s.id === row.id ? { ...s, ...saved } : s));
    }
  } catch (e) {
    console.error('Reroute answer not saved:', e);
    block.querySelectorAll('button').forEach(b => { b.disabled = false; });
    block.querySelector('.reroute-error').classList.remove('hidden');
    return;
  }
  const view = document.getElementById('log-view');
  const scroll = view.scrollTop;
  _applySettings();
  view.scrollTop = scroll;
  _logRow(hike.key)?.querySelector('summary').focus({ preventScroll: true });
}
