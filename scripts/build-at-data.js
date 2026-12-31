#!/usr/bin/env node
/**
 * build-at-data.js - Appalachian Trail, rebuilt from the NPS/ATC official centerline.
 *
 * Writes the canonical files directly (no slim-trail.js pass needed):
 *   public/trails/appalachian-trail/data/points.json   minified, 7-field records
 *   public/trails/appalachian-trail/data/trail.geojson minified, one LineString
 *   public/trails/appalachian-trail/data/at_meta.json  pretty, regions + hydrate block
 *
 * Sources
 *   Geometry   NPS APPA / ATC "Appalachian National Scenic Trail - Official
 *              Centerline", ANST_Centerline/FeatureServer/0. Every feature is
 *              Status "Official A.T. Route"; the parts meet end to end, so the
 *              route is assembled by exact endpoint chaining from Springer.
 *   States     US Census TIGERweb State_County layer 0.
 *   Elevation  USGS 3DEP (3DEPElevation ImageServer getSamples, 400 points a
 *              request; EPQS as fallback), cached by coordinate so a re-run
 *              with unchanged geometry needs no network for elevation.
 *
 * The mile axis is MEASURED along the centerline (haversine over every vertex)
 * and never scaled to ATC's published total. Scaling a line to an official
 * figure misplaces every intermediate mile (that is how the PCT drifted 7mi).
 * OFFICIAL_MILES is printed beside the measured total so the difference stays
 * visible; it is not used to compute anything.
 *
 * Regions are the drop-down "states". They tile the axis in trail order:
 *   - NC-TN is one region from the first to the last NC/TN border crossing
 *     (Doe Knob to Doll Flats): the trail weaves along that line for ~210mi.
 *   - The two Virginia/West Virginia border runs are assigned whole, by the
 *     user's decision (2026-12-29): Peters Mountain to VA, Bluemont to Harpers
 *     Ferry to WV.
 *   - Any other excursion into a neighbouring state shorter than ABSORB_MI
 *     (Bly Gap GA/NC, NJ/NY near Greenwood Lake, CT/NY near Schaghticoke)
 *     takes the state the trail is already in.
 * A point's `state` IS its region id, so every app's state drop-down shows
 * the regions. There are no sections (section_id/name stay null, sec_mile is
 * region-local), as on the NCT and PNT.
 *
 * Run:  node scripts/build-at-data.js            (uses caches where present)
 *       node scripts/build-at-data.js --refetch  (re-download the centerline)
 *       node scripts/build-at-data.js --dry      (stages 1-5 only; writes nothing)
 *
 * Replaces the 2026-04 PASDA build, whose 5-mile anchor mapping scrambled the
 * axis between miles ~270 and ~1990 (see CLAUDE.md, Appalachian notes).
 */
'use strict';

const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- config

const DATA_DIR = path.join(__dirname, '..', 'public', 'trails', 'appalachian-trail', 'data');
const CACHE = path.join(__dirname, 'cache');
const SRC_CACHE = path.join(CACHE, 'at_anst_centerline.json');
const STATES_CACHE = path.join(CACHE, 'census_states_at.geojson');
const ELEV_CACHE = path.join(CACHE, 'at_elevations_3dep.json');

const SRC_URL = 'https://services1.arcgis.com/fBc8EJBxQRMcHlei/ArcGIS/rest/services/ANST_Centerline/FeatureServer/0';
const TIGER_URL = 'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/0';

const SPACING = 0.1;           // miles between points
const MILE_DP = 1;             // mile decimals; the terminal point keeps 2
const ELEVATION = 'required';  // every point carries trail_elev (see build-pht-data.js)
const JOIN_MAX_FT = 50;        // largest endpoint gap the chainer may step across
const ZONE_GAP_MI = 3;         // crossings of one border closer than this are one zone
const ABSORB_MI = 3;           // shorter one-state runs take the surrounding state
const SIMPLIFY_M = 5;          // Douglas-Peucker tolerance for the drawn line
const OFFICIAL_MILES = 2197.9; // ATC, 2026 official length - reported, never fitted

const SPRINGER = [-84.19385, 34.62665];  // [lon, lat]
const KATAHDIN = [-68.92130, 45.90440];  // Baxter Peak

const STATES = ['GA', 'NC', 'TN', 'VA', 'WV', 'MD', 'PA', 'NJ', 'NY', 'CT', 'MA', 'VT', 'NH', 'ME'];

// Border zones that are assigned whole. `pair` is the two states sorted.
// `lat` picks one of several zones on the same pair. Everything not listed
// here is resolved by ABSORB_MI.
const BORDER_ZONES = [
  { pair: 'NC/TN', assign: 'NC-TN', label: 'Doe Knob to Doll Flats' },
  { pair: 'VA/WV', latMax: 38, assign: 'VA', label: 'Peters Mountain' },
  { pair: 'VA/WV', latMin: 38, assign: 'WV', label: 'Bluemont to Harpers Ferry' },
];

const REGION_NAMES = {
  GA: 'Georgia', NC: 'North Carolina', 'NC-TN': 'North Carolina / Tennessee',
  TN: 'Tennessee', VA: 'Virginia', WV: 'West Virginia', MD: 'Maryland',
  PA: 'Pennsylvania', NJ: 'New Jersey', NY: 'New York', CT: 'Connecticut',
  MA: 'Massachusetts', VT: 'Vermont', NH: 'New Hampshire', ME: 'Maine',
};

// Reference elevations (ft) for a sanity check of the 3DEP lookups.
const SUMMITS = [
  ['Springer Mountain', 34.6266, -84.1938, 3782],
  ['Clingmans Dome', 35.5628, -83.4985, 6643],
  ['Mount Greylock', 42.6375, -73.1661, 3491],
  ['Mount Washington', 44.2706, -71.3033, 6288],
  ['Katahdin (Baxter Peak)', 45.9044, -68.9213, 5268],
];

// ---------------------------------------------------------------- geometry

const R_MI = 3958.8;
const RAD = Math.PI / 180;
const FT = 5280;

function hav(a, b) { // [lon, lat]
  const x = Math.sin((b[1] - a[1]) * RAD / 2) ** 2
    + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin((b[0] - a[0]) * RAD / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.sqrt(x));
}

// Douglas-Peucker on a local equirectangular projection, tolerance in metres.
function simplify(coords, tolM) {
  const lat0 = coords[Math.floor(coords.length / 2)][1] * RAD;
  const M = 6371008.8 * RAD;
  const xy = coords.map(([x, y]) => [x * M * Math.cos(lat0), y * M]);
  const keep = new Uint8Array(coords.length);
  keep[0] = keep[coords.length - 1] = 1;
  const stack = [[0, coords.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = xy[a], [bx, by] = xy[b];
    const dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    let worst = -1, wi = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = xy[i];
      let t = L2 ? ((px - ax) * dx + (py - ay) * dy) / L2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = ax + t * dx - px, ey = ay + t * dy - py;
      const d = ex * ex + ey * ey;
      if (d > worst) { worst = d; wi = i; }
    }
    if (wi >= 0 && worst > tolM * tolM) { keep[wi] = 1; stack.push([a, wi], [wi, b]); }
  }
  return coords.filter((_, i) => keep[i]);
}

// Perpendicular distance (mi) from p to the nearest segment of a line, using a
// grid over segment bounding boxes so 20k queries over 100k segments is quick.
function lineIndex(coords) {
  const cell = 0.01, grid = new Map();
  const key = (x, y) => x + ',' + y;
  for (let i = 1; i < coords.length; i++) {
    const [ax, ay] = coords[i - 1], [bx, by] = coords[i];
    for (let gx = Math.floor(Math.min(ax, bx) / cell); gx <= Math.floor(Math.max(ax, bx) / cell); gx++) {
      for (let gy = Math.floor(Math.min(ay, by) / cell); gy <= Math.floor(Math.max(ay, by) / cell); gy++) {
        const k = key(gx, gy);
        if (!grid.has(k)) grid.set(k, []);
        grid.get(k).push(i);
      }
    }
  }
  return function dist(p) {
    const gx = Math.floor(p[0] / cell), gy = Math.floor(p[1] / cell);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) {
      for (const i of grid.get(key(gx + dx, gy + dy)) || []) {
        const a = coords[i - 1], b = coords[i];
        const k = Math.cos(p[1] * RAD);
        const ax = (a[0] - p[0]) * k, ay = a[1] - p[1], bx = (b[0] - p[0]) * k, by = b[1] - p[1];
        const vx = bx - ax, vy = by - ay, L2 = vx * vx + vy * vy;
        let t = L2 ? -(ax * vx + ay * vy) / L2 : 0;
        t = Math.max(0, Math.min(1, t));
        const ex = ax + t * vx, ey = ay + t * vy;
        const d = Math.sqrt(ex * ex + ey * ey) * RAD * R_MI;
        if (d < best) best = d;
      }
    }
    return best;
  };
}

// ---------------------------------------------------------------- states

function makeStateLookup(fc) {
  const polys = fc.features.map(f => {
    const rings = f.geometry.type === 'Polygon' ? f.geometry.coordinates : f.geometry.coordinates.flat();
    const b = [180, 90, -180, -90];
    for (const r of rings) for (const [x, y] of r) {
      b[0] = Math.min(b[0], x); b[1] = Math.min(b[1], y);
      b[2] = Math.max(b[2], x); b[3] = Math.max(b[3], y);
    }
    return { s: f.properties.STUSAB, rings, b };
  });
  const inRing = (x, y, r) => {
    let c = false;
    for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
      const [xi, yi] = r[i], [xj, yj] = r[j];
      if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  return function stateOf([x, y]) {
    for (const p of polys) {
      if (x < p.b[0] || x > p.b[2] || y < p.b[1] || y > p.b[3]) continue;
      let c = false;
      for (const r of p.rings) if (inRing(x, y, r)) c = !c;
      if (c) return p.s;
    }
    return null;
  };
}

// ---------------------------------------------------------------- network

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function getJson(url, tries = 5) {
  for (let a = 1; ; a++) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const j = await res.json();
      if (j.error) throw new Error(JSON.stringify(j.error));
      return j;
    } catch (e) {
      if (a >= tries) throw new Error(`${url.slice(0, 120)}: ${e.message}`);
      await sleep(2000 * a);
    }
  }
}

async function fetchCenterline() {
  const feats = [];
  for (let off = 0; ; off += 1000) {
    const u = `${SRC_URL}/query?where=1%3D1&outFields=OBJECTID,Region,Trail_Club,Status,Length_Ft,Version,Edit_Date`
      + `&outSR=4326&geometryPrecision=6&orderByFields=OBJECTID&resultOffset=${off}&resultRecordCount=1000&f=geojson`;
    const j = await getJson(u);
    feats.push(...j.features);
    if (j.features.length < 1000) break;
  }
  return { type: 'FeatureCollection', fetched: new Date().toISOString(), source: SRC_URL, features: feats };
}

async function fetchStates() {
  const where = encodeURIComponent(`STUSAB IN (${STATES.map(s => `'${s}'`).join(',')})`);
  return getJson(`${TIGER_URL}/query?where=${where}&outFields=STUSAB&outSR=4326&geometryPrecision=6&f=geojson`);
}

// 3DEP via the ImageServer's getSamples, many points per request. Same rasters
// and values as the per-point EPQS service (Springer: 1151.342m here, 3777.37ft
// there; both rasterId 86308), which answers one point in 2-13s and would take
// ~5 hours for this trail. Returns feet keyed by input index; a point the
// server returns no value for falls back to EPQS.
const SAMPLES_URL = 'https://elevation.nationalmap.gov/arcgis/rest/services/3DEPElevation/ImageServer/getSamples';
async function elevationBatch(lonlats) {
  const body = new URLSearchParams({
    geometry: JSON.stringify({ points: lonlats, spatialReference: { wkid: 4326 } }),
    geometryType: 'esriGeometryMultipoint', returnFirstValueOnly: 'true',
    interpolation: 'RSP_BilinearInterpolation', f: 'json',
  });
  for (let a = 1; ; a++) {
    try {
      const res = await fetch(SAMPLES_URL, { method: 'POST', body, signal: AbortSignal.timeout(120000) });
      const j = await res.json();
      if (j.error || !j.samples) throw new Error(JSON.stringify(j.error || j).slice(0, 200));
      const out = new Array(lonlats.length).fill(null);
      for (const smp of j.samples) {
        const v = Number(smp.value);
        if (Number.isFinite(v) && v > -1000) out[smp.locationId] = Math.round(v * 3.28084);
      }
      return out;
    } catch (e) {
      if (a >= 5) throw new Error('getSamples: ' + e.message);
      await sleep(3000 * a);
    }
  }
}

async function elevationEpqs(lat, lon) {
  const u = `https://epqs.nationalmap.gov/v1/json?x=${lon}&y=${lat}&wkid=4326&units=Feet&includeDate=false`;
  const j = await getJson(u, 6);
  const v = Number(j.value);
  if (!Number.isFinite(v) || v < -1000) throw new Error(`no 3DEP value at ${lat},${lon}: ${j.value}`);
  return Math.round(v);
}

async function cached(file, fn, refetch) {
  if (!refetch && fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
  const v = await fn();
  fs.writeFileSync(file, JSON.stringify(v));
  return v;
}

// ---------------------------------------------------------------- build

async function main() {
  const refetch = process.argv.includes('--refetch');
  const dry = process.argv.includes('--dry');   // stop before elevation and writing
  const fail = [];
  const r2 = x => Math.round(x * 100) / 100;

  // ---- Stage 1: source -------------------------------------------------
  console.log('Stage 1: source');
  const src = await cached(SRC_CACHE, fetchCenterline, refetch);
  const statusSet = new Set(src.features.map(f => f.properties.Status));
  const lastEdit = Math.max(...src.features.map(f => f.properties.Edit_Date || 0));
  console.log(`  ${src.features.length} features, fetched ${src.fetched}, statuses ${[...statusSet].join(' | ')}`);
  console.log(`  newest feature edit ${new Date(lastEdit).toISOString().slice(0, 10)}`);
  if (statusSet.size !== 1 || !statusSet.has('Official A.T. Route')) fail.push('unexpected Status values: ' + [...statusSet]);

  const paths = [];
  for (const f of src.features) {
    const g = f.geometry;
    const ls = g.type === 'LineString' ? [g.coordinates] : g.coordinates;
    for (const c of ls) {
      let len = 0;
      for (let i = 1; i < c.length; i++) len += hav(c[i - 1], c[i]);
      paths.push({ oid: f.properties.OBJECTID, c, len });
    }
  }

  // ---- Stage 2: chain --------------------------------------------------
  // The parts meet end to end (all but 8 joins are exact; the largest is
  // 12ft), so the route is a walk from Springer that always steps to the
  // nearest unused endpoint. A step over JOIN_MAX_FT stops the build rather
  // than drawing a straight line across a gap.
  console.log('Stage 2: chain from Springer');
  let start = null;
  for (const p of paths) for (const end of [0, 1]) {
    const d = hav(end ? p.c[p.c.length - 1] : p.c[0], SPRINGER);
    if (!start || d < start.d) start = { p, end, d };
  }
  const line = [];
  const used = new Set();
  const take = (p, rev) => {
    const c = rev ? [...p.c].reverse() : p.c;
    for (let i = line.length ? 1 : 0; i < c.length; i++) line.push(c[i]);
    used.add(p);
  };
  take(start.p, start.end === 1);
  const joins = [];
  for (;;) {
    const tail = line[line.length - 1];
    let best = null;
    for (const p of paths) {
      if (used.has(p)) continue;
      const d0 = hav(tail, p.c[0]), d1 = hav(tail, p.c[p.c.length - 1]);
      const d = Math.min(d0, d1);
      if (!best || d < best.d) best = { p, d, rev: d1 < d0 };
    }
    if (!best || best.d * FT > JOIN_MAX_FT) break;
    if (best.d * FT > 1) joins.push({ ft: best.d * FT, oid: best.p.oid, at: tail });
    // A join of a few feet is real tread the parts do not quite share: step
    // across it (the first vertex of the next part is kept, so it is measured).
    if (best.d * FT > 0.01) line.push(best.rev ? best.p.c[best.p.c.length - 1] : best.p.c[0]);
    take(best.p, best.rev);
  }
  const leftover = paths.filter(p => !used.has(p));
  const leftMi = leftover.reduce((s, p) => s + p.len, 0);
  console.log(`  start ${(start.d * FT).toFixed(0)}ft from Springer; ${used.size}/${paths.length} parts chained`);
  console.log(`  joins over 1ft: ${joins.map(j => `${j.ft.toFixed(1)}ft (OID ${j.oid})`).join(', ') || 'none'}`);
  console.log(`  unused parts: ${leftover.map(p => `OID ${p.oid} ${(p.len * FT).toFixed(0)}ft`).join(', ') || 'none'}`);
  if (leftMi > 0.01) fail.push(`unused parts total ${leftMi.toFixed(3)}mi`);
  const endD = hav(line[line.length - 1], KATAHDIN);
  console.log(`  end ${(endD * FT).toFixed(0)}ft from Baxter Peak`);
  if (endD > 0.1) fail.push(`chain ends ${endD.toFixed(2)}mi from Katahdin`);

  // ---- Stage 3: measure ------------------------------------------------
  console.log('Stage 3: measure');
  const cum = new Float64Array(line.length);
  for (let i = 1; i < line.length; i++) cum[i] = cum[i - 1] + hav(line[i - 1], line[i]);
  const total = cum[line.length - 1];
  const attrMi = src.features.reduce((s, f) => s + (f.properties.Length_Ft || 0), 0) / FT;
  const partMi = paths.reduce((s, p) => s + p.len, 0);
  console.log(`  measured axis       ${total.toFixed(2)}mi`);
  console.log(`  sum of part lengths ${partMi.toFixed(2)}mi (difference = join steps + unused parts)`);
  console.log(`  sum of Length_Ft    ${attrMi.toFixed(2)}mi (stale on some re-routed features)`);
  console.log(`  ATC 2026 official   ${OFFICIAL_MILES.toFixed(2)}mi (${(total - OFFICIAL_MILES).toFixed(2)}, ${((total / OFFICIAL_MILES - 1) * 100).toFixed(2)}%) - not fitted`);

  const at = (m) => { // position at axis mile m
    let lo = 0, hi = line.length - 1;
    while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= m) lo = mid; else hi = mid; }
    const seg = cum[hi] - cum[lo];
    const t = seg > 0 ? (m - cum[lo]) / seg : 0;
    return [line[lo][0] + t * (line[hi][0] - line[lo][0]), line[lo][1] + t * (line[hi][1] - line[lo][1])];
  };

  // ---- Stage 4: border zones --------------------------------------------
  console.log('Stage 4: states and border zones');
  const states = await cached(STATES_CACHE, fetchStates, false);
  const stateOf = makeStateLookup(states);
  const dense = [];
  for (let m = 0; m <= total; m += 0.01) { const p = at(m); dense.push({ m, s: stateOf(p), p }); }
  const unknown = dense.filter(d => !d.s).length;
  if (unknown) fail.push(`${unknown} dense samples fall in no state polygon`);
  const crossings = [];
  for (let i = 1; i < dense.length; i++) {
    if (dense[i].s && dense[i - 1].s && dense[i].s !== dense[i - 1].s) {
      crossings.push({ m: dense[i].m, pair: [dense[i - 1].s, dense[i].s].sort().join('/'), p: dense[i].p });
    }
  }
  const zones = [];
  for (const c of crossings) {
    const z = zones.find(z => z.pair === c.pair && c.m - z.e < ZONE_GAP_MI);
    if (z) { z.e = c.m; z.n++; } else zones.push({ pair: c.pair, b: c.m, e: c.m, n: 1, lat: c.p[1] });
  }
  // The NC/TN zones are one region from the first crossing to the last.
  const ncTn = zones.filter(z => z.pair === 'NC/TN');
  const assigned = [];
  for (const rule of BORDER_ZONES) {
    const hits = (rule.pair === 'NC/TN' ? ncTn : zones.filter(z => z.pair === rule.pair
      && (rule.latMax === undefined || z.lat < rule.latMax) && (rule.latMin === undefined || z.lat >= rule.latMin)));
    if (!hits.length) { fail.push(`border zone not found: ${rule.label}`); continue; }
    const b = Math.min(...hits.map(z => z.b)), e = Math.max(...hits.map(z => z.e));
    const n = hits.reduce((s, z) => s + z.n, 0);
    assigned.push({ ...rule, b, e, n });
    console.log(`  ${rule.pair} ${rule.label}: mile ${b.toFixed(1)}-${e.toFixed(1)} (${(e - b).toFixed(1)}mi, ${n} crossings) -> ${rule.assign}`);
  }
  for (const z of zones) {
    if (assigned.some(a => a.pair === z.pair && z.b >= a.b - 1e-9 && z.e <= a.e + 1e-9)) continue;
    console.log(`  ${z.pair} at mile ${z.b.toFixed(1)}${z.e > z.b ? '-' + z.e.toFixed(1) : ''}: ${z.n} crossing${z.n > 1 ? 's' : ''}${z.n > 1 ? ' (weave, absorbed)' : ''}`);
  }

  // ---- Stage 5: points and regions --------------------------------------
  console.log('Stage 5: points');
  const miles = [];
  const n = Math.floor(total / SPACING + 1e-9);
  for (let k = 0; k <= n; k++) miles.push(Math.round(k * SPACING * 10 ** MILE_DP) / 10 ** MILE_DP);
  if (total - miles[miles.length - 1] > 0.005) miles.push(r2(total));
  const pts = miles.map(m => { const p = at(m); return { m, p, ground: stateOf(p) }; });

  // Ground state, then whole-zone assignments, then absorb short runs.
  for (const q of pts) {
    const z = assigned.find(a => q.m >= a.b - 0.05 && q.m <= a.e + 0.05);
    q.state = z ? z.assign : q.ground;
  }
  const runsOf = () => {
    const runs = [];
    pts.forEach((q, i) => {
      const l = runs[runs.length - 1];
      if (l && l.s === q.state) l.j = i; else runs.push({ s: q.state, i, j: i });
    });
    return runs;
  };
  const absorbed = [];
  for (let changed = true; changed;) {
    changed = false;
    const runs = runsOf();
    for (let r = 1; r < runs.length; r++) {
      const run = runs[r];
      const len = pts[run.j].m - pts[run.i].m;
      // The last run may be short only if it is the trail's own end state.
      if (len < ABSORB_MI && r < runs.length - 1) {
        absorbed.push(`${run.s} ${pts[run.i].m}-${pts[run.j].m} -> ${runs[r - 1].s}`);
        for (let i = run.i; i <= run.j; i++) pts[i].state = runs[r - 1].s;
        changed = true;
        break;
      }
    }
  }
  console.log(`  ${pts.length} points, last at mile ${pts[pts.length - 1].m}`);
  console.log(`  absorbed: ${absorbed.join('; ') || 'none'}`);
  const regions = runsOf().map(r => ({
    id: r.s, name: REGION_NAMES[r.s] || r.s, state: r.s, route_id: 'main',
    mile_start: pts[r.i].m, mile_end: pts[r.j].m,
    miles: r2(pts[r.j].m - pts[r.i].m), sections: 0,
  }));
  const ids = regions.map(r => r.id);
  if (new Set(ids).size !== ids.length) fail.push('a region appears twice: ' + ids.join(' '));
  const groundDiff = pts.filter(q => q.state !== q.ground && !(q.state === 'NC-TN' && /^(NC|TN)$/.test(q.ground))).length;
  console.log(`  regions: ${regions.map(r => `${r.id} ${r.mile_start}-${r.mile_end}`).join(', ')}`);
  console.log(`  points whose region is not their ground state (outside NC-TN): ${groundDiff}`);

  // ---- Stage 6: elevation ----------------------------------------------
  if (dry) { console.log('--dry: stopping before elevation'); return; }
  console.log('Stage 6: elevation (USGS 3DEP getSamples)');
  const ek = q => q.p[1].toFixed(6) + ',' + q.p[0].toFixed(6);
  const elev = fs.existsSync(ELEV_CACHE) ? JSON.parse(fs.readFileSync(ELEV_CACHE, 'utf8')) : {};
  const todo = pts.filter(q => elev[ek(q)] === undefined);
  console.log(`  ${pts.length - todo.length} cached, ${todo.length} to fetch`);
  const save = () => fs.writeFileSync(ELEV_CACHE, JSON.stringify(elev));
  const BATCH = 400;
  const batches = [];
  for (let i = 0; i < todo.length; i += BATCH) batches.push(todo.slice(i, i + BATCH));
  let next = 0, done = 0, fallback = 0;
  await Promise.all(Array.from({ length: 4 }, async () => {
    while (next < batches.length) {
      const batch = batches[next++];
      const vals = await elevationBatch(batch.map(q => [+q.p[0].toFixed(6), +q.p[1].toFixed(6)]));
      for (let i = 0; i < batch.length; i++) {
        let v = vals[i];
        if (v === null) { v = await elevationEpqs(batch[i].p[1].toFixed(6), batch[i].p[0].toFixed(6)); fallback++; }
        elev[ek(batch[i])] = v;
      }
      done += batch.length;
      console.log(`    ${done}/${todo.length}`);
      save();
    }
  }));
  if (fallback) console.log(`  ${fallback} point(s) fell back to EPQS`);
  if (todo.length) save();
  for (const q of pts) q.elev = elev[ek(q)];

  // ---- Stage 7: checks -------------------------------------------------
  console.log('Stage 7: checks');
  const slim = pts.map(q => {
    const o = { lat: +q.p[1].toFixed(6), lon: +q.p[0].toFixed(6), mile: q.m, route_id: 'main' };
    if (ELEVATION === 'required') o.trail_elev = q.elev;
    o.state = q.state;
    return o;
  });
  for (let i = 1; i < slim.length; i++) if (!(slim[i].mile > slim[i - 1].mile)) { fail.push(`mile not increasing at ${i}`); break; }
  if (ELEVATION === 'required' && slim.some(p => !Number.isFinite(p.trail_elev))) fail.push('missing trail_elev');
  let gain = 0, loss = 0, maxStep = 0;
  for (let i = 1; i < slim.length; i++) {
    const d = slim[i].trail_elev - slim[i - 1].trail_elev;
    if (d > 0) gain += d; else loss -= d;
    let g = 0; g = hav([slim[i - 1].lon, slim[i - 1].lat], [slim[i].lon, slim[i].lat]);
    if (g > maxStep) maxStep = g;
  }
  console.log(`  elevation gain ${Math.round(gain)}ft, loss ${Math.round(loss)}ft (ATC quotes ~464,500ft of gain)`);
  console.log(`  largest ground step between consecutive points ${maxStep.toFixed(3)}mi (spacing ${SPACING})`);
  if (maxStep > SPACING * 1.01) fail.push(`ground step ${maxStep.toFixed(3)} exceeds spacing`);
  for (const [name, la, lo, ref] of SUMMITS) {
    let b = null, bd = Infinity;
    for (const p of slim) { const d = hav([lo, la], [p.lon, p.lat]); if (d < bd) { bd = d; b = p; } }
    console.log(`  ${name.padEnd(24)} mile ${String(b.mile).padStart(7)}  ${(bd * FT).toFixed(0).padStart(5)}ft away  3DEP ${b.trail_elev}ft (published ${ref})`);
  }

  const drawn = simplify(line, SIMPLIFY_M);
  const dist = lineIndex(drawn);
  let worst = 0;
  for (const p of slim) { const d = dist([p.lon, p.lat]); if (d > worst) worst = d; }
  console.log(`  drawn line ${drawn.length} vertices (from ${line.length}, ${SIMPLIFY_M}m tolerance); worst point offset ${(worst * FT).toFixed(1)}ft`);

  if (fail.length) { console.error('\nFAILED:\n  ' + fail.join('\n  ')); process.exit(1); }

  // ---- Stage 8: write --------------------------------------------------
  console.log('Stage 8: write');
  const geo = {
    type: 'FeatureCollection',
    features: [{
      type: 'Feature',
      properties: { name: 'Appalachian Trail', route_id: 'main', source: 'NPS APPA / ATC Official Centerline (ANST_Centerline)' },
      geometry: { type: 'LineString', coordinates: drawn.map(([x, y]) => [+x.toFixed(6), +y.toFixed(6)]) },
    }],
  };
  const totalR = r2(total);
  const meta = {
    trail: {
      name: 'Appalachian National Scenic Trail',
      total_miles: totalR,
      point_spacing_miles: SPACING,
      termini: { south: 'Springer Mountain, GA', north: 'Katahdin (Baxter Peak), ME' },
      source: {
        geometry: SRC_URL,
        states: TIGER_URL,
        elevation: 'USGS 3DEP, 3DEPElevation ImageServer getSamples (bilinear)',
        axis: 'measured along the official centerline; never scaled to the published total',
        official_miles: OFFICIAL_MILES,
        fetched: src.fetched.slice(0, 10),
        newest_feature_edit: new Date(lastEdit).toISOString().slice(0, 10),
      },
      built: new Date().toISOString().slice(0, 10),
      notes: {
        sections: 'No sections. section_id and section_name are held open as null; sec_mile is region-local.',
        regions: 'Regions are the state drop-down entries and tile the axis in trail order. A point\'s state field is its region id.',
        nc_tn: 'NC-TN runs from the first to the last NC/TN border crossing (Doe Knob to Doll Flats).',
        va_wv: 'The Peters Mountain border run is VA; the Bluemont to Harpers Ferry border run is WV (user decision 2026-12-29).',
        absorbed: `One-state excursions shorter than ${ABSORB_MI}mi take the state the trail is already in: ${absorbed.join('; ') || 'none'}.`,
        official_length: `Measured ${totalR}mi against ATC's ${OFFICIAL_MILES}mi. GPS centerlines smooth small-scale tread wiggle, so a measured line runs short; the axis is not stretched to close the gap.`,
      },
    },
    regions,
    sections: [],
    routes: [{
      id: 'main', name: null, kind: 'spine', alt_of: null,
      junction_mile: null, junction_sec_mile: null, hikeable: true, miles: totalR,
    }],
    hydrate: {
      id: { prefix: 'at', token_by: 'route', from: 'mile', scale: 1000, width: 7 },
      sec_mile_from: 'region',
      sec_mile_decimals: 1,
      region_from: 'state',
      emit: { route_kind: false, alt_of: false, junction_mile: false, junction_sec_mile: false },
    },
    notes: {
      schema: 'points.json carries only lat, lon, mile, route_id, trail_elev and state. id, sec_mile, region_id and region_name are rebuilt at load by hydrate-points.js from the tables in this file. Written directly by scripts/build-at-data.js.',
    },
  };
  fs.writeFileSync(path.join(DATA_DIR, 'points.json'), JSON.stringify(slim));
  fs.writeFileSync(path.join(DATA_DIR, 'trail.geojson'), JSON.stringify(geo));
  fs.writeFileSync(path.join(DATA_DIR, 'at_meta.json'), JSON.stringify(meta, null, 2) + '\n');
  for (const f of ['points.json', 'trail.geojson', 'at_meta.json']) {
    console.log(`  ${f} ${(fs.statSync(path.join(DATA_DIR, f)).size / 1e6).toFixed(2)}MB`);
  }
}

main().catch(e => { console.error(e); process.exit(1); });
