#!/usr/bin/env node
/**
 * build-coc-data.js  -  2026-12-13, Mile 0 settled 2026-12-26
 *
 * Builds the C&O Canal Towpath data files - the first "Other Trails" entry,
 * which is not a National Scenic Trail and has no TrailTemps counterpart.
 * Written straight to the canonical 7-field schema: there is no legacy layout
 * to migrate and no slim-trail.js pass.
 *
 * SOURCES (both NPS, same ArcGIS org as the PHT build)
 *
 *   Geometry   NCA_Trails_(Public_View) layer 0, UNITCODE 'CHOH', TRLNAME
 *              beginning "Towpath". NPS National Capital Region digitises the
 *              towpath ONE FEATURE PER MILEPOST INTERVAL ("Towpath, Milepost
 *              41-42 (41.00)"), ~95 ft between vertices, 184.45mi in all.
 *   Mile axis  POHE_Potomac_Heritage_Trail_Mile_Markers_View, TrailName
 *              'C&O Canal Towpath': the 185 physical mileposts, 0 at the Rock
 *              Creek tide lock in Georgetown to 184 at Cumberland. The NCR POI
 *              Mile Markers layer (layer 1) publishes the same 185 posts; the
 *              two agree within 80 ft and the build re-checks that every run.
 *
 * THE AXIS IS CALIBRATED TO THE POSTS, not measured. The towpath mile is the
 * one number every C&O guidebook, sign, campsite and NPS page uses, so a
 * logged hike from "mile 41 to mile 55" must come out as exactly that. Each
 * post is projected perpendicular onto the assembled line (the CDT lesson) and
 * the axis is piecewise linear between consecutive posts. Past post 184 the
 * axis continues at measured distance to the Cumberland terminus; NPS gives
 * the towpath as 184.5mi. The measured length is still printed every run, so
 * the difference between the posts and the geometry stays visible. This is
 * the PCT approach (PCTA mile markers), not the NCT/PNT one (measured axis,
 * no official markers).
 *
 * POINT SPACING 0.01mi (~53 ft) - five times finer than the PHT's 0.05. The
 * source carries a vertex every ~95 ft, so this is about as fine as the
 * geometry supports: finer sampling invents nothing (see the PHT header), but
 * stops paying for itself once it is under the source's own resolution. The
 * mile at each point is the towpath mile to two decimals, so a post sits
 * exactly on a point.
 *
 * ONE SPINE, NO ALTERNATES, NO SIDE ROUTES - for now. The NPS layer has no
 * Paw Paw Tunnel bypass to model. Billy Goat Trail A/B/C and other park
 * trails are real candidates for `side` routes later; they are not drawn.
 * route_id "main" throughout, route_type "trail" throughout.
 *
 * NO SECTIONS, ONE REGION spanning the whole towpath, so the hydrated
 * sec_mile equals the towpath mile. Nothing official subdivides the towpath
 * for hikers; inventing sections is the mistake the NCT notes warn against.
 *
 * Run: node scripts/build-coc-data.js
 *      (delete scripts/cache/coc_*.json to re-pull the source)
 */

'use strict';

const fs    = require('fs');
const path  = require('path');
const https = require('https');

const TRAIL_ID = 'co-canal-towpath';         // provisional slug - see the plan
const META_FILE = 'coc_meta.json';
const CACHE = path.join(__dirname, 'cache');
const DATA  = path.join(__dirname, '..', 'public', 'trails', TRAIL_ID, 'data');
const PHT_POINTS = path.join(__dirname, '..', 'public', 'trails', 'potomac-heritage-trail', 'data', 'points.json');
const SHARED_FILE = path.join(__dirname, '..', 'public', 'trails', 'shared-miles.json');
// A towpath sample farther than this from the PHT line is not counted as
// shared ground. See the Stage 8 offset distribution for why this value.
const SHARE_TOL_FT = 150;

const ORG = 'https://services1.arcgis.com/fBc8EJBxQRMcHlei/arcgis/rest/services';
const TRAILS_SVC = 'NCA_Trails_(Public_View)';
const TRAILS_FIELDS = 'OBJECTID,TRLNAME,TRLSURFACE,TRLSTATUS,TRLCLASS,TRLFEATTYPE,ISEXTANT,NATLTRAILNAME';
const POHE_MM_SVC = 'POHE_Potomac_Heritage_Trail_Mile_Markers_View';
const NCR_MM_SVC = 'NCR_POI_Mile_Markers';

const TRAIL_CACHE = path.join(CACHE, 'coc_nps_towpath.json');
const POSTS_CACHE = path.join(CACHE, 'coc_pohe_mileposts.json');
const NCR_POSTS_CACHE = path.join(CACHE, 'coc_ncr_mileposts.json');
const STATES_CACHE = path.join(CACHE, 'census_states_coc.geojson');

const SPACING = 0.01;          // miles between points
const MILE_DP = 2;             // mile decimals - must resolve SPACING exactly
const ELEVATION = 'none';      // see build-pht-data.js; no lookup stage here
const NODE_TOL_FT = 3;         // endpoints this close are one node
const TJ_TOL_FT = 3;           // an endpoint this close to another part's interior splits it
const OFFICIAL_MILES = 184.5;  // NPS's published towpath length, reported against, never fitted

// JOINS: tread NPS digitises under some name other than "Towpath", added
// before the node graph is built. Each names its feature by OBJECTID (the PHT
// lesson: a join names the piece it adds, never "the nearest ends"). Without
// them the towpath is six disconnected pieces. Found 2026-12-13; every one
// meets the towpath at 0.2 ft or less at both ends.
//
//   4387  Widewater Waste Weir Bridge   138 ft   post 13
//   4421  Catoctin Aqueduct             134 ft   post 51.5
//   4464  Fifteen Mile Creek Aqueduct    89 ft   post 140.9
//   4498  "Guard Lock 5 Footbridge (106.81)"  85 ft, but it lies at post 5-6,
//         a hundred miles from Guard Lock 5. The geometry fits exactly; the
//         name is an NPS labelling error.
//   3509  34th St NW Trail Bridge       151 ft   Georgetown
//
// The bridge is how NPS's own line reaches the north-bank towpath piece (OID
// 6277, the one NPS tags as PHT) that runs on to Rock Creek. Its north end
// lands beside 6277's INTERIOR, ~76 ft short of 6277's west end, so it is
// attached there (attachFt) and the overshoot is left off as a stub. Joining
// via the Francis Scott Key Park Path (OID 8740) to 6277's end instead put a
// 76 ft out-and-back on the axis - the verifier caught it at mile 0.94. A
// south-bank piece (8742 / 8820 / 6281) dead-ends at Potomac St and is also
// left off.
//
// `between`, where given, keeps only the stretch of a feature between two
// coordinates (a coordinate, or 'post0'). Bike Trail #6 uses it - see Mile 0.
const JOINS = [
  { oid: 4387, name: 'Widewater Waste Weir Bridge' },
  { oid: 4421, name: 'Catoctin Aqueduct' },
  { oid: 4464, name: 'Fifteen Mile Creek Aqueduct' },
  { oid: 4498, name: 'footbridge at post 5-6 (NPS names it Guard Lock 5 Footbridge)' },
  { oid: 3509, name: '34th St NW Trail Bridge', attachFt: 30 },
  { oid: 6234, name: 'Rock Creek Bike Trail #6, towpath end to Mile 0',
    between: [[-77.05671, 38.90404], 'post0'] },
];

// MILE 0 IS AS CLOSE TO THE TIDE-LOCK POST AS DRAWN TREAD REACHES - chosen by
// the user 2026-12-26 (Option A), reversing a 2026-12-22 choice. NPS draws no
// towpath for the last ~0.29mi from 29th St down Rock Creek to the Mile 0 post,
// so the line borrows ~0.23mi of Rock Creek Park's Bike Trail #6 (OID 6234),
// trimmed to the stretch between the towpath end and its nearest approach to
// the post. It stops 386 ft short of the post, and post 0 projects onto that
// end. Cost: ~0.23mi of non-towpath tread is on the axis, and the first post
// interval (0 to 1) measures ~0.87mi of ground against the posts' 1.0.
// Set aside: starting at the towpath line's own end (pinned there as mile 0,
// or numbered ~0.26), and a straight line across the last 386 ft.
//
// MILE0_AT_LINE_START pins post 0 to the line start instead of projecting it;
// it was Option B's mechanism and stays off under Option A.
const MILE0_AT_LINE_START = false;
const JOINS_CACHE = path.join(CACHE, 'coc_nps_joins.json');

const STATES = [
  { fips: '11', abbr: 'DC' },
  { fips: '24', abbr: 'MD' },
  { fips: '51', abbr: 'VA' },
  { fips: '54', abbr: 'WV' },
];

const REGION = { id: 'co-canal', name: 'C&O Canal Towpath' };

// ── geometry helpers ─────────────────────────────────────────────────────────

const R_MI = 3958.8;
const FT = 5280;
const rad = x => x * Math.PI / 180;
function hav(a, b) {   // [lon, lat]
  const dLat = rad(b[1] - a[1]), dLon = rad(b[0] - a[0]);
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLon / 2) ** 2;
  return 2 * R_MI * Math.asin(Math.sqrt(s));
}
// Perpendicular distance (mi) and parameter t of p onto segment ab.
function projSeg(p, a, b) {
  const kx = 69.17 * Math.cos(rad(p[1])), ky = 69.0;
  const ax = (a[0] - p[0]) * kx, ay = (a[1] - p[1]) * ky;
  const bx = (b[0] - p[0]) * kx, by = (b[1] - p[1]) * ky;
  const dx = bx - ax, dy = by - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  return { d: Math.hypot(ax + t * dx, ay + t * dy), t };
}
const lerp = (a, b, t) => [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
const lineLen = c => { let s = 0; for (let i = 1; i < c.length; i++) s += hav(c[i - 1], c[i]); return s; };
const r2 = x => Math.round(x * 100) / 100;
const r6 = x => Math.round(x * 1e6) / 1e6;

// The stretch of polyline `c` between the projections of coordinates a and b,
// oriented a -> b.
function subpath(c, a, b) {
  const at = p => {
    let best = null;
    for (let i = 1; i < c.length; i++) {
      const { d, t } = projSeg(p, c[i - 1], c[i]);
      if (!best || d < best.d) best = { d, i, t };
    }
    return best;
  };
  const pa = at(a), pb = at(b);
  const key = q => q.i - 1 + q.t;
  const [lo, hi] = key(pa) <= key(pb) ? [pa, pb] : [pb, pa];
  const out = [lerp(c[lo.i - 1], c[lo.i], lo.t)];
  for (let i = lo.i; i < hi.i; i++) out.push(c[i]);
  out.push(lerp(c[hi.i - 1], c[hi.i], hi.t));
  return key(pa) <= key(pb) ? out : out.reverse();
}

function pointInRing(pt, ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i], [xj, yj] = ring[j];
    if ((yi > pt[1]) !== (yj > pt[1]) && pt[0] < (xj - xi) * (pt[1] - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function inGeom(pt, g) {
  const polys = g.type === 'Polygon' ? [g.coordinates] : g.coordinates;
  return polys.some(poly => pointInRing(pt, poly[0]) && !poly.slice(1).some(h => pointInRing(pt, h)));
}

// ── network ──────────────────────────────────────────────────────────────────

function get(url) {
  return new Promise((resolve, reject) => {
    https.get(url, { headers: { 'User-Agent': 'SectionsHiked-build' } }, res => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
        return resolve(get(res.headers.location));
      }
      let d = '';
      res.on('data', c => d += c);
      res.on('end', () => {
        try { resolve(JSON.parse(d)); }
        catch (e) { reject(new Error('bad JSON from ' + url + ': ' + e.message)); }
      });
    }).on('error', reject);
  });
}

async function query(service, layer, where, fields) {
  const all = [];
  for (let offset = 0; ; offset += 1000) {
    const j = await get(ORG + '/' + service + '/FeatureServer/' + layer + '/query?where='
      + encodeURIComponent(where) + '&outFields=' + encodeURIComponent(fields)
      + '&returnGeometry=true&outSR=4326&f=json&resultRecordCount=1000&resultOffset=' + offset);
    if (j.error) throw new Error(service + ': ' + JSON.stringify(j.error));
    all.push(...(j.features || []));
    if ((j.features || []).length < 1000) break;
  }
  return all;
}

async function cached(file, fn) {
  if (!fs.existsSync(file)) {
    console.log('  fetching ' + path.basename(file) + ' ...');
    fs.writeFileSync(file, JSON.stringify(await fn()));
  }
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// ── main ─────────────────────────────────────────────────────────────────────

async function main() {
  if (!fs.existsSync(CACHE)) fs.mkdirSync(CACHE, { recursive: true });

  // ── Stage 1: source ────────────────────────────────────────────────────────
  console.log('=== Stage 1: source ===');
  const raw = await cached(TRAIL_CACHE, () =>
    query(TRAILS_SVC, 0, "UNITCODE='CHOH' AND TRLNAME LIKE 'Towpath%'", TRAILS_FIELDS));
  const postsRaw = await cached(POSTS_CACHE, () =>
    query(POHE_MM_SVC, 0, "TrailName='C&O Canal Towpath'", 'Mile,Label,State'));
  const ncrRaw = await cached(NCR_POSTS_CACHE, () =>
    query(NCR_MM_SVC, 1, "UNITCODE='CHOH'", 'POINAME,MAPLABEL'));
  const joinsRaw = await cached(JOINS_CACHE, () =>
    query(TRAILS_SVC, 0, 'OBJECTID IN (' + JOINS.map(j => j.oid).join(',') + ')', TRAILS_FIELDS + ',UNITCODE'));
  const statesGeo = await cached(STATES_CACHE, () => get(
    'https://tigerweb.geo.census.gov/arcgis/rest/services/TIGERweb/State_County/MapServer/0/query?where='
    + encodeURIComponent("STATE IN ('" + STATES.map(s => s.fips).join("','") + "')")
    + '&outFields=NAME,STATE&outSR=4326&f=geojson'));

  const feats = raw.filter(f => f.geometry && f.geometry.paths);
  const srcMi = feats.reduce((s, f) => s + f.geometry.paths.reduce((t, p) => t + lineLen(p), 0), 0);
  console.log('  ' + raw.length + ' towpath features, ' + srcMi.toFixed(2) + 'mi'
    + (raw.length - feats.length ? ', ' + (raw.length - feats.length) + ' without geometry' : ''));

  // The posts. Both layers must agree, and every integer 0..184 must be there.
  const posts = postsRaw.map(f => ({ m: f.attributes.Mile, c: [f.geometry.x, f.geometry.y] }))
    .sort((a, b) => a.m - b.m);
  const ncr = new Map(ncrRaw.map(f => [Number(f.attributes.MAPLABEL), [f.geometry.x, f.geometry.y]]));
  const missingPosts = [];
  for (let k = 0; k <= 184; k++) if (!posts.some(p => p.m === k)) missingPosts.push(k);
  if (missingPosts.length) throw new Error('POHE mileposts missing: ' + missingPosts.join(', '));
  let worstAgree = { ft: 0, m: null };
  for (const p of posts) {
    const n = ncr.get(p.m);
    if (!n) { console.log('  NCR layer lacks post ' + p.m); continue; }
    const ft = hav(p.c, n) * FT;
    if (ft > worstAgree.ft) worstAgree = { ft, m: p.m };
  }
  console.log('  ' + posts.length + ' POHE mileposts; NCR layer agrees within '
    + worstAgree.ft.toFixed(0) + ' ft (worst at post ' + worstAgree.m + ')');

  // ── Stage 2: parts, split at T-junctions ───────────────────────────────────
  console.log('\n=== Stage 2: parts and T-junctions ===');
  let parts = [];
  for (const f of feats) {
    for (const p of f.geometry.paths) {
      if (p.length < 2) continue;
      parts.push({ coords: p.map(c => [c[0], c[1]]), oid: f.attributes.OBJECTID,
        name: f.attributes.TRLNAME, surface: f.attributes.TRLSURFACE,
        nst: f.attributes.NATLTRAILNAME });
    }
  }
  // An endpoint landing on another part's interior splits that part there -
  // before anything is routed or classified (the NET lesson).
  const ends = parts.flatMap(p => [p.coords[0], p.coords[p.coords.length - 1]]);
  let tj = 0;
  const split = [];
  for (const part of parts) {
    const cuts = [];
    for (const e of ends) {
      for (let i = 1; i < part.coords.length; i++) {
        const a = part.coords[i - 1], b = part.coords[i];
        const { d, t } = projSeg(e, a, b);
        if (d * FT > TJ_TOL_FT) continue;
        const atStart = i === 1 && t < 1e-9, atEnd = i === part.coords.length - 1 && t > 1 - 1e-9;
        if (atStart || atEnd) continue;
        if (hav(e, part.coords[0]) * FT <= NODE_TOL_FT || hav(e, part.coords[part.coords.length - 1]) * FT <= NODE_TOL_FT) continue;
        cuts.push({ i, t, c: lerp(a, b, t) });
      }
    }
    if (!cuts.length) { split.push(part); continue; }
    cuts.sort((x, y) => x.i - y.i || x.t - y.t);
    tj += cuts.length;
    let cur = [part.coords[0]], ci = 0;
    for (let i = 1; i < part.coords.length; i++) {
      while (ci < cuts.length && cuts[ci].i === i) {
        cur.push(cuts[ci].c);
        if (lineLen(cur) > 0) split.push({ ...part, coords: cur });
        cur = [cuts[ci].c];
        ci++;
      }
      cur.push(part.coords[i]);
    }
    if (lineLen(cur) > 0) split.push({ ...part, coords: cur });
  }
  parts = split;
  console.log('  ' + tj + ' T-junction splits; ' + parts.length + ' parts');

  // Joins go in AFTER the T-junction pass: each meets the towpath at a part
  // end, and Bike Trail #6 is trimmed to the stretch it lends.
  const post0c = posts.find(p => p.m === 0).c;
  let joinMi = 0;
  for (const j of JOINS) {
    const f = joinsRaw.find(x => x.attributes.OBJECTID === j.oid);
    if (!f || !f.geometry || !f.geometry.paths) throw new Error('join OID ' + j.oid + ' (' + j.name + ') not in the source any more');
    let coords = f.geometry.paths.reduce((a, b) => (lineLen(b) > lineLen(a) ? b : a)).map(c => [c[0], c[1]]);
    if (j.between) {
      const [a, b] = j.between.map(x => (x === 'post0' ? post0c : x));
      coords = subpath(coords, a, b);
    }
    const len = lineLen(coords);
    joinMi += len;
    console.log('  join OID ' + j.oid + ' ' + j.name + ': ' + (len * FT).toFixed(0) + ' ft');
    parts.push({ coords, oid: j.oid, name: 'join: ' + j.name, surface: f.attributes.TRLSURFACE, join: true });
    // `attachFt`: a join end that lands beside a towpath part's INTERIOR,
    // not on an end, splits that part there and is linked to the cut by a
    // short declared segment. Only ever applied to the join it is declared on.
    if (j.attachFt) {
      for (const e of [coords[0], coords[coords.length - 1]]) {
        if (parts.some(p => !p.join && (hav(p.coords[0], e) * FT <= NODE_TOL_FT
          || hav(p.coords[p.coords.length - 1], e) * FT <= NODE_TOL_FT))) continue;
        let best = null;
        parts.forEach((p, pi) => {
          if (p.join) return;
          for (let i = 1; i < p.coords.length; i++) {
            const { d, t } = projSeg(e, p.coords[i - 1], p.coords[i]);
            if (!best || d < best.d) best = { d, t, i, pi };
          }
        });
        if (!best || best.d * FT > j.attachFt) continue;
        const p = parts[best.pi];
        const cut = lerp(p.coords[best.i - 1], p.coords[best.i], best.t);
        const before = [...p.coords.slice(0, best.i), cut], after = [cut, ...p.coords.slice(best.i)];
        parts.splice(best.pi, 1, { ...p, coords: before }, { ...p, coords: after });
        parts.push({ coords: [e, cut], oid: null, name: 'link: ' + j.name, surface: null, join: true });
        console.log('    attached to the interior of OID ' + p.oid + ' with a ' + (best.d * FT).toFixed(1)
          + ' ft link; splits it ' + (lineLen(before) * FT).toFixed(0) + ' / ' + (lineLen(after) * FT).toFixed(0) + ' ft');
      }
    }
  }

  // ── Stage 3: node graph, walk post 0 -> Cumberland ─────────────────────────
  console.log('\n=== Stage 3: assembly ===');
  const nodes = [];   // [lon, lat]
  const nodeOf = c => {
    for (let i = 0; i < nodes.length; i++) if (hav(nodes[i], c) * FT <= NODE_TOL_FT) return i;
    nodes.push(c);
    return nodes.length - 1;
  };
  const edges = parts.map((p, i) => ({ i, a: nodeOf(p.coords[0]), b: nodeOf(p.coords[p.coords.length - 1]), len: lineLen(p.coords) }));
  const adj = nodes.map(() => []);
  for (const e of edges) { adj[e.a].push(e); adj[e.b].push(e); }
  const degree = adj.map(l => l.length);

  // Components, so a disconnected source fails loudly with its gaps listed.
  const comp = new Array(nodes.length).fill(-1);
  let nComp = 0;
  for (let s = 0; s < nodes.length; s++) {
    if (comp[s] >= 0) continue;
    const st = [s]; comp[s] = nComp;
    while (st.length) { const n = st.pop(); for (const e of adj[n]) { const o = e.a === n ? e.b : e.a; if (comp[o] < 0) { comp[o] = nComp; st.push(o); } } }
    nComp++;
  }

  const nearestNode = (c, filter) => {
    let best = -1, bd = Infinity;
    nodes.forEach((n, i) => { if (filter && !filter(i)) return; const d = hav(n, c); if (d < bd) { bd = d; best = i; } });
    return { i: best, d: bd };
  };
  const post0 = posts.find(p => p.m === 0).c, post184 = posts.find(p => p.m === 184).c;
  const start = nearestNode(post0, i => degree[i] === 1);
  console.log('  start: dead-end node ' + (start.d * FT).toFixed(0) + ' ft from post 0');

  // Dijkstra from the start.
  const dist = new Array(nodes.length).fill(Infinity), prev = new Array(nodes.length).fill(null);
  dist[start.i] = 0;
  const done = new Uint8Array(nodes.length);
  for (;;) {
    let u = -1, ud = Infinity;
    for (let i = 0; i < nodes.length; i++) if (!done[i] && dist[i] < ud) { ud = dist[i]; u = i; }
    if (u < 0) break;
    done[u] = 1;
    for (const e of adj[u]) {
      const v = e.a === u ? e.b : e.a;
      if (dist[u] + e.len < dist[v]) { dist[v] = dist[u] + e.len; prev[v] = e; }
    }
  }
  // The Cumberland end: the farthest reachable dead end within 1mi of post 184.
  const endCands = nodes.map((n, i) => i).filter(i => degree[i] === 1 && hav(nodes[i], post184) < 1);
  const reach = endCands.filter(i => dist[i] < Infinity).sort((a, b) => dist[b] - dist[a]);
  if (!reach.length) {
    console.log('\nASSEMBLY FAILED - Cumberland is not reachable from Georgetown.');
    console.log('  ' + nComp + ' components. Smallest gaps between the start component and the rest:');
    const sc = comp[start.i];
    const gaps = [];
    for (let i = 0; i < nodes.length; i++) {
      if (comp[i] !== sc || degree[i] !== 1) continue;
      for (let j = 0; j < nodes.length; j++) {
        if (comp[j] === sc || degree[j] !== 1) continue;
        gaps.push({ ft: hav(nodes[i], nodes[j]) * FT, from: nodes[i], to: nodes[j] });
      }
    }
    gaps.sort((a, b) => a.ft - b.ft).slice(0, 8).forEach(g =>
      console.log('    ' + g.ft.toFixed(0).padStart(6) + ' ft  from ' + JSON.stringify(g.from.map(r6)) + ' to ' + JSON.stringify(g.to.map(r6))));
    console.log('  Add the real ones to JOINS, by OBJECTID.');
    process.exit(1);
  }
  const endNode = reach[0];

  // Walk back, orienting each edge.
  const pathEdges = [];
  for (let n = endNode; n !== start.i; ) { const e = prev[n]; pathEdges.push({ e, from: e.a === n ? e.b : e.a }); n = pathEdges[pathEdges.length - 1].from; }
  pathEdges.reverse();
  let line = [];
  const onPath = new Set();
  for (const { e, from } of pathEdges) {
    onPath.add(e.i);
    let c = parts[e.i].coords;
    if (from !== e.a) c = [...c].reverse();
    line.push(...(line.length ? c.slice(1) : c));
  }
  line = line.filter((c, i) => i === 0 || hav(line[i - 1], c) > 0);
  const offMi = edges.filter(e => !onPath.has(e.i)).reduce((s, e) => s + e.len, 0);
  const off = edges.filter(e => !onPath.has(e.i)).sort((a, b) => b.len - a.len);
  const measured = lineLen(line);
  console.log('  ' + nodes.length + ' nodes, ' + nComp + ' component(s); walked ' + pathEdges.length + ' parts');
  console.log('  assembled line: ' + measured.toFixed(2) + 'mi measured, ' + line.length + ' vertices');
  console.log('  left off the line: ' + offMi.toFixed(2) + 'mi in ' + off.length + ' parts'
    + (off.length ? ' - largest: ' + off.slice(0, 6).map(e => parts[e.i].name + ' [' + parts[e.i].surface + '] '
      + (e.len * FT).toFixed(0) + 'ft').join('; ') : ''));
  let maxStep = 0, maxStepAt = null;
  for (let i = 1; i < line.length; i++) { const s = hav(line[i - 1], line[i]); if (s > maxStep) { maxStep = s; maxStepAt = line[i]; } }
  console.log('  largest vertex step ' + (maxStep * FT).toFixed(0) + ' ft at ' + JSON.stringify(maxStepAt.map(r6)));

  // ── Stage 4: calibrate the axis to the posts ───────────────────────────────
  console.log('\n=== Stage 4: mile axis from the mileposts ===');
  const cum = [0];
  for (let i = 1; i < line.length; i++) cum.push(cum[i - 1] + hav(line[i - 1], line[i]));
  // Project a coordinate onto the line, searching forward from `fromD` only,
  // so a post can never land behind the previous one.
  const project = (c, fromD, windowMi) => {
    let best = null;
    for (let i = 1; i < line.length; i++) {
      if (cum[i] < fromD) continue;
      if (cum[i - 1] > fromD + windowMi) break;
      const { d, t } = projSeg(c, line[i - 1], line[i]);
      if (!best || d < best.off) best = { off: d, along: cum[i - 1] + t * (cum[i] - cum[i - 1]) };
    }
    return best;
  };
  const anchors = [];
  let fromD = 0, worstOff = { ft: 0, m: null };
  for (const p of posts) {
    const pr = project(p.c, Math.max(0, fromD - 0.05), p.m === 0 ? 2 : 3);
    anchors.push({ m: p.m, d: pr.along, offFt: pr.off * FT });
    if (pr.off * FT > worstOff.ft) worstOff = { ft: pr.off * FT, m: p.m };
    fromD = pr.along;
  }
  if (MILE0_AT_LINE_START) {
    const post0Ft = hav(posts.find(p => p.m === 0).c, line[0]) * FT;
    console.log('  Mile 0 pinned to the line start (was ' + (anchors[0].d * FT).toFixed(0)
      + ' ft along it by projection); the Mile 0 post is ' + post0Ft.toFixed(0) + ' ft from it');
    anchors[0].d = 0;
  }
  const intervals = anchors.slice(1).map((a, i) => ({ m: anchors[i].m, len: a.d - anchors[i].d }));
  const odd = intervals.filter(x => x.len < 0.85 || x.len > 1.15);
  console.log('  every post projects within ' + worstOff.ft.toFixed(0) + ' ft of the line (worst post ' + worstOff.m + ')');
  console.log('  post 0 sits ' + (anchors[0].d * FT).toFixed(0) + ' ft along the line from its start');
  console.log('  post intervals measure ' + Math.min(...intervals.map(x => x.len)).toFixed(3)
    + ' to ' + Math.max(...intervals.map(x => x.len)).toFixed(3) + 'mi of geometry');
  if (odd.length) console.log('  outside 0.85-1.15: ' + odd.map(x => x.m + '-' + (x.m + 1) + ' ' + x.len.toFixed(3)).join(', '));
  if (intervals.some(x => x.len <= 0)) throw new Error('posts out of order along the line');

  // Trim the line to start at post 0.
  const tail = measured - anchors[anchors.length - 1].d;
  const endMile = r2(184 + tail);
  console.log('  post 184 to the Cumberland end: ' + tail.toFixed(3) + 'mi, so the axis ends at ' + endMile
    + ' (NPS publishes ' + OFFICIAL_MILES + ')');
  console.log('  measured geometry post 0 to end: ' + (measured - anchors[0].d).toFixed(2) + 'mi');

  // mile(d) and d(mile), piecewise linear on the anchors, measured past 184.
  const ax = [...anchors.map(a => ({ m: a.m, d: a.d })), { m: 184 + tail, d: measured }];
  const dOfMile = m => {
    for (let k = 1; k < ax.length; k++) {
      if (m <= ax[k].m + 1e-9) return ax[k - 1].d + (m - ax[k - 1].m) / (ax[k].m - ax[k - 1].m) * (ax[k].d - ax[k - 1].d);
    }
    return measured;
  };
  const coordAt = d => {
    let lo = 0, hi = cum.length - 1;
    while (lo < hi - 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
    const seg = cum[hi] - cum[lo];
    return lerp(line[lo], line[hi], seg ? (d - cum[lo]) / seg : 0);
  };

  // ── Stage 5: points ────────────────────────────────────────────────────────
  console.log('\n=== Stage 5: points every ' + SPACING + 'mi ===');
  const stateFeats = statesGeo.features.map(f => ({ abbr: STATES.find(s => s.fips === f.properties.STATE).abbr, g: f.geometry }));
  const stateOf = c => { const s = stateFeats.find(f => inGeom(c, f.g)); return s ? s.abbr : null; };
  const n = Math.round(endMile / SPACING);
  const slim = [];
  for (let k = 0; k <= n; k++) {
    const mile = Number((k * SPACING).toFixed(MILE_DP));
    const c = coordAt(dOfMile(Math.min(mile, 184 + tail)));
    slim.push({ lat: r6(c[1]), lon: r6(c[0]), mile, route_id: 'main', route_type: 'trail', state: stateOf(c) });
  }
  // A point the polygon test cannot place sits on a border line (the river is
  // the MD/VA/WV line); it takes its neighbour's state.
  for (let i = 0; i < slim.length; i++) if (!slim[i].state) slim[i].state = (slim[i - 1] || {}).state || null;
  const runs = [];
  for (const p of slim) { if (!runs.length || runs[runs.length - 1].s !== p.state) runs.push({ s: p.state, a: p.mile, b: p.mile }); else runs[runs.length - 1].b = p.mile; }
  console.log('  ' + slim.length + ' points; states by run: ' + runs.map(r => r.s + ' ' + r.a + '-' + r.b).join(', '));
  const stray = runs.filter(r => r.s !== 'DC' && r.s !== 'MD');
  if (stray.length) console.log('  NOTE: points placed outside DC/MD (river-line digitising): ' + stray.map(r => r.s + ' ' + r.a + '-' + r.b).join(', '));

  // ── Stage 6: GeoJSON and meta ──────────────────────────────────────────────
  const startCoord = coordAt(anchors[0].d);
  let gl = [startCoord, ...line.filter((c, i) => cum[i] > anchors[0].d)];
  gl = gl.map(c => [r6(c[0]), r6(c[1])]).filter((c, i, a) => i === 0 || c[0] !== a[i - 1][0] || c[1] !== a[i - 1][1]);
  const geojson = { type: 'FeatureCollection', features: [{
    type: 'Feature',
    properties: { segment_type: 'trail', route_id: 'main', route_kind: 'spine',
      region_id: REGION.id, region_name: REGION.name, section_id: null, section_name: null },
    geometry: { type: 'LineString', coordinates: gl },
  }] };

  const meta = {
    trail: {
      name: 'Chesapeake and Ohio Canal Towpath',
      spine_miles: endMile,
      official_miles: OFFICIAL_MILES,
      measured_miles: r2(measured - anchors[0].d),
      point_spacing_miles: SPACING,
      map_center: [39.35, -77.75],
      map_zoom: 8,
      termini: { east: 'Georgetown, DC (mile 0)', west: 'Cumberland, MD (mile ' + endMile + ')' },
      source: 'NPS NCR Trails (Public View) layer 0, UNITCODE CHOH, TRLNAME Towpath*; '
        + 'mile axis from POHE Potomac Heritage Trail Mile Markers (C&O Canal Towpath)',
      built: new Date().toISOString().slice(0, 10),
      schema: 'canonical-7',
    },
    regions: [{ id: REGION.id, name: REGION.name, state: 'DC/MD', on_spine: true,
      mile_start: 0, mile_end: endMile, miles: endMile, sections: 0, route_id: 'main' }],
    sections: [],
    routes: [{ id: 'main', name: 'Towpath', legacy_route_id: 'main', kind: 'spine', alt_of: null,
      region_id: null, miles: endMile, junction_mile: null, junction_sec_mile: null, hikeable: true,
      sec_mile_from: 'region', region_from: 'ranges' }],
    hydrate: {
      id: { prefix: 'coc', token_by: 'route', from: 'mile', scale: 100, width: 5 },
      sec_mile_from: 'region',
      sec_mile_decimals: MILE_DP,
      region_from: 'ranges',
      emit: { route_kind: true, alt_of: false, junction_mile: false, junction_sec_mile: false },
    },
    notes: {
      schema: 'points.json carries lat, lon, mile, route_id, route_type and state. '
        + 'Everything else is rebuilt at load by js/hydrate-points.js.',
      mile_axis: 'mile is the towpath milepost: piecewise linear between the 185 NPS '
        + 'posts projected onto the line, measured distance past post 184. sec_mile '
        + 'equals mile because one region spans the whole towpath.',
      sections: 'None. Nothing official subdivides the towpath for hikers.',
      mile_0: 'NPS draws no towpath for the last ~0.29mi to the Mile 0 post at the Rock '
        + 'Creek tide lock, so the line borrows ~0.23mi of Rock Creek Park Bike Trail #6 '
        + 'toward it and starts 386 ft short of the post. The first post interval (0-1) '
        + 'covers ~0.87mi of ground; every later post is exact.',
    },
  };

  // ── Stage 7: verify, then write ────────────────────────────────────────────
  console.log('\n=== Stage 7: verify ===');
  const fail = [];
  const allowed = new Set(['lat', 'lon', 'mile', 'route_id', 'trail_elev', 'route_type', 'state']);
  for (const p of slim) for (const k of Object.keys(p)) if (!allowed.has(k)) { fail.push('non-canonical field ' + k); break; }
  if (ELEVATION === 'none' && slim.some(p => p.trail_elev !== undefined)) fail.push('ELEVATION none but trail_elev present');
  for (let i = 1; i < slim.length; i++) {
    if (Math.abs(slim[i].mile - slim[i - 1].mile - SPACING) > 1e-9) { fail.push('mile spacing breaks at ' + slim[i].mile); break; }
  }
  const { hydratePoints } = require('../public/js/hydrate-points');
  const hyd = hydratePoints(slim, meta);
  const ids = new Set(hyd.map(p => p.id));
  if (ids.size !== hyd.length) fail.push('hydrated ids not unique');
  if (hyd.some(p => p.region_id !== REGION.id)) fail.push('a point hydrates outside the region');
  if (hyd.some(p => Math.abs(p.sec_mile - p.mile) > 1e-9)) fail.push('sec_mile != mile');
  if (hyd.some(p => p.route_kind !== 'spine')) fail.push('route_kind not spine');
  console.log('  hydrated: ' + hyd[0].id + ' .. ' + hyd[hyd.length - 1].id + ', ' + ids.size + ' unique ids');
  // Every post lands on the point carrying its own mile.
  let worstPost = 0;
  for (const a of anchors) {
    const p = slim[Math.round(a.m / SPACING)];
    worstPost = Math.max(worstPost, hav([p.lon, p.lat], posts.find(x => x.m === a.m).c) * FT);
  }
  console.log('  each post vs the point at its own mile: worst ' + worstPost.toFixed(0) + ' ft (that is the post\'s own offset from the line)');
  // Perpendicular distance of every point from the drawn line, and the nearest
  // vertex index strictly non-decreasing in mile (the PNT slicing test).
  let worstPerp = 0, worstPerpAt = null, lastIdx = 0, backwards = 0;
  const backAt = [];
  for (const p of slim) {
    const c = [p.lon, p.lat];
    let bi = lastIdx, bd = Infinity;
    for (let i = Math.max(0, lastIdx - 2); i < Math.min(gl.length, lastIdx + 400); i++) {
      const d = hav(gl[i], c); if (d < bd) { bd = d; bi = i; }
    }
    let perp = Infinity;
    for (let i = Math.max(1, bi - 1); i <= Math.min(gl.length - 1, bi + 1); i++) perp = Math.min(perp, projSeg(c, gl[i - 1], gl[i]).d);
    if (perp * FT > worstPerp) { worstPerp = perp * FT; worstPerpAt = p.mile; }
    if (bi < lastIdx) { backwards++; backAt.push(p.mile); }
    lastIdx = Math.max(lastIdx, bi);
  }
  if (worstPerp > 5) fail.push('a point sits ' + worstPerp.toFixed(1) + ' ft off the drawn line, at mile ' + worstPerpAt);
  if (backwards) fail.push(backwards + ' points step backwards along the drawn line, at mile ' + backAt.slice(0, 10).join(', '));
  console.log('  every point within ' + worstPerp.toFixed(2) + ' ft of the drawn line; vertex index monotonic: ' + !backwards);

  if (fail.length) {
    console.log('\nVERIFICATION FAILED - nothing written:');
    fail.forEach(f => console.log('  - ' + f));
    process.exit(1);
  }

  // ── Stage 8: shared miles with the PHT ─────────────────────────────────────
  // Where the towpath and the PHT are the same ground, record how one axis
  // maps onto the other, so a hike logged on either can count on both (the
  // user setting "Count miles on overlapping trails"; js/shared-miles.js).
  //
  // Every 0.1 towpath mile is projected perpendicular onto every PHT route and
  // takes the nearest. Consecutive samples on the same PHT route, within
  // SHARE_TOL_FT, with the PHT mile moving one way, form a RUN; a run is the
  // unit the app interpolates within. A run never spans two PHT routes -
  // there is no axis to interpolate across - so up to 0.1mi is lost at each
  // route change, which is the honest cost of sampling.
  //
  // The table is written to public/trails/shared-miles.json under this pair's
  // id, leaving any other overlap in that file untouched. It is derived from
  // the PHT's points.json, so a PHT rebuild makes it stale. b_source records
  // what it was built against, and build-pht-data.js says to re-run this
  // build when that no longer matches. The app does not check: it would have
  // to load the PHT meta on every page just to compare a date.
  let sharedEntry = null;
  if (fs.existsSync(PHT_POINTS)) {
    console.log('\n=== Stage 8: shared miles with the PHT ===');
    const pht = JSON.parse(fs.readFileSync(PHT_POINTS, 'utf8'));
    const phtMeta = JSON.parse(fs.readFileSync(path.join(path.dirname(PHT_POINTS), 'pht_meta.json'), 'utf8'));
    const phtKind = new Map(phtMeta.routes.map(r => [r.id, r.kind]));
    const byRoute = new Map();
    for (const p of pht) { if (!byRoute.has(p.route_id)) byRoute.set(p.route_id, []); byRoute.get(p.route_id).push(p); }
    // Nearest position on each PHT route, then the overall nearest - except
    // that the route the previous sample took is kept while it is still
    // within STICKY_FT. Where a short side route meets the spine, both lines
    // sit within feet of the towpath, and taking the strictly nearest let one
    // sample at towpath 42.2 hop onto a 0.1mi side route and cut the spine
    // run in two.
    const STICKY_FT = 30;
    const onPht = (c, prefer) => {
      const per = new Map();
      for (const [rid, pts] of byRoute) {
        for (let i = 1; i < pts.length; i++) {
          const a = [pts[i - 1].lon, pts[i - 1].lat], b = [pts[i].lon, pts[i].lat];
          if (Math.abs(a[1] - c[1]) > 0.02 || Math.abs(a[0] - c[0]) > 0.02) continue;
          const { d, t } = projSeg(c, a, b);
          const cur = per.get(rid);
          if (!cur || d < cur.off) per.set(rid, { off: d, route: rid, mile: pts[i - 1].mile + t * (pts[i].mile - pts[i - 1].mile) });
        }
      }
      if (prefer && per.has(prefer) && per.get(prefer).off * FT <= STICKY_FT) return per.get(prefer);
      let best = null;
      for (const v of per.values()) if (!best || v.off < best.off) best = v;
      return best;
    };
    const rows = [];
    for (let k = 0; k <= Math.floor(endMile * 10); k++) {   // every 0.1mi
      const p = slim[k * 10];
      const prev = rows.length ? rows[rows.length - 1].route : null;
      rows.push({ m: p.mile, ...onPht([p.lon, p.lat], prev) });
    }
    const spineRows = rows.filter(r => r.route === 'main');
    const offSpine = rows.filter(r => r.route !== 'main');
    const runsOf = rs => { const o = []; for (const r of rs) { const l = o[o.length - 1]; if (l && l.route === r.route && Math.abs(r.m - l.b - 0.1) < 1e-6) l.b = r.m; else o.push({ route: r.route, a: r.m, b: r.m }); } return o; };
    console.log('  towpath on PHT spine: ' + runsOf(spineRows).map(r => r.a + '-' + r.b).join(', '));
    console.log('  towpath on other PHT routes: ' + (runsOf(offSpine).map(r => r.route + ' ' + r.a + '-' + r.b).join(', ') || 'none'));
    let worst = 0, drift = 0;
    for (const r of spineRows) { worst = Math.max(worst, r.off * FT); drift = Math.max(drift, Math.abs((r.mile + r.m) - (spineRows[0].mile + spineRows[0].m))); }
    console.log('  PHT line within ' + worst.toFixed(0) + ' ft of the towpath; PHT mile + towpath mile varies by '
      + drift.toFixed(2) + 'mi along the spine (' + (spineRows[0].mile + spineRows[0].m).toFixed(2) + ' at towpath '
      + spineRows[0].m + ', ' + (spineRows[spineRows.length - 1].mile + spineRows[spineRows.length - 1].m).toFixed(2)
      + ' at ' + spineRows[spineRows.length - 1].m + ')');

    // Offsets, so the tolerance is chosen from the data rather than guessed.
    const offs = rows.map(r => r.off * FT).sort((a, b) => a - b);
    const q = f => offs[Math.min(offs.length - 1, Math.floor(f * offs.length))].toFixed(0);
    console.log('  towpath-to-PHT offset ft: median ' + q(0.5) + ', 95% ' + q(0.95) + ', 99% ' + q(0.99) + ', max ' + q(1));
    const far = rows.filter(r => r.off * FT > SHARE_TOL_FT);
    if (far.length) console.log('  not shared (over ' + SHARE_TOL_FT + ' ft): ' + runsOf(far).map(r => r.a + '-' + r.b).join(', '));

    const runs = [];
    let cur = null;
    for (const r of rows) {
      const ok = r.off * FT <= SHARE_TOL_FT;
      const p = slim[Math.round(r.m / SPACING)];
      const pair = [r.m, Math.round(r.mile * 1000) / 1000, p.lat, p.lon];
      const dir = cur && cur.pairs.length > 1 ? Math.sign(cur.pairs[cur.pairs.length - 1][1] - cur.pairs[cur.pairs.length - 2][1]) : 0;
      const continues = cur && ok && cur.b_route === r.route
        && Math.abs(r.m - cur.pairs[cur.pairs.length - 1][0] - 0.1) < 1e-6
        && (dir === 0 || Math.sign(pair[1] - cur.pairs[cur.pairs.length - 1][1]) === dir);
      if (continues) { cur.pairs.push(pair); continue; }
      if (cur) runs.push(cur);
      cur = ok ? { a_route: 'main', a_kind: 'spine', b_route: r.route, b_kind: phtKind.get(r.route) || null, pairs: [pair] } : null;
    }
    if (cur) runs.push(cur);
    const kept = runs.filter(x => x.pairs.length >= 2);
    const dropped = runs.length - kept.length;
    const sharedMi = kept.reduce((s, x) => s + (x.pairs[x.pairs.length - 1][0] - x.pairs[0][0]), 0);
    console.log('  ' + kept.length + ' runs, ' + sharedMi.toFixed(1) + ' towpath miles shared: '
      + kept.map(x => x.b_route + ' ' + x.pairs[0][0] + '-' + x.pairs[x.pairs.length - 1][0]).join(', ')
      + (dropped ? ' (' + dropped + ' single-sample runs dropped)' : ''));
    sharedEntry = {
      id: TRAIL_ID + '~potomac-heritage-trail',
      a: TRAIL_ID,
      b: 'potomac-heritage-trail',
      built: meta.trail.built,
      b_source: { built: phtMeta.trail.built, points: pht.length },
      pairs_are: '[a_mile, b_mile, lat, lon]',
      runs: kept,
    };
  }

  if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
  // Minified points and GeoJSON, pretty meta: the canonical file-format rule.
  fs.writeFileSync(path.join(DATA, 'points.json'), JSON.stringify(slim));
  fs.writeFileSync(path.join(DATA, 'trail.geojson'), JSON.stringify(geojson));
  fs.writeFileSync(path.join(DATA, META_FILE), JSON.stringify(meta, null, 2) + '\n');
  if (sharedEntry) {
    const doc = fs.existsSync(SHARED_FILE)
      ? JSON.parse(fs.readFileSync(SHARED_FILE, 'utf8'))
      : { note: 'Trails that share ground. Each run maps one trail route\'s miles onto '
          + 'another\'s; js/shared-miles.js reads it. Written by the build of trail `a`.', overlaps: [] };
    doc.overlaps = doc.overlaps.filter(o => o.id !== sharedEntry.id).concat(sharedEntry);
    fs.writeFileSync(SHARED_FILE, JSON.stringify(doc));
    console.log('Wrote ' + sharedEntry.id + ' to public/trails/shared-miles.json ('
      + (fs.statSync(SHARED_FILE).size / 1024).toFixed(0) + 'KB)');
  }
  const kb = f => (fs.statSync(path.join(DATA, f)).size / 1024).toFixed(0) + 'KB';
  console.log('\nWrote points.json (' + kb('points.json') + '), trail.geojson (' + kb('trail.geojson') + '), '
    + META_FILE + ' to public/trails/' + TRAIL_ID + '/data');
}

main().catch(e => { console.error(e); process.exit(1); });
