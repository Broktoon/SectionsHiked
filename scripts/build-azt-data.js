#!/usr/bin/env node
/**
 * build-azt-data.js  -  2026-12-31
 *
 * Builds the Arizona Trail files (trail.geojson, points.json, azt_meta.json)
 * on the canonical 7-field schema.
 *
 * SOURCE  Arizona Trail Association, "Arizona National Scenic Trail Polyline"
 *         (layer 3): 44 features, one per passage, with a Z in feet.
 *         Generalised by the server to ~5.5m; the full line is ~58MB.
 *
 * WHAT WAS WRONG  The old points were spaced along a longer, noisier line than
 * the official passage lengths their labels came from. Miles ran ahead of the
 * ground all the way up, ending 84mi out (882.5 on an ~800mi trail): "Passage
 * 12" points already sat miles away from Passage 12, and "Passage 43" held
 * everything from the Grand Canyon to Utah. The line itself was always right.
 *
 * ROUTES  One spine, route_id "main": passages 1-43 except 33, in order. The
 * passages are SECTIONS of it. Two alternates, each on its own miles from 0:
 *   p11e  Pusch Ridge Wilderness Bypass, instead of Passage 11
 *   p33   Flagstaff, instead of parts of Passages 31-34 (it leaves midway
 *         through 31 and rejoins midway through 34)
 * Neither counts toward the trail's length.
 *
 * MILE AXIS  Measured along the line, never stretched to ATA's ~800 (see the
 * AT and PCT notes in CLAUDE.md). ATA's own per-passage Miles are printed
 * beside each measured length. They agree within 1mi everywhere but Passage 5
 * (ATA 13.8, line 16.65), which looks like a Miles value older than the line.
 *
 * POINTS  Every 0.1mi, plus one at each passage boundary and each junction, so
 * a hike of whole passages starts and ends exactly on them and the app can
 * link an alternate to the spine.
 *
 * ELEVATION = source Z, in feet.
 *
 * Usage:  node scripts/build-azt-data.js [--from saved.geojson]
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { hydratePoints } = require('../public/js/hydrate-points');

const OUT = path.join(__dirname, '..', 'public', 'trails', 'arizona-trail', 'data');
const URL_ = 'https://services3.arcgis.com/IKBBLZOXy58PXgpl/arcgis/rest/services/'
  + 'Arizona_National_Scenic_Trail_Feature_Layers_view/FeatureServer/3/query'
  + '?where=1%3D1&f=geojson&outFields=Passage,Miles,Name&returnZ=true&maxAllowableOffset=0.00005';

const SPACING = 0.1;
const MAX_JOIN_FT = 500;      // passages meet within this, or the build stops
const MAX_JUNCTION_FT = 50;
const ALTERNATES = { '11e': '11', '33': '32' };
const REGIONS = [
  { id: 'south', name: 'Southern Arizona', last: 13 },
  { id: 'central', name: 'Central Arizona', last: 26 },
  { id: 'north', name: 'Northern Arizona', last: 43 },
];

const RAD = Math.PI / 180;
function miles(a, b) {
  const h = Math.sin((b[1] - a[1]) * RAD / 2) ** 2
    + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin((b[0] - a[0]) * RAD / 2) ** 2;
  return 2 * 3958.8 * Math.asin(Math.sqrt(h));
}
const r = (x, n) => Math.round(x * 10 ** n) / 10 ** n;
const same = (a, b) => a[0] === b[0] && a[1] === b[1];

// Cumulative miles along a line.
function measure(line) {
  const at = [0];
  for (let i = 1; i < line.length; i++) at.push(at[i - 1] + miles(line[i - 1], line[i]));
  return at;
}

// The point at `mile` along a measured line, Z included.
function pointAt(line, at, mile) {
  let lo = 0, hi = at.length - 1;
  while (hi - lo > 1) { const m = (lo + hi) >> 1; if (at[m] <= mile) lo = m; else hi = m; }
  const t = at[hi] === at[lo] ? 0 : Math.min(1, Math.max(0, (mile - at[lo]) / (at[hi] - at[lo])));
  return [0, 1, 2].map(k => line[lo][k] + (line[hi][k] - line[lo][k]) * t);
}

// Where along a line `c` falls, measured to the line and not to its vertices.
function project(line, at, c) {
  const kx = Math.cos(c[1] * RAD);
  let best = { ft: Infinity };
  for (let i = 1; i < line.length; i++) {
    const a = line[i - 1], b = line[i];
    const dx = (b[0] - a[0]) * kx, dy = b[1] - a[1];
    const px = (c[0] - a[0]) * kx, py = c[1] - a[1];
    const L = dx * dx + dy * dy;
    const t = L ? Math.min(1, Math.max(0, (px * dx + py * dy) / L)) : 0;
    const ft = miles(c, [a[0] + (b[0] - a[0]) * t, a[1] + dy * t]) * 5280;
    if (ft < best.ft) best = { ft, mile: at[i - 1] + (at[i] - at[i - 1]) * t };
  }
  return best;
}

// One point every SPACING, plus the extra miles asked for. Miles are rounded
// for the file; the coordinates are taken at the exact mile.
function sample(line, at, routeId, extra) {
  const end = at[at.length - 1];
  const want = new Map();
  for (let i = 0; i * SPACING < end; i++) want.set(r(i * SPACING, 2), i * SPACING);
  for (const m of [...extra, end]) want.set(r(m, 2), m);
  return [...want].sort((a, b) => a[0] - b[0]).map(([mile, exact]) => {
    const [lon, lat, z] = pointAt(line, at, exact);
    return { lat: r(lat, 6), lon: r(lon, 6), mile, route_id: routeId, trail_elev: Math.round(z), state: 'AZ' };
  });
}

async function load() {
  const i = process.argv.indexOf('--from');
  if (i > 0) return JSON.parse(fs.readFileSync(process.argv[i + 1], 'utf8'));
  const res = await fetch(URL_);
  if (!res.ok) throw new Error('fetch failed: ' + res.status);
  return res.json();
}

async function main() {
  const src = await load();
  if (src.features?.length !== 44) throw new Error(`expected 44 passages, got ${src.features?.length}`);

  const passages = src.features.map(f => {
    const parts = f.geometry.type === 'MultiLineString' ? f.geometry.coordinates : [f.geometry.coordinates];
    const line = [];
    for (const part of parts) for (const c of part) {
      if (c.length < 3) throw new Error('no elevation in the source');
      const prev = line[line.length - 1];
      if (prev && same(prev, c)) continue;
      if (prev && c === part[0] && miles(prev, c) * 5280 > MAX_JUNCTION_FT) throw new Error('broken passage ' + f.properties.Passage);
      line.push(c);
    }
    const key = String(f.properties.Passage);
    const num = key.replace(/^0/, '');
    return { key, num, id: 'p' + key, n: parseInt(num, 10), official: f.properties.Miles,
      name: `Passage ${num} — ${f.properties.Name.replace(/ - /g, ' – ')}`, line, altOf: ALTERNATES[num] };
  }).sort((a, b) => a.n - b.n || a.key.length - b.key.length);
  const spine = passages.filter(p => !p.altOf), alts = passages.filter(p => p.altOf);
  if (spine.length !== 42 || alts.length !== 2) throw new Error('unexpected passage numbering');

  // --- spine: passages end to end ------------------------------------------
  const line = [];
  for (const p of spine) {
    const prev = line[line.length - 1];
    const gap = prev ? miles(prev, p.line[0]) * 5280 : 0;
    if (gap > MAX_JOIN_FT) throw new Error(`Passage ${p.num} starts ${gap.toFixed(0)}ft from the end of the one before`);
    if (gap > 5) console.log(`   join into Passage ${p.num}: ${gap.toFixed(0)}ft`);
    for (const c of p.line) if (!line.length || !same(line[line.length - 1], c)) line.push(c);
    p.endIdx = line.length - 1;
  }
  const at = measure(line);
  const total = at[at.length - 1];
  let from = 0;
  console.log('   passage      ATA   measured');
  for (const p of spine) {
    p.lo = from; p.hi = from = at[p.endIdx];
    const d = p.hi - p.lo;
    console.log(`   ${p.num.padStart(3)}      ${p.official.toFixed(1).padStart(6)}  ${d.toFixed(2).padStart(6)}`
      + (Math.abs(d - p.official) > 1 ? '   <- differ' : ''));
  }

  // --- alternates ------------------------------------------------------------
  for (const a of alts) {
    a.at = measure(a.line);
    a.miles = a.at[a.at.length - 1];
    a.leave = project(line, at, a.line[0]);
    a.rejoin = project(line, at, a.line[a.line.length - 1]);
    for (const j of [a.leave, a.rejoin]) {
      if (j.ft > MAX_JUNCTION_FT) throw new Error(`Passage ${a.num} misses the spine by ${j.ft.toFixed(0)}ft`);
    }
    console.log(`   alternate ${a.num}: ${a.miles.toFixed(2)}mi (ATA ${a.official}), spine mile `
      + `${a.leave.mile.toFixed(2)} (${a.leave.ft.toFixed(0)}ft) to ${a.rejoin.mile.toFixed(2)} (${a.rejoin.ft.toFixed(0)}ft)`);
  }

  // --- files -------------------------------------------------------------------
  const points = [
    ...sample(line, at, 'main', [...spine.map(p => p.hi), ...alts.flatMap(a => [a.leave.mile, a.rejoin.mile])]),
    ...alts.flatMap(a => sample(a.line, a.at, a.id, [])),
  ];
  const region = p => REGIONS.find(x => p.n <= x.last);
  const regions = REGIONS.map(x => {
    const mine = spine.filter(p => region(p) === x);
    const lo = r(mine[0].lo, 2), hi = r(mine[mine.length - 1].hi, 2);
    return { id: x.id, name: x.name, state: 'AZ', route_id: 'main',
      mile_start: lo, mile_end: hi, miles: r(hi - lo, 2), sections: mine.length };
  });
  const sections = spine.map(p => ({ id: p.id, name: p.name, region_id: region(p).id, route_id: 'main',
    mile_start: r(p.lo, 2), mile_end: r(p.hi, 2), miles: r(p.hi - p.lo, 2), official_miles: p.official }));

  const meta = {
    trail: {
      name: 'Arizona National Scenic Trail',
      spine_miles: r(total, 2),
      official_miles: 800,
      point_spacing_miles: SPACING,
      termini: { south: 'Mexico border, AZ', north: 'Utah border, AZ' },
      source: 'Arizona Trail Association, Arizona National Scenic Trail Polyline (FeatureServer layer 3)',
      built: new Date().toLocaleDateString('en-CA'),
      schema: 'canonical-7',
    },
    regions,
    sections,
    routes: [
      { id: 'main', name: 'Main route', kind: 'spine', alt_of: null, junction_mile: null, junction_sec_mile: null,
        hikeable: true, miles: r(total, 2) },
      ...alts.map(a => ({ id: a.id, name: a.name, kind: 'alternate', alt_of: 'main',
        junction_mile: r(a.leave.mile, 2), rejoin_mile: r(a.rejoin.mile, 2), junction_sec_mile: null,
        hikeable: true, miles: r(a.miles, 2), official_miles: a.official,
        region_from: 'route', region_id: region(a).id, section_id: a.id, section_name: a.name, sec_mile_from: 'route' })),
    ],
    hydrate: {
      id: { prefix: 'azt', token_by: 'route', from: 'mile', scale: 100, width: 5 },
      sec_mile_from: 'section', sec_mile_decimals: 2, region_from: 'section', boundary: 'next',
      emit: { route_kind: true, alt_of: true, junction_mile: true, junction_sec_mile: false },
    },
    notes: {
      schema: 'points.json carries lat, lon, mile, route_id, trail_elev and state. Everything else is rebuilt at load by js/hydrate-points.js.',
      mile_axis: 'Measured along the official line, not stretched to the published ~800. The two alternates carry their own miles from 0 and are not in the total.',
    },
  };

  const geojson = {
    type: 'FeatureCollection',
    features: passages.map(p => ({
      type: 'Feature',
      properties: {
        passage: p.key, miles: p.official, section_id: p.id, section_name: p.name,
        region_id: region(p).id, route_id: p.altOf ? p.id : 'main',
        route_kind: p.altOf ? 'alternate' : 'spine', ...(p.altOf ? { alt_of: 'main' } : {}),
      },
      geometry: { type: 'LineString', coordinates: p.line.map(c => [r(c[0], 6), r(c[1], 6)]) },
    })),
  };

  // --- checks, before anything is written ------------------------------------
  const full = hydratePoints(points, meta);
  const ids = new Set(full.map(p => p.id));
  if (ids.size !== full.length) throw new Error('duplicate point ids');
  for (const p of passages) {
    const mine = full.filter(x => x.section_id === p.id);
    const l = p.line, m = measure(l);
    const off = Math.max(...mine.map(x => project(l, m, [x.lon, x.lat]).ft));
    // The point shared with the next passage may stand on the join between them.
    if (!mine.length || off > MAX_JOIN_FT) throw new Error(`Passage ${p.num}: a point lies ${off.toFixed(0)}ft off its own line`);
  }
  for (let i = 1; i < points.length; i++) {
    const a = points[i - 1], b = points[i];
    if (a.route_id !== b.route_id) continue;
    if (!(b.mile > a.mile)) throw new Error('miles do not increase at ' + b.mile);
    if (miles([a.lon, a.lat], [b.lon, b.lat]) > b.mile - a.mile + 0.011) throw new Error('points too far apart at ' + b.mile);
  }

  fs.writeFileSync(path.join(OUT, 'points.json'), JSON.stringify(points));
  fs.writeFileSync(path.join(OUT, 'trail.geojson'), JSON.stringify(geojson));
  fs.writeFileSync(path.join(OUT, 'azt_meta.json'), JSON.stringify(meta, null, 2));
  console.log(`   spine ${total.toFixed(2)}mi, ${points.length} points`);
}

main().catch(e => { console.error(e.message); process.exit(1); });
