#!/usr/bin/env node
// resnap-hikes.js — re-measure logged hikes when a trail's data changes.
//
// The policy behind this is "When trail data changes" in CLAUDE.md. In short:
// a hike's coordinates are facts and its miles are derived, so every release
// that changes a trail's line or mile axis re-derives them.
//
//   node scripts/resnap-hikes.js --check
//       Audit every stored hike against the data in the working tree.
//       Read-only. Run it after every release; it should find nothing.
//
//   node scripts/resnap-hikes.js --trail <id> --update     [--from <git ref>]
//   node scripts/resnap-hikes.js --trail <id> --correction [--from <git ref>]
//       Compare the trail's data at <git ref> (default HEAD) with the working
//       tree, report how each hike would move, and write the SQL to
//       scripts/out/. IT NEVER APPLIES THE SQL: that is a separate, approved
//       step, and the command is printed at the end.
//
//       --update      the trail changed. Hikes keep their credit and their
//                     logged mileage; one crossing ground that moved more than
//                     400ft is marked for the hiker to review.
//       --correction  our data was wrong. Everything is re-measured from the
//                     hike's coordinates, miles hiked included.
//
//   --rows <file.json>           read hikes from a file, not the database
//
// The database is read through `supabase db query --remote --read-only`, which
// uses the CLI's own login. Only ids, coordinates and mile fields are fetched:
// never notes, dates or anything that says whose hike it is.

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const FT = 5280;

// Within this of the new line, it is the same ground: survey refinement, a
// shifted tread, GPS noise. Beyond it anywhere along a stretch, the stretch was
// relocated and the hiker is asked. The Settings text states this number.
const SAME_FT = 400;
// In a correction the trail did not move; our old pin was off. Ask only when it
// was off by this much.
const CORRECTION_ASK_FT = 1320;
// Moved stretches closer together than this are one stretch.
const MERGE_MI = 0.3;
// How far a stored mile may sit from the mile of its own coordinates before
// the row is taken not to belong to that version of the data.
const MATCH_MI = 0.15;
// A correction smaller than this is not worth telling the hiker about.
const TELL_MI = 0.5;

// ------------------------------------------------------------------ geometry

const RAD = Math.PI / 180;
const MI_PER_DEG = 69.0;

// Distance in miles from a point to segment AB, and how far along AB it falls.
// Flat-earth, which is exact enough at the distances compared here.
function toSegment(lat, lon, a, b) {
  const kx = Math.cos(lat * RAD);
  const ax = (a[1] - lon) * kx, ay = a[0] - lat;
  const dx = (b[1] - lon) * kx - ax, dy = b[0] - lat - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, (-ax * dx - ay * dy) / len2)) : 0;
  return { mi: Math.hypot(ax + t * dx, ay + t * dy) * MI_PER_DEG, t };
}

// A grid of line segments, for nearest-segment lookups on 60,000-vertex lines.
class SegmentGrid {
  constructor(cell = 0.02) {
    this.cell = cell;
    this.cells = new Map();
    this.segs = [];
    this.box = [Infinity, -Infinity, Infinity, -Infinity];
  }

  key(i, j) { return i * 100003 + j; }

  add(a, b, tag) {
    const id = this.segs.push({ a, b, tag }) - 1;
    // Step along the segment: a rural roadwalk can run miles between vertices.
    const steps = Math.ceil(Math.max(Math.abs(a[0] - b[0]), Math.abs(a[1] - b[1]))
      / (this.cell / 2)) + 1;
    for (let s = 0; s <= steps; s++) {
      const i = Math.floor((a[0] + (b[0] - a[0]) * s / steps) / this.cell);
      const j = Math.floor((a[1] + (b[1] - a[1]) * s / steps) / this.cell);
      const k = this.key(i, j);
      if (!this.cells.has(k)) this.cells.set(k, new Set());
      this.cells.get(k).add(id);
      this.box = [Math.min(this.box[0], i), Math.max(this.box[1], i),
        Math.min(this.box[2], j), Math.max(this.box[3], j)];
    }
  }

  nearest(lat, lon) {
    const ci = Math.floor(lat / this.cell), cj = Math.floor(lon / this.cell);
    const kx = Math.cos(lat * RAD);
    let best = { mi: Infinity };
    if (!this.segs.length) return best;
    const far = Math.max(Math.abs(ci - this.box[0]), Math.abs(ci - this.box[1]),
      Math.abs(cj - this.box[2]), Math.abs(cj - this.box[3])) + 1;
    for (let r = 0; r <= far; r++) {
      // Nothing in ring r can be closer than r-1 whole cells. The extra half
      // cell covers a segment clipping a corner cell between two steps.
      if (best.mi < (r - 1.5) * this.cell * MI_PER_DEG * kx) break;
      for (let i = ci - r; i <= ci + r; i++) {
        const edge = i === ci - r || i === ci + r;
        for (let j = cj - r; j <= cj + r; j += edge || r === 0 ? 1 : 2 * r) {
          const ids = this.cells.get(this.key(i, j));
          if (!ids) continue;
          for (const id of ids) {
            const s = this.segs[id];
            const d = toSegment(lat, lon, s.a, s.b);
            if (d.mi < best.mi) best = { mi: d.mi, t: d.t, tag: s.tag };
          }
        }
      }
    }
    return best;
  }
}

// ---------------------------------------------------------------- trail data

// The spine is `main` on some trails and `main-spine` on others, and a rebuild
// may rename it (the AT's did). It is one route either way. Rows store `main` as
// null, so `storedRoute` is what a row on this route should say.
const routeKey = id => (id == null || id === 'main-spine' ? 'main' : id);
const storedRoute = id => (id == null || id === 'main' ? null : id);

// One version of one trail, indexed per route:
//   points   in mile order
//   line     every drawn segment of the route, for "is this still the trail?"
//   axis     segments between consecutive points, for "what mile is this?"
function indexTrail(points, geojson) {
  const routes = new Map();
  const route = raw => {
    const id = routeKey(raw);
    if (!routes.has(id)) {
      routes.set(id, { stored: storedRoute(raw), points: [], line: new SegmentGrid(), axis: new SegmentGrid(), verts: [] });
    }
    return routes.get(id);
  };
  for (const p of points) {
    if (typeof p.mile !== 'number') continue;
    route(p.route_id).points.push(p);
  }
  for (const f of geojson?.features ?? []) {
    const id = routeKey(f.properties?.route_id);
    if (!routes.has(id)) continue;          // gap connectors carry no points
    const g = f.geometry;
    const parts = g.type === 'MultiLineString' ? g.coordinates : [g.coordinates];
    const r = routes.get(id);
    for (const part of parts) {
      for (let i = 0; i < part.length; i++) {
        const v = [part[i][1], part[i][0]];
        r.verts.push(v);
        if (i) r.line.add([part[i - 1][1], part[i - 1][0]], v);
      }
    }
  }
  for (const r of routes.values()) {
    r.points.sort((a, b) => a.mile - b.mile);
    for (let i = 0; i < r.points.length; i++) {
      const a = r.points[Math.max(0, i - 1)], b = r.points[i];
      if (i === 0 && r.points.length > 1) continue;
      r.axis.add([a.lat, a.lon], [b.lat, b.lon], [a.mile, b.mile, i]);
    }
    if (!r.line.segs.length) r.line = r.axis;
  }
  return routes;
}

// The stored point nearest a coordinate: the same rule the app snaps by.
function nearestPoint(route, lat, lon) {
  const kx = Math.cos(lat * RAD);
  let best = null, bestD = Infinity;
  for (const p of route.points) {
    const d = Math.hypot(p.lat - lat, (p.lon - lon) * kx);
    if (d < bestD) { bestD = d; best = p; }
  }
  return best && { point: best, mi: bestD * MI_PER_DEG };
}

// The exact mile of a coordinate, between points.
function axisMile(route, lat, lon) {
  const n = route.axis.nearest(lat, lon);
  return n.tag ? n.tag[0] + (n.tag[1] - n.tag[0]) * n.t : null;
}

function pointAtMile(route, mile) {
  let best = route.points[0];
  for (const p of route.points) {
    if (Math.abs(p.mile - mile) < Math.abs(best.mile - mile)) best = p;
  }
  return best;
}

// As _getStatesForSegment in map.js writes them.
function statesFor(route, m1, m2) {
  const lo = Math.min(m1, m2) - 0.05, hi = Math.max(m1, m2) + 0.05;
  const seen = new Set();
  for (const p of route.points) if (p.mile >= lo && p.mile <= hi && p.state) seen.add(p.state);
  return seen.size ? [...seen].join(' · ') : null;
}

// ------------------------------------------------------------ what moved

// Every stretch of the old route that is no longer on the new line, with the
// span of the new axis that replaces it. Ends are taken at the last point of
// common ground on each side, so old and new cover the same A to B.
function movedStretches(oldR, newR) {
  const pts = oldR.points;
  const off = pts.map(p => newR.line.nearest(p.lat, p.lon).mi * FT);
  // Points can be half a mile apart, so let the drawn line speak for the
  // ground between them.
  for (const [lat, lon] of oldR.verts) {
    const d = newR.line.nearest(lat, lon).mi * FT;
    if (d <= SAME_FT) continue;
    const n = oldR.axis.nearest(lat, lon);
    if (!n.tag) continue;
    const i = n.tag[2];
    const at = n.t < 0.5 ? Math.max(0, i - 1) : i;
    if (d > off[at]) off[at] = d;
  }

  const runs = [];
  for (let i = 0; i < pts.length; i++) {
    if (off[i] <= SAME_FT) continue;
    const last = runs[runs.length - 1];
    if (last && pts[i].mile - pts[last.to].mile <= MERGE_MI) {
      last.to = i;
      last.ft = Math.max(last.ft, off[i]);
    } else {
      runs.push({ from: i, to: i, ft: off[i] });
    }
  }

  const newEnd = newR.points[newR.points.length - 1].mile;
  return runs.map((run, k) => {
    const a = run.from > 0 ? pts[run.from - 1] : null;
    const b = run.to < pts.length - 1 ? pts[run.to + 1] : null;
    const s = {
      n: k + 1,
      ft: Math.round(run.ft),
      atStart: !a, atEnd: !b,
      oldLo: a ? a.mile : pts[0].mile,
      oldHi: b ? b.mile : pts[pts.length - 1].mile,
      // A run reaching a terminus is a moved terminus: it is replaced by
      // whatever now lies beyond the common ground.
      newLo: a ? axisMile(newR, a.lat, a.lon) : newR.points[0].mile,
      newHi: b ? axisMile(newR, b.lat, b.lon) : newEnd,
    };
    // On a real update the new axis runs the same way as the old. If it does
    // not, the axis itself was wrong, and this is a correction.
    s.broken = !(s.newHi >= s.newLo);
    return s;
  });
}

// ------------------------------------------------------------- one hike

const round3 = x => Math.round(x * 1000) / 1000;
const overlap = (lo, hi, a, b) => Math.max(0, Math.min(hi, b) - Math.max(lo, a));

// Whether both of a row's miles are where `route` puts its coordinates.
function rowMatches(row, route) {
  if (!route) return false;
  return [['start_lat', 'start_lng', 'start_mile'], ['end_lat', 'end_lng', 'end_mile']]
    .every(([la, lo, mi]) => {
      const n = nearestPoint(route, row[la], row[lo]);
      return n && Math.abs(n.point.mile - row[mi]) <= MATCH_MI;
    });
}

// Decide one hike. Returns { action, ... }:
//   stamp   already on the new axis; only record the version
//   resnap  `set` holds the new values
//   manual  cannot be decided here; left alone, `why` says so
function planHike(row, ctx) {
  const { oldRoutes, newRoutes, moved, correction, fromVersion, toVersion } = ctx;
  if (row.axis_version === toVersion) return { action: 'current' };
  if (row.start_mile == null || row.end_mile == null) {
    // No position on any axis, so nothing to go stale.
    return { action: 'stamp', set: { axis_version: toVersion } };
  }
  const rid = routeKey(row.route_id);
  const oldR = oldRoutes.get(rid), newR = newRoutes.get(rid);
  if (!newR) return { action: 'manual', why: `route ${rid} no longer exists` };

  if (row.axis_version == null) {
    // Logged before versions were recorded, or by an app version that did not.
    // An old-axis match wins, so that an update cannot be skipped by a hike
    // whose ends happen to agree on both while its middle was relocated.
    if (!rowMatches(row, oldR) && rowMatches(row, newR)) {
      return { action: 'stamp', set: { axis_version: toVersion } };
    }
  } else if (row.axis_version !== fromVersion) {
    return { action: 'manual', why: `measured on ${row.axis_version}, not ${fromVersion}: use --from that release` };
  }
  if (!correction && !oldR) return { action: 'manual', why: `route ${rid} is new in this release` };
  if (!correction && !rowMatches(row, oldR)) {
    return { action: 'manual', why: 'its miles do not match its coordinates on the old data' };
  }

  const oldSpan = Math.abs(row.end_mile - row.start_mile);
  const hiked = row.hiked_miles ?? oldSpan;
  const stretches = correction ? [] : (moved.get(rid) ?? []);
  const set = { axis_version: toVersion, route_id: newR.stored, review_reason: row.review_reason ?? null };
  const notes = [];
  const RANK = ['relocated', 'end-relocated', 'end-off-trail'];
  const flag = reason => {
    if (RANK.indexOf(reason) > RANK.indexOf(set.review_reason)) set.review_reason = reason;
  };

  // Stretches an earlier release recorded sit on the old axis too. Their ends
  // move by the same rules, so the hiker's choice stays on the right ground.
  const carry = (mile, at) => {
    const s = stretches.find(x => mile > x.oldLo && mile < x.oldHi);
    const p = s
      ? pointAtMile(newR, s.newLo + (mile - s.oldLo) / (s.oldHi - s.oldLo) * (s.newHi - s.newLo))
      : nearestPoint(newR, at[0], at[1]).point;
    return { mile: p.mile, at: [p.lat, p.lon] };
  };
  const changes = (row.trail_changes ?? []).map(c => {
    if (c.kind !== 'relocation') return c;
    const lo = carry(c.lo, c.lo_at), hi = carry(c.hi, c.hi_at);
    return { ...c, lo: lo.mile, lo_at: lo.at, hi: hi.mile, hi_at: hi.at };
  });

  for (const end of ['start', 'end']) {
    const lat = row[end + '_lat'], lng = row[end + '_lng'], mile = row[end + '_mile'];
    // The stretch's own ends are common ground, unless one is a terminus.
    const s = stretches.find(x => (mile > x.oldLo || (x.atStart && mile === x.oldLo))
      && (mile < x.oldHi || (x.atEnd && mile === x.oldHi)));
    if (s) {
      // The ground under this end is gone. Keep the same share of the stretch
      // that replaced it, and ask the hiker to look: the nearest point of the
      // new line could be miles away along the trail.
      const share = (mile - s.oldLo) / (s.oldHi - s.oldLo);
      const p = pointAtMile(newR, s.newLo + share * (s.newHi - s.newLo));
      Object.assign(set, { [end + '_mile']: p.mile, [end + '_lat']: p.lat, [end + '_lng']: p.lon });
      flag('end-relocated');
      notes.push(`${end} was on relocated stretch ${s.n}`);
      continue;
    }
    const near = nearestPoint(newR, lat, lng);
    set[end + '_mile'] = near.point.mile;
    const offFt = newR.line.nearest(lat, lng).mi * FT;
    if (offFt > SAME_FT) {
      // Keep the pin on the trail; the history table has where it was.
      Object.assign(set, { [end + '_lat']: near.point.lat, [end + '_lng']: near.point.lon });
      notes.push(`${end} is ${Math.round(offFt)}ft from the new line`);
      if (!correction || offFt > CORRECTION_ASK_FT) flag('end-off-trail');
    }
  }

  // Record each relocated stretch the hike crosses, for the hiker to review.
  const oLo = Math.min(row.start_mile, row.end_mile), oHi = Math.max(row.start_mile, row.end_mile);
  const newSpan = Math.abs(set.end_mile - set.start_mile);
  const nLo = Math.min(set.start_mile, set.end_mile), nHi = Math.max(set.start_mile, set.end_mile);
  for (const s of stretches) {
    const o = overlap(oLo, oHi, s.oldLo, s.oldHi);
    if (o <= 0) continue;
    const was = s.oldHi - s.oldLo;
    const lo = pointAtMile(newR, Math.max(s.newLo, nLo)), hi = pointAtMile(newR, Math.min(s.newHi, nHi));
    changes.push({ kind: 'relocation', version: toVersion, credited: true,
      old_miles: round3(o), new_miles: round3(Math.max(0, hi.mile - lo.mile)),
      lo: lo.mile, hi: hi.mile, lo_at: [lo.lat, lo.lon], hi_at: [hi.lat, hi.lon] });
    flag('relocated');
    notes.push(`covers ${o.toFixed(1)} of ${was.toFixed(1)}mi of relocated stretch ${s.n}`);
  }
  // The hiker's logged mileage never changes because a trail did. Only a
  // correction, where our own number was wrong, touches it.
  set.hiked_miles = round3(correction ? Math.max(0, hiked + newSpan - oldSpan) : hiked);
  if (correction && Math.abs(set.hiked_miles - hiked) >= TELL_MI) {
    changes.push({ kind: 'correction', version: toVersion, was: round3(hiked), now: set.hiked_miles });
  }
  set.trail_changes = changes.length ? changes : null;
  set.states = statesFor(newR, set.start_mile, set.end_mile);
  return { action: 'resnap', set, notes, newSpan, oldSpan };
}

// -------------------------------------------------------------------- SQL

const COLS = ['route_id', 'start_lat', 'start_lng', 'end_lat', 'end_lng', 'start_mile', 'end_mile',
  'hiked_miles', 'states', 'review_reason', 'trail_changes'];

function lit(v) {
  if (v === null || v === undefined) return 'null';
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error('non-finite number in SQL');
    return String(v);
  }
  if (typeof v === 'object') return lit(JSON.stringify(v)) + '::jsonb';
  return "'" + String(v).replace(/'/g, "''") + "'";
}

// One transaction. Each hike is updated only if it still reads as it did when
// the report was made, and its old values go to the history table in the same
// statement, so neither can happen without the other.
function buildSql(plans, { trailId, toVersion, changeType }) {
  const out = [`-- Re-measure ${trailId} hikes on data version ${toVersion} (${changeType}).`,
    '-- Written by scripts/resnap-hikes.js. Contains hike coordinates: do not commit.', 'begin;'];
  for (const { row, plan } of plans) {
    if (plan.action !== 'stamp' && plan.action !== 'resnap') continue;
    if (!/^[0-9a-f-]{36}$/i.test(row.id)) throw new Error('unexpected id: ' + row.id);
    const same = c => `${c} is not distinct from ${lit(row[c])}`;
    const guard = [`id = ${lit(row.id)}`, `trail_id = ${lit(trailId)}`,
      same('axis_version'), same('start_mile'), same('end_mile')].join(' and ');
    if (plan.action === 'stamp') {
      out.push(`update hike_segments set axis_version = ${lit(toVersion)} where ${guard};`);
      continue;
    }
    const sets = Object.entries(plan.set).map(([c, v]) => `${c} = ${lit(v)}`).join(', ');
    out.push(
      'with kept as (',
      `  insert into hike_segment_revisions (segment_id, user_id, change_type, from_version, to_version, ${COLS.join(', ')})`,
      `  select id, user_id, ${lit(changeType)}, axis_version, ${lit(toVersion)}, ${COLS.join(', ')}`,
      `  from hike_segments where ${guard} returning segment_id)`,
      `update hike_segments set ${sets} where id in (select segment_id from kept);`);
  }
  out.push('commit;', '');
  return out.join('\n');
}

// ------------------------------------------------------------- loading

function loadTrails(src) {
  return vm.runInNewContext(src + '\n;TRAILS', {});
}

function gitShow(ref, file) {
  return execFileSync('git', ['show', `${ref}:${file}`],
    { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, stdio: ['ignore', 'pipe', 'pipe'] });
}

// `read` returns a repo file's text, from the working tree or from a commit.
function loadVersion(trailId, read) {
  const trail = loadTrails(read('public/js/trails.js')).find(t => t.id === trailId);
  if (!trail) throw new Error('no such trail: ' + trailId);
  const dir = `public/trails/${trailId}/data/`;
  const points = JSON.parse(read(dir + 'points.json'));
  const geo = JSON.parse(read(dir + (trail.geojsonFile ?? 'trail.geojson')));
  return { trail, version: trail.dataVersion ?? null, routes: indexTrail(points, geo) };
}
const fromDisk = f => fs.readFileSync(path.join(ROOT, f), 'utf8');

const FIELDS = 'id, trail_id, axis_version, ' + COLS.join(', ');

function readRows(where, file) {
  if (file) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const sql = `select ${FIELDS} from hike_segments where ${where} order by trail_id, id`;
  // The CLI is a .cmd shim on Windows, which needs a shell; hence the quoting,
  // and hence only identifiers and known trail ids ever going into `where`.
  const r = spawnSync(`supabase db query --remote --read-only --output-format json "${sql}"`,
    { cwd: ROOT, shell: true, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (r.status !== 0) throw new Error('database read failed:\n' + (r.stderr || r.stdout));
  const body = r.stdout.slice(r.stdout.indexOf('{'));
  return JSON.parse(body).rows;
}

// --------------------------------------------------------------- commands

function runCheck(rowsFile) {
  const trails = loadTrails(fromDisk('public/js/trails.js'));
  const rows = readRows('true', rowsFile);
  let bad = 0;
  for (const trail of trails) {
    const mine = rows.filter(r => r.trail_id === trail.id);
    if (!mine.length) continue;
    const { routes, version } = loadVersion(trail.id, fromDisk);
    const count = { ok: 0, unstamped: 0, stale: 0, wrong: 0, noMiles: 0 };
    for (const row of mine) {
      if (row.start_mile == null || row.end_mile == null) { count.noMiles++; continue; }
      if (row.axis_version != null && row.axis_version !== version) count.stale++;
      // A relocated or reviewed end was placed by share, not by coordinates,
      // but its pin moved with it, so this test still holds.
      else if (!rowMatches(row, routes.get(routeKey(row.route_id)))) {
        count.wrong++;
        console.log(`   ${row.id}  miles ${row.start_mile} → ${row.end_mile} do not match its coordinates`);
      } else if (row.axis_version == null) count.unstamped++;
      else count.ok++;
    }
    bad += count.stale + count.wrong;
    console.log(`${trail.id} (${version}): ${mine.length} hikes — `
      + Object.entries(count).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(', '));
  }
  console.log(bad ? `\n${bad} hikes need re-measuring.` : '\nEvery hike matches the current data.');
  process.exitCode = bad ? 1 : 0;
}

function runTrail(opt) {
  const from = opt.from ?? 'HEAD';
  const old = loadVersion(opt.trail, f => gitShow(from, f));
  const now = loadVersion(opt.trail, fromDisk);
  const changeType = opt.correction ? 'correction' : 'update';
  console.log(`${now.trail.name}: ${old.version ?? '(no version recorded)'} at ${from} → ${now.version}, ${changeType}`);
  if (!now.version) throw new Error('trails.js has no dataVersion for this trail');
  if (old.version === now.version) {
    throw new Error('dataVersion is the same on both sides. Either trails.js was not updated with the '
      + 'data, or --from should name a commit before the change.');
  }

  const moved = new Map();
  const all = [];
  for (const [rid, oldR] of old.routes) {
    const newR = now.routes.get(rid);
    if (!newR) { console.log(`   route ${rid} no longer exists`); continue; }
    const list = opt.correction ? [] : movedStretches(oldR, newR);
    for (const s of list) {
      s.n = all.push(s);
      s.route = rid;
    }
    moved.set(rid, list);
  }
  for (const s of all) {
    console.log(`   relocated stretch ${s.n}: ${s.route} old mile ${s.oldLo}–${s.oldHi} `
      + `(${(s.oldHi - s.oldLo).toFixed(2)}mi) → new ${s.newLo.toFixed(2)}–${s.newHi.toFixed(2)} `
      + `(${(s.newHi - s.newLo).toFixed(2)}mi), up to ${s.ft}ft away`);
  }
  if (!opt.correction && !all.length) console.log('   the ground did not move');
  const broken = all.filter(s => s.broken);
  if (broken.length) {
    throw new Error(`the new axis runs backwards across stretch ${broken.map(s => s.n).join(', ')}. `
      + 'That is a data error on one side, not a trail move; see --correction.');
  }

  const rows = readRows(`trail_id = '${now.trail.id}'`, opt.rows).filter(r => r.trail_id === now.trail.id);
  const ctx = { oldRoutes: old.routes, newRoutes: now.routes, moved,
    correction: !!opt.correction, fromVersion: old.version, toVersion: now.version };
  const plans = rows.map(row => ({ row, plan: planHike(row, ctx) }));

  console.log(`\n${rows.length} hikes`);
  for (const { row, plan } of plans) {
    const was = `${row.start_mile} → ${row.end_mile}`;
    if (plan.action === 'resnap') {
      const s = plan.set;
      console.log(`   ${row.id}  ${was}  becomes  ${s.start_mile} → ${s.end_mile}`
        + `  |  progress ${plan.oldSpan.toFixed(1)} → ${plan.newSpan.toFixed(1)}mi, hiked ${s.hiked_miles.toFixed(1)}mi`
        + `  |  ${s.states ?? '-'}${s.review_reason ? '  |  REVIEW ' + s.review_reason : ''}`
        + (plan.notes.length ? `\n        ${plan.notes.join('; ')}` : ''));
    } else {
      console.log(`   ${row.id}  ${was}  ${{ current: 'already current', stamp: 'already matches; record the version',
        manual: 'NOT CHANGED, needs a decision: ' + plan.why }[plan.action]}`);
    }
  }

  const work = plans.filter(p => p.plan.action === 'stamp' || p.plan.action === 'resnap');
  if (!work.length) { console.log('\nNothing to change.'); return; }
  const dir = path.join(__dirname, 'out');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `resnap-${now.trail.id}-${now.version}.sql`);
  fs.writeFileSync(file, buildSql(plans, { trailId: now.trail.id, toVersion: now.version, changeType }));
  const rel = path.relative(ROOT, file).replace(/\\/g, '/');
  console.log(`\n${work.length} hikes to change. NOTHING HAS BEEN APPLIED. After approval:\n`
    + `   supabase db query --remote -f ${rel}\nthen deploy, then run --check.`);
}

function main(argv) {
  const opt = {};
  const takesValue = new Set(['trail', 'from', 'rows']);
  const flags = new Set(['check', 'update', 'correction']);
  for (let i = 0; i < argv.length; i++) {
    const name = argv[i].replace(/^--/, '');
    if (takesValue.has(name)) opt[name] = argv[++i];
    else if (flags.has(name)) opt[name] = true;
    else throw new Error('unknown option: ' + argv[i]);
  }
  if (opt.check) return runCheck(opt.rows);
  if (!opt.trail || !!opt.update === !!opt.correction) {
    throw new Error('need --check, or --trail <id> with exactly one of --update and --correction');
  }
  return runTrail(opt);
}

module.exports = { indexTrail, movedStretches, planHike, buildSql };

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (e) { console.error('ERROR: ' + e.message); process.exitCode = 1; }
}
