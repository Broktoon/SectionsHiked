#!/usr/bin/env node
// Tests for resnap-hikes.js on small made-up trails. No network, no database.
//   node scripts/test-resnap-hikes.js

'use strict';

const assert = require('assert');
const { indexTrail, movedStretches, planHike, buildSql } = require('./resnap-hikes.js');

// The app's own browser code, so the script and the app are tested together.
const creditedPieces = require('vm').runInNewContext(
  require('fs').readFileSync(require('path').join(__dirname, '../public/js/reroutes.js'), 'utf8')
  + '\n;creditedPieces');

const DEG = 1 / 69;                       // one mile of latitude
const LAT0 = 40, LON0 = -77;
const KX = Math.cos(LAT0 * Math.PI / 180);

// A trail through [north, east] corners given in miles, with a point every 0.1.
function trail(corners, routeId = 'main', mile0 = 0) {
  const at = ([n, e]) => [LAT0 + n * DEG, LON0 + e * DEG / KX];
  const points = [], line = [];
  let mile = 0;
  for (let i = 1; i < corners.length; i++) {
    const [a, b] = [corners[i - 1], corners[i]];
    const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
    const steps = Math.round(len / 0.1);
    for (let s = i === 1 ? 0 : 1; s <= steps; s++) {
      const [lat, lon] = at([a[0] + (b[0] - a[0]) * s / steps, a[1] + (b[1] - a[1]) * s / steps]);
      points.push({ lat, lon, mile: +(mile0 + mile + len * s / steps).toFixed(3), route_id: routeId, state: 'PA' });
      line.push([lon, lat]);
    }
    mile += len;
  }
  const geo = { features: [{ properties: { route_id: routeId }, geometry: { type: 'LineString', coordinates: line } }] };
  return indexTrail(points, geo);
}

function hike(routes, m1, m2, extra = {}) {
  const pts = routes.get('main').points;
  const p = m => pts.reduce((x, y) => (Math.abs(y.mile - m) < Math.abs(x.mile - m) ? y : x));
  const a = p(m1), b = p(m2);
  return { id: '00000000-0000-0000-0000-000000000001', route_id: null, axis_version: 'v1',
    start_lat: a.lat, start_lng: a.lon, end_lat: b.lat, end_lng: b.lon,
    start_mile: a.mile, end_mile: b.mile, hiked_miles: Math.abs(b.mile - a.mile),
    states: 'PA', review_reason: null, ...extra };
}

function plan(oldR, newR, row, opt = {}) {
  const moved = new Map([['main', opt.correction ? [] : movedStretches(oldR.get('main'), newR.get('main'))]]);
  return { moved: moved.get('main'),
    ...planHike(row, { oldRoutes: oldR, newRoutes: newR, moved, correction: !!opt.correction,
      fromVersion: 'v1', toVersion: 'v2' }) };
}

const near = (a, b, tol, what) => assert(Math.abs(a - b) <= tol, `${what}: ${a}, expected ${b} ±${tol}`);

const straight = trail([[0, 0], [20, 0]]);
// Miles 8 to 13 of the old trail (5mi) now go round by a mile-east detour (7mi).
const detour = trail([[0, 0], [8, 0], [8, 1], [13, 1], [13, 0], [20, 0]]);

const tests = {
  'a shift of 50ft re-measures in silence'() {
    const p = plan(straight, trail([[0, 50 / 5280], [20, 50 / 5280]]), hike(straight, 3, 12));
    assert.strictEqual(p.moved.length, 0);
    assert.strictEqual(p.set.review_reason, null);
    assert.strictEqual(p.set.hiked_miles, 9);
    assert(!('start_lat' in p.set), 'coordinates are left alone');
  },

  'length added south of a hike moves its miles, not its length'() {
    // Two extra miles before the start; the hike's own ground is untouched.
    const p = plan(straight, trail([[-2, 0], [20, 0]]), hike(straight, 10, 15));
    near(p.set.start_mile, 12, 0.01, 'start');
    near(p.set.end_mile, 17, 0.01, 'end');
    near(p.set.hiked_miles, 5, 0.01, 'hiked');
    assert.strictEqual(p.set.review_reason, null);
  },

  'a relocation in the middle is credited, and hiked miles stay as walked'() {
    const p = plan(straight, detour, hike(straight, 5, 16));
    assert.strictEqual(p.moved.length, 1);
    near(p.newSpan, 13, 0.11, 'progress');
    assert.strictEqual(p.set.hiked_miles, 11);
    assert.strictEqual(p.set.review_reason, 'relocated');
    const [c] = p.set.trail_changes;
    assert.strictEqual(c.credited, true);
    near(c.old_miles, 5, 0.11, 'old miles');
    near(c.new_miles, 7, 0.11, 'new miles');
    // Declining the new stretch leaves the 3 miles before it and 3 after,
    // whichever way round the hike was entered.
    for (const [a, b] of [[5, 16], [16, 5]]) {
      const row = hike(straight, a, b);
      const done = { ...row, ...plan(straight, detour, row).set };
      assert.strictEqual(creditedPieces(done).length, 1);
      done.trail_changes = done.trail_changes.map(x => ({ ...x, credited: false }));
      const parts = creditedPieces(done);
      assert.strictEqual(parts.length, 2);
      near(parts.reduce((t, s) => t + Math.abs(s.end_mile - s.start_mile), 0), 6, 0.2, 'credited');
      assert(parts.every(s => (s.start_mile < s.end_mile) === (a < b)), 'direction kept');
    }
  },

  'an end inside the relocation keeps its share and is flagged'() {
    // Old stretch is 8 to 13; stopping at 10 is 40% of it, and 40% of 7 is 2.8.
    const p = plan(straight, detour, hike(straight, 5, 10));
    near(p.set.end_mile, 10.8, 0.15, 'end');
    near(p.set.hiked_miles, 5, 0.15, 'hiked');
    assert.strictEqual(p.set.review_reason, 'end-relocated');
    assert('end_lat' in p.set && !('start_lat' in p.set), 'only the moved end gets a new pin');
  },

  'the same, entered in the other direction'() {
    const p = plan(straight, detour, hike(straight, 10, 5));
    near(p.set.start_mile, 10.8, 0.15, 'start');
    near(p.set.end_mile, 5, 0.01, 'end');
    near(p.set.hiked_miles, 5, 0.15, 'hiked');
  },

  'a hike wholly inside the relocation'() {
    const p = plan(straight, detour, hike(straight, 9, 12));
    near(p.newSpan, 4.2, 0.25, 'progress');
    near(p.set.hiked_miles, 3, 0.2, 'hiked');
    assert.strictEqual(p.set.review_reason, 'end-relocated');
  },

  'a second release keeps what the first one froze'() {
    const first = plan(straight, detour, hike(straight, 5, 16));
    const row = { ...hike(straight, 5, 16), ...first.set };
    // Then one more mile is added at the southern end.
    const longer = trail([[-1, 0], [8, 0], [8, 1], [13, 1], [13, 0], [20, 0]]);
    const p = planHike(row, { oldRoutes: detour, newRoutes: longer,
      moved: new Map([['main', movedStretches(detour.get('main'), longer.get('main'))]]),
      fromVersion: 'v2', toVersion: 'v3' });
    near(p.newSpan, 13, 0.11, 'progress');
    near(p.set.hiked_miles, 11, 0.11, 'hiked');
    const [was] = first.set.trail_changes, [now] = p.set.trail_changes;
    assert.strictEqual(p.set.trail_changes.length, 1);
    near(now.lo, was.lo + 1, 0.01, 'the stretch moves with the axis');
    near(now.hi, was.hi + 1, 0.01, 'the stretch moves with the axis');
  },

  'a moved terminus is replaced by whatever lies beyond common ground'() {
    const p = plan(straight, trail([[0, 0], [17, 0], [17, 3]]), hike(straight, 15, 20));
    assert.strictEqual(p.moved.length, 1);
    near(p.set.end_mile, 20, 0.11, 'end');
    assert.strictEqual(p.set.review_reason, 'end-relocated');
  },

  'an extension starts unhiked for everyone'() {
    const p = plan(straight, trail([[0, 0], [25, 0]]), hike(straight, 0, 20));
    assert.strictEqual(p.moved.length, 0);
    near(p.set.end_mile, 20, 0.01, 'end');
  },

  '400ft is the line between silent and asked'() {
    const bulge = ft => trail([[0, 0], [8, 0], [8.1, ft / 5280], [10.9, ft / 5280], [11, 0], [20, 0]]);
    assert.strictEqual(plan(straight, bulge(390), hike(straight, 5, 16)).set.review_reason, null);
    assert.strictEqual(plan(straight, bulge(415), hike(straight, 5, 16)).set.review_reason, 'relocated');
    assert.strictEqual(plan(straight, bulge(415), hike(straight, 1, 6)).set.review_reason, null, 'a hike elsewhere');
  },

  'logged mileage is untouched when a small shift changes the length'() {
    // A 190ft zigzag: the same ground by our rule, but longer.
    const e = 190 / 5280, zig = [[0, 0]];
    for (let n = 1; n <= 80; n++) zig.push([n / 4, n % 2 ? e : 0]);
    const p = plan(straight, trail(zig), hike(straight, 5, 16));
    assert.strictEqual(p.moved.length, 0);
    assert(p.newSpan > 11.05, 'the new line is longer');
    assert.strictEqual(p.set.hiked_miles, 11);
  },

  'a correction re-measures everything, miles hiked included'() {
    // The old axis called this mile 5 to 16; its coordinates say 5 to 9.
    const row = { ...hike(straight, 5, 9), end_mile: 16, hiked_miles: 11 };
    const p = plan(straight, straight, row, { correction: true });
    near(p.set.end_mile, 9, 0.01, 'end');
    near(p.set.hiked_miles, 4, 0.01, 'hiked');
    assert.strictEqual(p.set.review_reason, null);
    assert.deepStrictEqual(p.set.trail_changes.map(c => [c.kind, c.was, Math.round(c.now)]), [['correction', 11, 4]]);
  },

  'a correction does not ask about a pin a few hundred feet off'() {
    const beside = ft => trail([[0, ft / 5280], [20, ft / 5280]]);
    const ask = ft => plan(straight, beside(ft), hike(straight, 5, 9), { correction: true }).set.review_reason;
    assert.strictEqual(ask(460), null);
    assert.strictEqual(ask(1500), 'end-off-trail');
  },

  'an axis that runs backwards is reported as broken data'() {
    const flipped = trail([[20, 0], [13, 0], [13, 1], [8, 1], [8, 0], [0, 0]]);
    assert(movedStretches(straight.get('main'), flipped.get('main')).some(s => s.broken));
  },

  'unversioned hikes: recorded if already right, re-measured if on the old axis'() {
    const longer = trail([[-2, 0], [20, 0]]);
    const isNew = hike(longer, 12, 17, { axis_version: null });
    assert.strictEqual(plan(straight, longer, isNew).action, 'stamp');
    const isOld = hike(straight, 10, 15, { axis_version: null });
    assert.strictEqual(plan(straight, longer, isOld).action, 'resnap');
    // Agrees with both versions, but its middle was relocated.
    const both = hike(straight, 2, 7.9, { axis_version: null });
    assert.strictEqual(plan(straight, detour, both).action, 'resnap');
  },

  'what cannot be decided is left alone'() {
    assert.strictEqual(plan(straight, detour, hike(straight, 5, 16, { axis_version: 'v0' })).action, 'manual');
    assert.strictEqual(plan(straight, detour, hike(straight, 5, 16, { route_id: 'side-9' })).action, 'manual');
    assert.strictEqual(plan(straight, detour, hike(straight, 5, 16, { end_mile: 3 })).action, 'manual');
    assert.strictEqual(plan(straight, detour, hike(straight, 5, 16, { axis_version: 'v2' })).action, 'current');
    assert.strictEqual(plan(straight, detour, hike(straight, 5, 16, { start_mile: null })).action, 'stamp');
  },

  'a renamed spine is the same route'() {
    const old = trail([[0, 0], [20, 0]], 'main-spine');
    const p = plan(old, trail([[-2, 0], [20, 0]]), hike(old, 10, 15, { route_id: 'main-spine' }));
    assert.strictEqual(p.action, 'resnap');
    assert.strictEqual(p.set.route_id, null);
  },

  'SQL escapes text and refuses anything but a plain id'() {
    const row = hike(straight, 5, 16, { states: "O'Neil" });
    const p = { action: 'resnap', set: { states: "x'; drop table badges; --" } };
    const opt = { trailId: 't', toVersion: 'v2', changeType: 'update' };
    assert(buildSql([{ row, plan: p }], opt).includes("states = 'x''; drop table badges; --'"));
    assert.throws(() => buildSql([{ row: { ...row, id: "1' or true" }, plan: p }], opt));
  },
};

let failed = 0;
for (const [name, fn] of Object.entries(tests)) {
  try { fn(); console.log('ok    ' + name); } catch (e) { failed++; console.log('FAIL  ' + name + '\n      ' + e.message); }
}
console.log(`\n${Object.keys(tests).length - failed} of ${Object.keys(tests).length} passed`);
process.exitCode = failed ? 1 : 0;
