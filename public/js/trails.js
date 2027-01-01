// Trail metadata: slugs, display names, colors, total mileage, GeoJSON filenames,
// states traversed, terminus names, and logo image filenames.
// geojsonFile: null  → no GeoJSON available for this trail
// geojsonFile: omitted → defaults to 'trail.geojson' in map.js
// geojsonFile: string → use that filename
// category:    'nst' (default) or 'other'. The dashboard and trail selector
//              group by it, and anything about "all National Scenic Trails"
//              (a future badge, say) must filter on it.
// image: null → the card shows `mark` as text instead of a logo.
// dataVersion: the date this trail's line or mile axis last changed. Stamped on
//              every hike logged (hike_sections.axis_version). Change it in the
//              same commit as the data, then re-measure the hikes: see "When
//              trail data changes" in CLAUDE.md.
// direction:   which way this trail's miles count up: NOBO, SOBO, EABO or WEBO.
//              With termini it makes the mile wording on the trail's page.
// termini:     [where mile 0 is, where the miles end], in that order.
// notice:      shown at the top of the trail's page, when it has one.
// mileNote / mileLabel → replace that wording where it does not fit.
// alternates:  routes walked INSTEAD of part of the main route, by route_id.
//              `miles` is the alternate's own length. `replaces` is the main
//              route's mile at the alternate's mile 0 and at its end: hiking it
//              earns progress on that stretch (creditedSpan in app.js). Side
//              routes replace nothing, so they are not listed. Values printed by
//              scripts/localize-alternates.js; the same as the meta's routes.

const TRAILS = [
  {
    id: 'appalachian-trail',
    direction: 'NOBO',
    dataVersion: '2026-12-29',
    metaFile: 'at_meta.json',
    name: 'Appalachian Trail',
    color: '#4a7c59',
    totalMiles: 2162.12, // measured along the NPS/ATC official centerline; ATC publishes 2197.9 — see CLAUDE.md
    image: 'ANSTLogo.png',
    states: ['GA','NC','TN','VA','WV','MD','PA','NJ','NY','CT','MA','VT','NH','ME'],
    termini: ['Springer Mtn, GA', 'Katahdin, ME'],
  },
  {
    id: 'arizona-trail',
    direction: 'NOBO',
    dataVersion: '2026-12-31',
    metaFile: 'azt_meta.json',
    name: 'Arizona Trail',
    color: '#4a7c59',
    totalMiles: 793.62, // main route measured along ATA's official line, without its two alternates; ATA publishes ~800 — see CLAUDE.md
    image: 'Arizona_trail_logo_transparent.png',
    states: ['AZ'],
    termini: ['Mexico border, AZ', 'Utah border, AZ'],
    alternates: {
      // Credited by user decision 2026-12-31, though ATA treats it as a detour.
      p11e: { miles: 17.7, replaces: [165.36, 184.12] },    // Pusch Ridge bypass
      p33: { miles: 14.87, replaces: [565.5, 596.17] },     // Flagstaff
    },
  },
  {
    id: 'continental-divide-trail',
    direction: 'NOBO',
    dataVersion: '2026-12-31',
    metaFile: 'cdt_meta.json',
    name: 'Continental Divide Trail',
    color: '#4a7c59',
    totalMiles: 3040.0, // CDTC 2026 half-mile markers, Crazy Cook to Waterton Lake
    image: 'ContinentalDivideTrailLogo.png',
    states: ['NM','CO','WY','ID','MT'],
    termini: ['Mexico border, NM', 'Canada border, MT'],
    alternates: {
      gila: { miles: 106.675, replaces: [173.088, 351.551] },
      tonahutu: { miles: 4.374, replaces: [1374.416, 1396.513] },
      anaconda: { miles: 53.094, replaces: [2479.836, 2628.571] },
      'spotted-bear': { miles: 27.831, replaces: [2833.696, 2876.787] },
      'chief-mtn': { miles: 27.156, replaces: [3003.516, 3039.979] },   // its own finish
    },
  },
  {
    id: 'florida-trail',
    direction: 'NOBO',
    dataVersion: '2026-09-07',
    name: 'Florida Trail',
    color: '#4a7c59',
    totalMiles: 1500,
    geojsonFile: 'trails.geojson',
    image: 'Florida_Trail.png',
    states: ['FL'],
    termini: ['Big Cypress NP, FL', 'Gulf Islands NS, FL'],
    notice: 'Note: the final trail data structure for the Florida Trail is still being finalized.',
  },
  {
    id: 'ice-age-trail',
    direction: 'EABO',
    dataVersion: '2026-12-31',
    metaFile: 'iat_meta.json',
    name: 'Ice Age Trail',
    color: '#4a7c59',
    totalMiles: 1153.1, // certified sections + connecting routes, both hikeable — see CLAUDE.md
    image: 'ice_age_trail_logo.jpg',
    states: ['WI'],
    termini: ['Interstate SP, WI', 'Potawatomi SP, WI'],
    // IATA: a Thousand-Miler may walk either side of the bifurcation.
    alternates: { 'west-alt': { miles: 80.585, replaces: [590.048, 674.372] } },   // Baraboo
  },
  {
    id: 'natchez-trace-trail',
    direction: 'NOBO',
    dataVersion: '2026-09-06',
    metaFile: 'ntt_meta.json',
    name: 'Natchez Trace Trail',
    color: '#4a7c59',
    totalMiles: 68.9, // real hikeable trail only, across 5 disconnected sections — see CLAUDE.md
    image: 'natchez_trace_logo.jpg',
    states: ['MS','AL','TN'],
    termini: ['Natchez, MS', 'Nashville, TN'],
    mileNote: 'Miles are northbound (NOBO), from Natchez, MS toward Nashville, TN. They count only the five hikeable sections, not the parkway between them, and may differ from trail signs and guidebooks.',
  },
  {
    id: 'new-england-trail',
    direction: 'NOBO',
    dataVersion: '2026-12-31',
    metaFile: 'net_meta.json',
    name: 'New England Trail',
    color: '#4a7c59',
    totalMiles: 206.8, // main route, Guilford start; the published 235 adds the Middletown start's 28.8 — see CLAUDE.md
    image: 'new_england_trail-logo.png',
    states: ['CT','MA'],
    termini: ['Long Island Sound, CT', 'NH border, MA'],
    alternates: { 'middletown-spur': { miles: 28.8, replaces: [16.4, 0] } },   // its own start
  },
  {
    id: 'north-country-trail',
    direction: 'WEBO',
    dataVersion: '2026-09-13',
    metaFile: 'nct_meta.json',
    name: 'North Country Trail',
    color: '#4a7c59',
    // Measured from NCTA's own GIS by scripts/build-nct-data.js; NCTA publishes
    // no trail-wide mile axis, only per-state half-mile markers, and those agree
    // with this axis to within 0.7% in every state — see CLAUDE.md
    totalMiles: 4834.95,
    image: 'north_country_trail_logo.jpg',
    states: ['VT','NY','PA','OH','MI','WI','MN','ND'],
    termini: ['Maine Junction, VT', 'Lake Sakakawea, ND'],
  },
  {
    id: 'pacific-crest-trail',
    direction: 'NOBO',
    dataVersion: '2026-09-13',
    metaFile: 'pct_meta.json',
    name: 'Pacific Crest Trail',
    color: '#4a7c59',
    totalMiles: 2655.7, // PCTA 2026 mile markers, Campo to the Canadian border
    image: 'Pct-logo.svg.png',
    states: ['CA','OR','WA'],
    termini: ['Mexico border, CA', 'Canada border, WA'],
  },
  {
    id: 'pacific-northwest-trail',
    direction: 'WEBO',
    dataVersion: '2026-09-13',
    metaFile: 'pnt_meta.json',
    name: 'Pacific Northwest Trail',
    color: '#4a7c59',
    totalMiles: 1210.95, // measured off the USFS 2016 congressional route; excludes the 5.79mi Puget Sound ferry — see CLAUDE.md
    image: 'pacific_northwest_trail_logo.webp',
    states: ['MT','ID','WA'],
    termini: ['Glacier NP, MT', 'Olympic NP, WA'],
  },
  {
    id: 'potomac-heritage-trail',
    direction: 'SOBO',
    dataVersion: '2026-11-10',
    metaFile: 'pht_meta.json',
    name: 'Potomac Heritage Trail',
    color: '#4a7c59',
    // Spine only, measured off the NPS POHE centerline by scripts/build-pht-data.js.
    // Excludes 299.81mi of side routes and the 7.24mi DC River Trail alternate —
    // progress is spine mileage, and the badges carry their own denominators.
    // The old 830 was a guess, and its termini named neither actual end.
    totalMiles: 529.14,
    alternates: { 'alt-1': { miles: 7.24, replaces: [322.7, 352.25] } },   // DC River Trail
    image: 'potomac_trail_logo.png',
    // VA stays listed: no spine mile is in Virginia, but ~190mi of side routes are.
    states: ['PA','MD','DC','VA'],
    termini: ['Laurel Ridge, PA', 'Point Lookout, MD'],
  },

  // ── Other Trails ───────────────────────────────────────────────────────────
  {
    id: 'co-canal-towpath',
    direction: 'WEBO',
    dataVersion: '2026-12-26',
    category: 'other',
    metaFile: 'coc_meta.json',
    name: 'C&O Canal Towpath',
    color: '#4a7c59',
    // The axis is the NPS towpath mileposts (scripts/build-coc-data.js); past
    // post 184 it runs at measured distance to the Cumberland terminus. NPS
    // publishes 184.5.
    totalMiles: 184.53,
    // The full icon set (favicon sizes, 180 apple-touch, 192/512, PNG logos)
    // sits alongside it in /images/co-canal-towpath/.
    image: 'co-canal-towpath/logo.svg',
    states: ['DC','MD'],
    termini: ['Georgetown, DC', 'Cumberland, MD'],
    mileLabel: 'Towpath mile',
    mileNote: 'Miles are the C&O towpath mileposts, counted westbound (WEBO), upstream from Mile 0 in Georgetown to Cumberland — the same numbers on the posts and in NPS listings.',
  },
];
