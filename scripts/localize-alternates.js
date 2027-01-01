#!/usr/bin/env node
// localize-alternates.js: give every alternate its own miles, from 0.
//
// Usage: node scripts/localize-alternates.js [--check]
//
// The CDT, IAT and NET builds number an alternate on the MAIN route's axis:
// the CDT and IAT stretch it over the miles it replaces (the 106.7mi Gila ran
// 173 to 351.5), the NET appends it after the end. A hike's length is
// end_mile - start_mile, so a hike on the Gila was saved as 178.5 miles.
//
// This rewrites points.json and the meta's routes table so that
//   - an alternate's `mile` is distance along that alternate, from 0;
//   - its route row has junction_mile and rejoin_mile, the main-route miles
//     where it leaves and meets the main route (null at an end that is a
//     terminus and never meets it);
//   - the main route has a point at each of those junctions. At 0.5mi spacing
//     the nearest one could be 970ft off, too far for the app to link them.
//
// RUN IT AFTER build-cdt-data.js, build-net-data.js or migrate-iat-data.js and
// slim-trail.js, which still write the old numbering. It is safe to run twice:
// a route already numbered from 0 is left alone. What progress an alternate
// earns is in js/trails.js (`alternates`); this prints the values to put there.

'use strict';
const fs = require('fs');
const path = require('path');

const CHECK = process.argv.includes('--check');
const TRAILS = [
  ['continental-divide-trail', 'cdt_meta.json'],
  ['ice-age-trail', 'iat_meta.json'],
  ['new-england-trail', 'net_meta.json'],
];
const JUNCTION_MAX_MI = 0.1;    // an end further than this from the main route is a terminus
const SAME_POINT_MI = 0.01;     // a main point this close already marks the junction

const RAD = Math.PI / 180;
const miles = (a, b) => {
  const h = Math.sin((b.lat - a.lat) * RAD / 2) ** 2
    + Math.cos(a.lat * RAD) * Math.cos(b.lat * RAD) * Math.sin((b.lon - a.lon) * RAD / 2) ** 2;
  return 2 * 3958.7613 * Math.asin(Math.sqrt(h));
};
const r3 = x => Math.round(x * 1000) / 1000;
const r6 = x => Math.round(x * 1e6) / 1e6;

// Every drawn part of one route, as arrays of {lat, lon}.
function partsOf(geo, routeId) {
  return geo.features
    .filter(f => (f.properties.route_id ?? 'main') === routeId)
    .flatMap(f => (f.geometry.type === 'LineString' ? [f.geometry.coordinates] : f.geometry.coordinates))
    .map(c => c.map(([lon, lat]) => ({ lat, lon })));
}

// Closest place on the drawn line to `p`.
function project(parts, p) {
  const k = Math.cos(p.lat * RAD);
  let best = { mi: Infinity };
  for (const c of parts) {
    for (let i = 1; i < c.length; i++) {
      const ax = (c[i - 1].lon - p.lon) * k, ay = c[i - 1].lat - p.lat;
      const bx = (c[i].lon - p.lon) * k, by = c[i].lat - p.lat;
      const dx = bx - ax, dy = by - ay, len = dx * dx + dy * dy;
      const t = len ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len)) : 0;
      const q = { lat: p.lat + ay + t * dy, lon: p.lon + (ax + t * dx) / k };
      const mi = miles(p, q);
      if (mi < best.mi) best = { ...q, mi };
    }
  }
  return best;
}

// Where `q` falls between two consecutive main points, and its mile there.
function bracket(main, q) {
  let n = 0;
  for (let i = 1; i < main.length; i++) if (miles(main[i], q) < miles(main[n], q)) n = i;
  const detour = i => (i < 0 || i + 1 >= main.length ? Infinity
    : miles(main[i], q) + miles(q, main[i + 1]) - miles(main[i], main[i + 1]));
  const i = detour(n - 1) < detour(n) ? n - 1 : n;
  const a = main[i], b = main[i + 1];
  const t = miles(a, q) / (miles(a, q) + miles(q, b));
  return { a, b, t, mile: r3(a.mile + t * (b.mile - a.mile)) };
}

let stale = 0;
for (const [trail, metaFile] of TRAILS) {
  const dir = path.join(__dirname, '..', 'public', 'trails', trail, 'data');
  const read = f => JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'));
  let points = read('points.json');
  const meta = read(metaFile), geo = read('trail.geojson');
  const mainLine = partsOf(geo, 'main');
  console.log(`\n${trail}`);

  for (const route of meta.routes.filter(r => r.kind === 'alternate')) {
    const alt = points.filter(p => p.route_id === route.id).sort((a, b) => a.mile - b.mile);
    if (alt[0].mile === 0) { console.log(`  ${route.id}: already its own miles, 0 to ${alt.at(-1).mile}`); continue; }
    stale++;
    if (CHECK) { console.log(`  ${route.id}: STILL on the main route's axis`); continue; }

    const base = alt[0].mile, scale = route.sec_mile_scale ?? 1;
    for (const p of alt) p.mile = r3((p.mile - base) / scale);

    // The sampled points can stop short of the drawn end; a hike must be able
    // to reach it. Ends are compared whole-line, whichever way parts are drawn.
    const tips = partsOf(geo, route.id).flatMap(c => [c[0], c.at(-1)]);
    const lastPt = alt.at(-1);
    const meets = tips.map(t => ({ t, mi: miles(t, lastPt) })).filter(x => x.mi < 0.5)
      .sort((x, y) => project(mainLine, x.t).mi - project(mainLine, y.t).mi)[0];
    if (meets && meets.mi > SAME_POINT_MI && project(mainLine, meets.t).mi < project(mainLine, lastPt).mi) {
      const end = { ...lastPt, lat: r6(meets.t.lat), lon: r6(meets.t.lon), mile: r3(lastPt.mile + meets.mi) };
      points.splice(points.indexOf(lastPt) + 1, 0, end);
      alt.push(end);
    }

    const ends = [alt[0], alt.at(-1)].map(p => {
      const hit = project(mainLine, p);
      if (hit.mi > JUNCTION_MAX_MI) return null;
      const main = points.filter(x => x.route_id === 'main');
      const near = main.reduce((b, x) => (miles(x, hit) < miles(b, hit) ? x : b));
      if (miles(near, hit) <= SAME_POINT_MI) return near.mile;
      const { a, b, t, mile } = bracket(main, hit);
      const pt = { ...a, lat: r6(hit.lat), lon: r6(hit.lon), mile };
      if (a.trail_elev != null && b.trail_elev != null) pt.trail_elev = Math.round(a.trail_elev + t * (b.trail_elev - a.trail_elev));
      points.splice(points.indexOf(a) + 1, 0, pt);
      return mile;
    });

    route.miles = alt.at(-1).mile;
    route.junction_mile = ends[0];
    route.rejoin_mile = ends[1];
    delete route.sec_mile_scale;
    console.log(`  ${route.id}: ${route.miles}mi, leaves the main route at ${ends[0]}, meets it again at ${ends[1]}`);
  }
  if (CHECK) continue;
  meta.hydrate.emit.route_kind = true;
  fs.writeFileSync(path.join(dir, 'points.json'), JSON.stringify(points));
  fs.writeFileSync(path.join(dir, metaFile), JSON.stringify(meta, null, 2) + '\n');
}
if (CHECK && stale) process.exitCode = 1;
