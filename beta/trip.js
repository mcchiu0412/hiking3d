/* ---------- trip plan: a walk of one or more days, each day with its own line and its own start time ----------
   A day's line is drawn by tapping the map (each tap is joined to the last one along the trails, by a routing service
   over the network) or taken from a GPX file; a GPX of the whole walk is cut into days at the places to sleep.
   Plans are kept on the phone. The date of the first day may stay empty until it is known. */
const TRIP_COL = ['#d81b60', '#1565c0', '#ef6c00', '#6a1b9a', '#00796b']; // one colour a day, in turn
const TRIP_SNAP = 150;      // metres: a tap further than this from any trail is joined by a straight line
const TRIP_THIN = 8;        // metres between the points kept from a GPX file
const TRIP_MAX_DAYS = 14;
// "一般": 4 km an hour on the flat, 400 m of climb an hour, 800 m of descent an hour, all added up. No rests.
const TRIP_FLAT = 4000, TRIP_UP = 400, TRIP_DOWN = 800;
const TRIP_GAP = 3 * 3600; // seconds: a longer pause between two recorded points is a night, not a rest, and does not count

const TRIP_ROUTERS = {
  // BRouter's public server: free, no key, answers browsers directly, knows mountain paths best and gives heights.
  brouter: {
    async route(a, b) { // [lon, lat] x 2 -> [[lon, lat, height]]; throws { nodata: true } where it knows no way
      const url = 'https://brouter.de/brouter?lonlats=' + a[0].toFixed(5) + ',' + a[1].toFixed(5) + '|' + b[0].toFixed(5) + ',' + b[1].toFixed(5) +
        '&profile=hiking-mountain&alternativeidx=0&format=geojson';
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000); // a volunteers' server, slow at times
      let text;
      try {
        const r = await fetch(url, { signal: ctl.signal });
        if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { nodata: r.status === 400 || r.status === 500 });
        text = await r.text();
      } finally { clearTimeout(timer); }
      const at = text.indexOf('"coordinates"'), out = [];
      if (at < 0) throw Object.assign(new Error('no line'), { nodata: true });
      const re = /\[\s*(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d*)\s*(?:,\s*(-?\d+\.?\d*)\s*)?\]/g; // read by pattern: the answer is not always strict JSON
      re.lastIndex = at;
      for (let m; (m = re.exec(text));) out.push([+(+m[1]).toFixed(6), +(+m[2]).toFixed(6), m[3] == null ? null : +(+m[3]).toFixed(1)]);
      if (out.length < 2) throw Object.assign(new Error('no line'), { nodata: true });
      return out;
    },
  },
  // Valhalla on the OpenStreetMap servers, the spare: answers within a second, same trail data, heights every 30 m.
  // It is asked for the shortest way: its own weighing of paths takes long ways round on high mountain trails
  // (3.1 km instead of 1.85 km from Paiyun Lodge to the top of Yushan), and it still avoids some gated forest roads.
  valhalla: {
    async route(a, b) {
      const q = { locations: [{ lat: +a[1].toFixed(5), lon: +a[0].toFixed(5) }, { lat: +b[1].toFixed(5), lon: +b[0].toFixed(5) }], costing: 'pedestrian', costing_options: { pedestrian: { max_hiking_difficulty: 6, shortest: true } }, elevation_interval: 30 };
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 8000);
      let j;
      try {
        const r = await fetch('https://valhalla1.openstreetmap.de/route?json=' + encodeURIComponent(JSON.stringify(q)), { signal: ctl.signal });
        if (!r.ok) throw Object.assign(new Error('HTTP ' + r.status), { nodata: r.status === 400 });
        j = await r.json();
      } finally { clearTimeout(timer); }
      const out = [];
      for (const leg of (j.trip && j.trip.legs) || []) { // the line comes packed: steps of latitude and longitude, 6 decimals
        const s = leg.shape || '', hs = Array.isArray(leg.elevation) ? leg.elevation : [], step = leg.elevation_interval || 30;
        let run = 0, prev = null;
        for (let i = 0, lat = 0, lon = 0; i < s.length;) {
          for (let k = 0; k < 2; k++) {
            let r = 0, sh = 0, c;
            do { c = s.charCodeAt(i++) - 63; r |= (c & 31) << sh; sh += 5; } while (c >= 32 && i < s.length);
            const dv = r & 1 ? ~(r >> 1) : r >> 1;
            if (k === 0) lat += dv; else lon += dv;
          }
          const p = [lon / 1e6, lat / 1e6];
          if (prev) run += dist(prev, p);
          prev = p;
          let e = null;
          if (hs.length) { const x = Math.min(hs.length - 1, run / step), k = Math.floor(x), f = x - k; e = hs[k] + ((k + 1 < hs.length ? hs[k + 1] : hs[k]) - hs[k]) * f; } // heights come at even steps along the line
          else e = groundEle(p[0], p[1]);
          out.push([p[0], p[1], e == null ? null : +e.toFixed(1)]);
        }
      }
      if (out.length < 2) throw Object.assign(new Error('no line'), { nodata: true });
      return out;
    },
  },
};
// BRouter first, however slow: it is the one that knows the gated forest roads walkers use (Valhalla's road net
// leaves out 楠溪林道, the classic way in to Yushan, and no setting brings it back). The spare is asked only when
// BRouter cannot be reached or gives no answer in time; its line is marked so the user is told it may go round.
const tripRouter = {
  credit: '沿步道連線：BRouter（備援 Valhalla），步道資料 © OpenStreetMap 貢獻者',
  async route(a, b) {
    try { return await TRIP_ROUTERS.brouter.route(a, b); }
    catch (e) {
      if (e && e.nodata) throw e; // it knows no way there
      const line = await TRIP_ROUTERS.valhalla.route(a, b);
      line.spare = true;
      return line;
    }
  },
};
let trips = store.get('trips', []); // [{ id, name, date: 'YYYY-MM-DD' or '', pace, days: [{ start: 'HH:MM', pts: [[lon, lat, height, 1 when reached by a straight line]] }] }]
let trip = trips.find((t) => t.id === store.get('tripId', '')) || null;
let tripDay = 0;
const tripEdit = { mode: '', sel: -1, busy: false, tapAt: 0, straight: false }; // straight: the next stretch is a straight line, for ways the trail data does not have // mode: '' | 'draw' | 'cut'
let tripMarks = [];
// A day also keeps `via`: the places in pts of the points that were tapped, in order, and `lock`: the last point that
// came from a file (-1 when none). Tapped points after `lock` can be moved or taken out at any time; the line between
// two of them is worked out again. A file's own line is never worked out again.
function tripNewDay() { return { start: '06:00', pts: [], via: [], lock: -1 }; }
function tripDayFix(d) { // days kept by the first trial version have no via: their line counts as one from a file
  if (!Array.isArray(d.via)) { d.lock = d.pts.length - 1; d.via = d.pts.length ? [d.pts.length - 1] : []; }
  if (typeof d.lock !== 'number') d.lock = -1;
}
for (const t of trips) t.days.forEach(tripDayFix);

function tripSave() {
  if (!store.set('trips', trips)) toast('儲存空間不足，行程沒有存下來。', 6000);
  store.set('tripId', trip ? trip.id : '');
}

/* ---------- walking time ---------- */
// The line at even steps, with smoothed heights and the hours from the start at every step. null for less than a line.
function tripWalk(pts, pace) {
  const m = pts.length;
  if (m < 2) return null;
  const cum = new Float64Array(m);
  for (let i = 1; i < m; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  const total = cum[m - 1];
  if (!(total > 1)) return null;
  const step = Math.max(25, total / 4000), n = Math.max(2, Math.ceil(total / step) + 1);
  const pos = [], ele = [], rec = []; // rec: the recorded time at each step, where the line comes from a file with times
  for (let k = 0, j = 0; k < n; k++) {
    const dd = Math.min(total, k * step);
    while (j < m - 2 && cum[j + 1] < dd) j++;
    const a = pts[j], b = pts[j + 1], f = cum[j + 1] > cum[j] ? (dd - cum[j]) / (cum[j + 1] - cum[j]) : 0;
    const lon = a[0] + (b[0] - a[0]) * f, lat = a[1] + (b[1] - a[1]) * f;
    let e = a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * f : null;
    if (e == null) e = groundEle(lon, lat); // a stretch without heights: the terrain's, where it is loaded
    pos.push([lon, lat, dd]); ele.push(e);
    rec.push(typeof a[5] === 'number' && typeof b[5] === 'number' && b[5] >= a[5] && b[5] - a[5] <= TRIP_GAP ? a[5] + (b[5] - a[5]) * f : null);
  }
  let lastE = ele.find((e) => e != null); if (lastE == null) lastE = 0;
  for (let k = 0; k < n; k++) { if (ele[k] == null) ele[k] = lastE; else lastE = ele[k]; }
  const sm = ele.map((e, k) => { let s = 0, c = 0; for (let q = Math.max(0, k - 3); q <= Math.min(n - 1, k + 3); q++) { s += ele[q]; c++; } return s / c; }); // GPS heights jitter
  const time = new Float64Array(n);
  let up = 0, down = 0, timed = 0;
  for (let k = 1; k < n; k++) {
    const dh = pos[k][2] - pos[k - 1][2], de = sm[k] - sm[k - 1];
    if (de > 0) up += de; else down -= de;
    const dt = rec[k] != null && rec[k - 1] != null ? rec[k] - rec[k - 1] : -1;
    if (dt >= 0 && dt <= TRIP_GAP) { time[k] = time[k - 1] + dt / 3600; timed += dh; } // as it was walked, rests and all
    else time[k] = time[k - 1] + pace * (dh / TRIP_FLAT + (de > 0 ? de / TRIP_UP : -de / TRIP_DOWN));
  }
  return { pos, ele: sm, time, hours: time[n - 1], up, down, total, timed: timed > total / 2 }; // timed: most of it goes by the file's own times
}
function tripSpan(h) { const m = Math.round(h * 60); return (m >= 60 ? Math.floor(m / 60) + ' 小時 ' : '') + (m % 60 || m < 60 ? (m % 60) + ' 分' : ''); }
function tripDate(k) { // the date of day k as a Date at midnight, or null while the first day has no date
  if (!trip || !trip.date) return null;
  const d = new Date(trip.date + 'T00:00');
  if (isNaN(d)) return null;
  d.setDate(d.getDate() + k);
  return d;
}
function tripClock(start, hours) { // 'HH:MM' + hours -> 'HH:MM', with the days it runs over
  const p = (start || '06:00').split(':'), m = Math.round((+p[0] * 60 + +p[1]) + hours * 60), day = Math.floor(m / 1440), r = m - day * 1440;
  return String(Math.floor(r / 60)).padStart(2, '0') + ':' + String(r % 60).padStart(2, '0') + (day ? `（+${day} 天）` : '');
}

/* ---------- the day's timetable: its tapped points with the time each is reached ---------- */
let tripNamesAsked = false;
function tripPlaceName(p) { // a summit, hut or camp known to the app within 200 m; '' when none
  if (!peaks.list) {
    if (!tripNamesAsked) { tripNamesAsked = true; loadPeaks().then(() => { if (!peaks.list) return; tripDraw(); if (!$('sheet-route').hidden && !$('route-pane-trip').hidden) tripRender(); }); }
    return '';
  }
  let best = '', bm = 200;
  for (const q of peaks.list) {
    if (q[4] === 3 || !q[3] || Math.abs(q[1] - p[1]) > 0.003 || Math.abs(q[0] - p[0]) > 0.003) continue; // not water sources
    const m = dist(q, p);
    if (m < bm) { bm = m; best = q[3]; }
  }
  return best;
}
// A point's own name is kept on the point: [lon, lat, height, 1 when reached by a straight line, name].
function tripNameOf(p) { return (p && typeof p[4] === 'string' && p[4]) || ''; }
function tripCarryName(from, to) { const nm = tripNameOf(from); if (nm && to) { if (to.length < 4) to[3] = 0; to[4] = nm; } } // a point worked out again keeps the name of the one it replaces
function tripSetName(p, nm) { if (nm && p && !tripNameOf(p)) { if (p.length < 4) p[3] = 0; p[4] = String(nm).trim().slice(0, 20); } } // a name that came with the point, e.g. from a search
function tripAskName(d, i) {
  const p = d.pts[i];
  if (!p) return;
  const v = prompt('這個點的名稱（留空白就不取名）', tripNameOf(p) || tripPlaceName(p));
  if (v == null) return;
  const name = v.trim().slice(0, 20);
  if (p.length < 4) p[3] = 0;
  if (name) p[4] = name; else if (p.length > 5) p[4] = 0; else p.length = 4;
  tripChanged(); tripBar();
}
function tripStops(d, w) { // [{ h: hours from the start, km, ele, label }] for the start, every tapped point and the end
  const P = d.pts, n = P.length, cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(P[i - 1], P[i]);
  const named = []; P.forEach((p, i) => { if (tripNameOf(p)) named.push(i); }); // named places on a line from a file are stops too
  const idx = Array.from(new Set([0].concat(d.via, named, [n - 1]))).filter((i) => i >= 0 && i < n).sort((a, b) => a - b);
  const step = w.pos.length > 1 ? w.pos[1][2] - w.pos[0][2] : 1;
  return idx.map((i) => {
    const k = Math.min(w.pos.length - 1, Math.round(cum[i] / step)), j = d.via.indexOf(i), name = tripNameOf(P[i]) || tripPlaceName(P[i]);
    const tag = i === 0 ? '起點' : i === n - 1 ? '終點' : '';
    const num = j >= 0 && i > d.lock ? `第 ${d.lock >= 0 ? j : j + 1} 點` : '經過點';
    return { i, h: w.time[k], km: cum[i] / 1000, ele: Math.round(w.ele[k]), label: tag ? tag + (name ? '・' + name : '') : name || num };
  });
}

/* ---------- on the map ---------- */
function tripDraw() {
  const src = map.getSource('trip');
  tripMarks.forEach((m) => m.remove()); tripMarks = [];
  if (!src) return;
  const fs = [];
  const only = trip && tripEdit.mode === 'draw' ? tripDay : -1; // while one day is drawn the other days stay out of the way
  if (trip) trip.days.forEach((d, k) => {
    if (only >= 0 && k !== only) return;
    // Lines of different days often share a trail (up one day, down the next). Each day's line is drawn a few pixels to
    // the right of its own direction, by a different amount a day: side by side whichever way the two run, and a day
    // that goes out and back on one trail shows both ways.
    const c = TRIP_COL[k % TRIP_COL.length], o = 2 + (k % 3) * 3;
    let run = [], st = -1;
    const flush = () => { if (run.length > 1) fs.push({ type: 'Feature', properties: { c, s: st, o }, geometry: { type: 'LineString', coordinates: run.map((p) => [p[0], p[1]]) } }); };
    for (let i = 1; i < d.pts.length; i++) { // stretches along a trail and straight stretches are drawn apart
      const s = d.pts[i][3] === 1 ? 1 : 0;
      if (s !== st) { flush(); run = [d.pts[i - 1]]; st = s; }
      run.push(d.pts[i]);
    }
    flush();
    // The start, the tapped points and the end carry their name: the one given, or that of a summit, hut or camp there.
    const shown = new Set([0].concat(d.via, [d.pts.length - 1]));
    d.pts.forEach((p, i) => {
      const nm = tripNameOf(p) || (shown.has(i) ? tripPlaceName(p) : '');
      if (!nm) return;
      const el = document.createElement('div');
      el.className = 'tripname'; el.textContent = nm; el.style.borderColor = c;
      tripMarks.push(new maplibregl.Marker({ element: el, anchor: 'top', offset: [0, 18], opacityWhenCovered: '1' }).setLngLat([p[0], p[1]]).addTo(map));
    });
    if (d.pts.length) {
      const el = document.createElement('div');
      el.className = 'tripday' + (k === tripDay ? ' on' : ''); el.textContent = String(k + 1); el.style.background = c;
      el.addEventListener('click', (e) => { // the day's flag picks the day, also while drawing
        e.stopPropagation(); tripEdit.tapAt = Date.now();
        if (tripEdit.busy || k === tripDay) return;
        tripDay = k; tripEdit.sel = -1; tripBar(); tripDraw(); if (!$('sheet-route').hidden) tripRender();
        if (tripEdit.mode === 'draw') toast(`現在改的是第 ${k + 1} 天。`);
      });
      tripMarks.push(new maplibregl.Marker({ element: el, anchor: 'bottom', opacityWhenCovered: '1' }).setLngLat([d.pts[0][0], d.pts[0][1]]).addTo(map));
    }
  });
  if (trip && tripEdit.mode === 'draw') { // the tapped points of the day being drawn: drag one to move it, tap it to take it out
    const d = trip.days[tripDay];
    d.via.forEach((i, j) => {
      const p = d.pts[i];
      if (!p || i <= d.lock) return;
      const el = document.createElement('div');
      el.className = 'tripvia' + (j === d.via.length - 1 ? ' last' : '') + (j === tripEdit.sel ? ' sel' : '');
      el.textContent = String(d.lock >= 0 ? j : j + 1); el.style.borderColor = TRIP_COL[tripDay % TRIP_COL.length];
      const mk = new maplibregl.Marker({ element: el, draggable: true, opacityWhenCovered: '1' }).setLngLat([p[0], p[1]]).addTo(map);
      let dragged = 0;
      mk.on('dragstart', () => { dragged = 1; tripEdit.tapAt = Date.now() + 1500; });
      mk.on('dragend', () => { const c = mk.getLngLat(); tripEdit.tapAt = Date.now(); setTimeout(() => { dragged = 0; }, 400); tripEdit.sel = -1; tripRebuild(j, [c.lng, c.lat]); });
      el.addEventListener('click', (e) => {
        e.stopPropagation(); tripEdit.tapAt = Date.now();
        if (dragged || tripEdit.busy) return;
        tripEdit.sel = tripEdit.sel === j ? -1 : j; // a tap picks the point: the bar then offers to take it out
        tripBar(); tripDraw();
      });
      tripMarks.push(mk);
    });
  }
  src.setData({ type: 'FeatureCollection', features: fs });
}
// Planning looks straight down, north up. The place can be far away and much higher than what the map shows now:
// its terrain is not loaded yet and the camera would keep the old ground height and end up inside the mountain (a
// blank screen). So the map first goes there from high up, and comes down once the height of the ground is known.
// While a line is drawn the place the map is centred on, and with it the cross, is shown where bird's-eye view shows
// it: two thirds of the way down the screen. So the cross stays put whichever view is used.
function tripPad(low) { return { top: low ? Math.round(map.getContainer().clientHeight * (2 * BIRD_Y - 1)) : 0, bottom: 0, left: 0, right: 0 }; }
function tripGo(center, zoom, whole) { // whole: a view of a whole line, centred in the middle of the screen
  if (real.on) setRealView(false);
  setFollow(0); setBird(false);
  const padding = tripPad(tripEdit.mode === 'draw' && !whole);
  const seq = ++fitSeq, t0 = Date.now();
  const put = () => {
    const g = is3d ? groundEle(center[0], center[1]) : 0;
    map.setCenterClampedToGround(false);
    map.jumpTo({ center, zoom: g == null ? Math.min(zoom, 12) : zoom, pitch: 0, bearing: 0, elevation: g || 0, padding });
    map.setCenterClampedToGround(true);
    return g != null;
  };
  const again = () => { // the height known at first may be a coarse one: set the view again as better ones arrive
    if (seq !== fitSeq || Date.now() - t0 > 10000) return; // a touch on the map raises fitSeq: the user has taken over
    const g = is3d ? groundEle(center[0], center[1]) : 0;
    if (g != null && Math.abs(g - (map.transform.elevation || 0)) > 20 || map.getZoom() < zoom - 0.01) put();
    setTimeout(again, 500);
  };
  put(); setTimeout(again, 500);
}
function tripBox(P) { // the view that holds all of these points
  let w = 180, e = -180, s = 90, n = -90;
  for (const p of P) { if (p[0] < w) w = p[0]; if (p[0] > e) e = p[0]; if (p[1] < s) s = p[1]; if (p[1] > n) n = p[1]; }
  const box = map.getContainer(), wPx = Math.max(120, box.clientWidth - 110), hPx = Math.max(120, box.clientHeight - 230); // room for the buttons and the bar
  const lat = (s + n) / 2, mx = (e - w) * RAD * EARTH_R * Math.cos(lat * RAD), my = (n - s) * RAD * EARTH_R;
  const mpp = Math.max(mx / wPx, my / hPx, 0.5);
  return { center: [(w + e) / 2, lat], zoom: Math.min(15.5, Math.log2(40075016.686 * Math.cos(lat * RAD) / (512 * mpp))) };
}
function tripFit() {
  if (!trip) return;
  const P = [].concat(...trip.days.map((d) => d.pts));
  if (!P.length) return;
  const v = tripBox(P);
  tripGo(v.center, v.zoom, true);
}
// The map goes to the chosen day's line: to go on drawing, to where the drawing stopped; to cut it, the whole line.
function tripShowDay(toEnd) {
  const P = trip.days[tripDay].pts;
  if (!P.length) return;
  const last = P[P.length - 1];
  if (P.length === 1 || toEnd) {
    const flat = map.getPitch() < 1 && !birdOn && !real.on;
    if (flat && map.getZoom() >= 12 && map.getBounds().contains([last[0], last[1]])) return; // already where the next point goes
    tripGo([last[0], last[1]], Math.min(16, Math.max(map.getZoom(), 14)));
    return;
  }
  const v = tripBox(P);
  tripGo(v.center, v.zoom, true);
}

/* ---------- the sheet ---------- */
function tripPane(which) {
  const t = which === 'trip';
  store.set('routePane', t ? 'trip' : 'lib');
  $('route-pane-lib').hidden = t; $('route-pane-trip').hidden = !t;
  for (const b of $('route-seg').children) b.classList.toggle('on', (b.dataset.pane === 'trip') === t);
  if (t) tripRender(); else drawProfile();
}
function tripRender() {
  $('trip-none').hidden = !!trip; $('trip-open').hidden = !trip;
  if (!trip) {
    const box = $('trip-list');
    box.textContent = '';
    if (!trips.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '還沒有行程。按下方「新行程」。'; box.append(p); }
    for (const t of trips) {
      const b = document.createElement('button'), n = document.createElement('b'), s = document.createElement('span');
      b.type = 'button'; b.className = 'tday';
      n.textContent = t.name;
      const km = t.days.reduce((a, d) => { for (let i = 1; i < d.pts.length; i++) a += dist(d.pts[i - 1], d.pts[i]); return a; }, 0);
      s.textContent = `${t.days.length} 天・${(km / 1000).toFixed(1)} km` + (t.date ? '・' + t.date.replace(/-/g, '/') + ' 出發' : '・日期未定');
      b.append(n, s);
      b.addEventListener('click', () => { trip = t; t.days.forEach(tripDayFix); tripDay = 0; tripSave(); tripRender(); tripDraw(); tripFit(); });
      box.append(b);
    }
    return;
  }
  if (tripDay >= trip.days.length) tripDay = trip.days.length - 1;
  $('trip-name').textContent = trip.name;
  $('trip-date').value = trip.date || '';
  $('trip-pace').value = String(trip.pace || 1);
  const box = $('trip-days');
  box.textContent = '';
  let km = 0, up = 0, hrs = 0;
  trip.days.forEach((d, k) => {
    const row = document.createElement('div'), n = document.createElement('b'), tm = document.createElement('input'), s = document.createElement('span');
    row.className = 'tday' + (k === tripDay ? ' on' : ''); row.style.borderLeftColor = TRIP_COL[k % TRIP_COL.length];
    const dt = tripDate(k);
    n.textContent = `第 ${k + 1} 天` + (dt ? `　${dt.getMonth() + 1}/${dt.getDate()}（${'日一二三四五六'[dt.getDay()]}）` : '');
    tm.type = 'time'; tm.value = d.start || '06:00'; tm.setAttribute('aria-label', '起登時間');
    tm.addEventListener('click', (e) => e.stopPropagation());
    tm.addEventListener('change', () => { d.start = tm.value || '06:00'; tripSave(); tripRender(); });
    const w = tripWalk(d.pts, trip.pace || 1);
    if (w) {
      km += w.total; up += w.up; hrs += w.hours;
      s.textContent = `${(w.total / 1000).toFixed(1)} km　↑${Math.round(w.up)}　↓${Math.round(w.down)} m　${w.timed ? '依 GPX 記錄 ' : '步行 '}${tripSpan(w.hours)}${w.timed ? '（含休息）' : ''}　${tripClock(d.start, w.hours)} 到`;
    } else s.textContent = '還沒有路線';
    row.append(n, tm, s);
    if (w) { // the day as a timetable
      const tb = document.createElement('div');
      tb.className = 'tplan';
      for (const st of tripStops(d, w)) {
        const c = [tripClock(d.start, st.h), st.label, st.km.toFixed(1) + ' km', st.ele + ' m'].map((x) => { const e = document.createElement('i'); e.textContent = x; return e; });
        c[1].className = 'nm'; // a tap on the place gives it a name
        c[1].addEventListener('click', (e) => { e.stopPropagation(); tripAskName(d, st.i); });
        tb.append(...c);
      }
      row.append(tb);
    }
    row.addEventListener('click', () => { // the day's own box of buttons comes into view: the tap visibly did something
      tripDay = k; tripRender(); tripDraw();
      $('trip-day-title').parentElement.scrollIntoView({ block: 'start', behavior: 'smooth' });
    });
    box.append(row);
  });
  const d = trip.days[tripDay], has = d.pts.length > 1;
  $('trip-day-title').textContent = `第 ${tripDay + 1} 天的路線`;
  $('trip-draw').textContent = has ? '接著畫線' : '在地圖上畫線';
  $('trip-cut').disabled = !has; $('trip-nav').disabled = !has;
  tripPickList();
  $('trip-day-del').textContent = has ? '清除這天路線' : '刪除這一天';
  $('trip-day-del').disabled = !has && trip.days.length < 2;
  $('trip-add').disabled = trip.days.length >= TRIP_MAX_DAYS;
  $('trip-sum').textContent = km ? `全程 ${trip.days.length} 天：${(km / 1000).toFixed(1)} km，爬升 ${Math.round(up)} m，步行共 ${tripSpan(hrs)}（不含休息）。` : '';
}
function tripChanged() { tripSave(); tripDraw(); if (!$('sheet-route').hidden) tripRender(); }

/* ---------- drawing on the map, and cutting a line into days ---------- */
function tripBar() {
  const on = !!tripEdit.mode;
  $('trip-bar').hidden = !on; $('trip-cross').hidden = !on;
  if (on) tripCrossPut();
  document.body.classList.toggle('tripedit', on); renderPick();
  if (!on) return;
  const d = trip.days[tripDay], draw = tripEdit.mode === 'draw';
  let km = 0;
  for (let i = 1; i < d.pts.length; i++) km += dist(d.pts[i - 1], d.pts[i]);
  const sel = draw && tripEdit.sel >= 0 && tripEdit.sel < d.via.length && d.via[tripEdit.sel] > d.lock;
  if (!sel) tripEdit.sel = -1;
  $('trip-bar-info').textContent = tripEdit.busy ? '沿步道連線中…（最多約 15 秒）' : sel ? `已選第 ${d.lock >= 0 ? tripEdit.sel : tripEdit.sel + 1} 點：點地圖在它後面插入新點，拖動可移位` : draw ? `第 ${tripDay + 1} 天　${(km / 1000).toFixed(1)} km` : '點路線上的過夜點';
  $('trip-pt-del').hidden = !sel; $('trip-pt-no').hidden = !sel; $('trip-pt-name').hidden = !sel; $('trip-pt-del').disabled = tripEdit.busy;
  $('trip-line').hidden = !draw || sel; $('trip-line').textContent = tripEdit.straight ? '改沿路' : '改直線'; // the label says what the next press does
  $('trip-undo').hidden = !draw || sel; $('trip-undo').disabled = tripEdit.busy || !d.via.length || d.via[d.via.length - 1] <= d.lock;
  $('trip-here').disabled = tripEdit.busy;
  $('trip-done').textContent = draw ? '完成' : '取消';
}
function tripMode(mode) {
  tripEdit.mode = trip ? mode : ''; tripEdit.busy = false; tripEdit.sel = -1; tripEdit.straight = false;
  if (tripEdit.mode) {
    openSheet('');
    if (real.on) setRealView(false);
    if (birdOn) setBird(false);
    if (map.getPitch() > 0) map.jumpTo({ pitch: 0 }); // straight down: a tap lands where it is meant
    if (mode === 'draw' && !map.getPadding().top) { const pd = tripPad(true), bx = map.getContainer(), c = map.unproject([bx.clientWidth / 2, pd.top + (bx.clientHeight - pd.top) / 2]); map.jumpTo({ center: c, padding: pd }); } // the cross goes down to its place; the map stays as it is
    const d = trip.days[tripDay], prev = trip.days[tripDay - 1];
    if (mode === 'draw' && !d.pts.length && prev && prev.pts.length) { // a new day sets out from where the last one ended
      { const q = prev.pts[prev.pts.length - 1].slice(); if (q[3] === 1) q[3] = 0; d.pts.push(q); } d.via = [0]; d.lock = -1;
    }
    tripShowDay(mode === 'draw');
    const dots = d.via.some((i) => i > d.lock);
    toast(mode === 'draw' ? (dots ? '點地圖加下一個點。先點一下有編號的圓點，可在它後面插入新點、取名、拖動或刪除。' : d.pts.length ? '點地圖加下一個點，會從這天路線的終點接過去。' : '點地圖上的出發點，再點下一個地點。') : '點路線上要過夜的地方，後面的路線會變成下一天。', 6000);
  }
  tripBar(); tripDraw();
  if (!tripEdit.mode && !birdOn && map.getPadding().top) { const box = map.getContainer(), c = map.unproject([box.clientWidth / 2, box.clientHeight / 2]); map.jumpTo({ center: c, padding: tripPad(false) }); } // drawing is over: the middle of the screen is the centre again
  if (!tripEdit.mode && trip) { tripSave(); }
}
// The line from one place to the next: along the trails, or straight where asked or where no trail is known.
async function tripSeg(from, to, straight) { // -> { pts: the points after `from`, why: said when it had to be straight }
  let line = null, why = '';
  if (!straight) try {
    line = await tripRouter.route(from, to);
    if (dist(line[0], from) > TRIP_SNAP || dist(line[line.length - 1], to) > TRIP_SNAP) { line = null; why = '這附近沒有步道資料，這一段以直線相連。'; }
  } catch (e) { why = e && e.nodata ? '這附近沒有步道資料，這一段以直線相連。' : '連不上路徑服務，這一段以直線相連。'; }
  if (line) {
    const spare = line.spare;
    if (line.length > 1 && dist(line[0], from) < 2) line.shift();
    return { pts: line, why: spare ? '主要路徑服務沒有回應，這一段由備援連線，遇到管制林道可能繞路。不對的話請復原後再點一次。' : '' };
  }
  const e = groundEle(to[0], to[1]);
  return { pts: [[to[0], to[1], e == null ? null : Math.round(e), 1]], why };
}
async function tripAddPoint(p, name) {
  const d = trip.days[tripDay];
  if (tripEdit.busy) return;
  const to = [+p[0].toFixed(6), +p[1].toFixed(6)];
  if (!d.pts.length) { d.pts.push([to[0], to[1], groundEle(to[0], to[1])]); tripSetName(d.pts[0], name); d.via = [0]; d.lock = -1; tripSave(); tripBar(); tripDraw(); return; }
  const from = d.pts[d.pts.length - 1], own = trip, day = tripDay;
  if (dist(from, to) < 5) return;
  tripEdit.busy = true; tripBar();
  const r = await tripSeg(from, to, tripEdit.straight);
  tripEdit.busy = false;
  if (trip !== own || tripDay !== day || tripEdit.mode !== 'draw') { tripBar(); return; } // left while the answer was on its way
  for (const q of r.pts) d.pts.push(q);
  d.via.push(d.pts.length - 1);
  tripSetName(d.pts[d.pts.length - 1], name);
  if (r.why) toast(r.why, 5000);
  tripSave(); tripBar(); tripDraw();
}
// Tapped point j of the day moves to p, or is taken out when p is null; the line to its neighbours is worked out again.
async function tripRebuild(j, p) {
  const d = trip.days[tripDay], v = d.via, P = d.pts, last = v.length - 1, own = trip, day = tripDay;
  tripEdit.sel = -1;
  if (tripEdit.busy || j < 0 || j > last || v[j] <= d.lock) { tripBar(); tripDraw(); return; }
  if (!p && v.length === 1) { d.pts = []; d.via = []; d.lock = -1; tripSave(); tripBar(); tripDraw(); return; }
  const lo = j > 0 ? v[j - 1] : -1, hi = j < last ? v[j + 1] : P.length - 1;
  const a = lo >= 0 ? P[lo] : null, b = j < last ? P[hi] : null;
  const straight = (i0, i1) => i1 - i0 === 1 && P[i1][3] === 1; // a stretch that was straight stays straight
  let mid = [], at = -1, why = '';
  const keepName = p ? tripNameOf(P[v[j]]) : '';
  tripEdit.busy = true; tripBar();
  if (p) {
    const to = [+p[0].toFixed(6), +p[1].toFixed(6)];
    if (a) { const r = await tripSeg(a, to, straight(lo, v[j])); mid = r.pts; why = r.why; }
    else mid = [[to[0], to[1], groundEle(to[0], to[1])]];
    at = mid.length - 1;
    if (b) { const r = await tripSeg(mid[at], b, straight(v[j], hi)); mid = mid.concat(r.pts); why = why || r.why; }
  } else if (a && b) { const r = await tripSeg(a, b, false); mid = r.pts; why = r.why; }
  tripEdit.busy = false;
  if (trip !== own || tripDay !== day || d.pts !== P || d.via !== v) { tripBar(); tripDraw(); return; }
  if (keepName && at >= 0) { const q = mid[at]; if (q.length < 4) q[3] = 0; q[4] = keepName; }
  if (b && mid.length) tripCarryName(b, mid[mid.length - 1]); // the next tapped point is replaced by the end of the new line
  const start = lo + 1, end = b ? (mid.length ? hi : hi - 1) : P.length - 1; // with nothing new in front of it, the next tapped point stays as it is
  const delta = mid.length - (end - start + 1);
  P.splice(start, end - start + 1, ...mid);
  d.via = v.slice(0, j).concat(p ? [start + at] : [], v.slice(j + 1).map((x) => x + delta));
  if (P.length && P[0][3] === 1) P[0][3] = 0; // the first point is not reached by anything
  if (why) toast(why, 5000);
  tripSave(); tripBar(); tripDraw();
}
// A new tapped point right after tapped point j: the line from j to the new point and on to the next one.
async function tripInsert(j, p, name) {
  const d = trip.days[tripDay], v = d.via, P = d.pts, own = trip, day = tripDay;
  if (tripEdit.busy) return;
  if (j < 0 || j >= v.length - 1) { tripEdit.sel = -1; return tripAddPoint(p, name); } // after the last one: simply the next point
  const lo = v[j], hi = v[j + 1], to = [+p[0].toFixed(6), +p[1].toFixed(6)];
  if (dist(P[lo], to) < 5 || dist(P[hi], to) < 5) return;
  tripEdit.busy = true; tripBar();
  const r1 = await tripSeg(P[lo], to, tripEdit.straight), r2 = await tripSeg(r1.pts[r1.pts.length - 1], P[hi], false);
  tripEdit.busy = false;
  if (trip !== own || tripDay !== day || d.pts !== P || d.via !== v || tripEdit.mode !== 'draw') { tripBar(); tripDraw(); return; }
  const mid = r1.pts.concat(r2.pts), delta = mid.length - (hi - lo);
  tripCarryName(P[hi], mid[mid.length - 1]);
  tripSetName(mid[r1.pts.length - 1], name);
  P.splice(lo + 1, hi - lo, ...mid);
  d.via = v.slice(0, j + 1).concat([lo + r1.pts.length], v.slice(j + 1).map((x) => x + delta));
  tripEdit.sel = j + 1; // the new point stays picked: it can be dragged, taken out, or followed by another
  if (r1.why || r2.why) toast(r1.why || r2.why, 5000);
  tripSave(); tripBar(); tripDraw();
}
function tripUndo() { // the last tapped point goes
  const d = trip.days[tripDay];
  if (tripEdit.busy || !d.via.length) return;
  tripRebuild(d.via.length - 1, null);
}
function tripCut(p) {
  let best = null;
  trip.days.forEach((d, k) => d.pts.forEach((q, i) => { const m = dist(q, p); if (!best || m < best.m) best = { m, k, i }; }));
  const tol = Math.max(60, 36 * 40075016 * Math.cos(p[1] * RAD) / (512 * 2 ** map.getZoom())); // a finger's width on the screen
  if (!best || best.m > tol) { toast('請點在路線上。'); return; }
  const d = trip.days[best.k];
  if (best.i < 1 || best.i > d.pts.length - 2) { toast('過夜點要在路線中間，不能在頭尾。'); return; }
  if (trip.days.length >= TRIP_MAX_DAYS) { toast(`最多 ${TRIP_MAX_DAYS} 天。`); return; }
  const i = best.i, rest = d.pts.slice(i).map((q, j) => { if (j) return q; const c = q.slice(); if (c[3] === 1) c[3] = 0; return c; }), v = d.via, lock = d.lock;
  const next = { start: '06:00', pts: rest, via: v.filter((x) => x > i).map((x) => x - i), lock: i < lock ? lock - i : -1 };
  if (i >= lock) next.via.unshift(0);
  if (rest.length > 1 && typeof rest[1][5] === 'number') { // the new day sets out when the recording went on: after the night, that is the next point's time
    const s = typeof rest[0][5] === 'number' && rest[1][5] - rest[0][5] <= TRIP_GAP ? rest[0][5] : rest[1][5], t = new Date(s * 1000);
    next.start = String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0');
  }
  d.pts.length = i + 1;
  d.via = i <= lock ? [i] : v.filter((x) => x < i).concat([i]);
  d.lock = Math.min(lock, i);
  trip.days.splice(best.k + 1, 0, next);
  tripDay = best.k + 1;
  toast(`已切開：第 ${best.k + 1} 天在這裡過夜，後面是第 ${best.k + 2} 天。`, 5000);
  tripMode('');
  tripChanged();
}
function tripTap(p, name) { // one tap, whichever way it arrived; name: what the place is called, when that is known
  if (!tripEdit.mode || !trip) return;
  const now = Date.now();
  if (now - tripEdit.tapAt < 450) return;
  tripEdit.tapAt = now;
  if (tripEdit.mode === 'cut') tripCut(p);
  else if (tripEdit.sel >= 0) tripInsert(tripEdit.sel, p, name); // with a point picked, the new one goes in right after it
  else tripAddPoint(p, name);
}
map.on('click', (e) => tripTap([e.lngLat.lng, e.lngLat.lat]));
{ // a short touch that does not move counts as a tap, in case the map does not report it
  const box = map.getCanvasContainer();
  let t0 = null;
  box.addEventListener('touchstart', (e) => { t0 = e.touches.length === 1 && !(e.target.closest && e.target.closest('.maplibregl-marker')) ? { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() } : null; }, { passive: true });
  box.addEventListener('touchmove', (e) => { if (t0 && Math.hypot(e.touches[0].clientX - t0.x, e.touches[0].clientY - t0.y) > 10) t0 = null; }, { passive: true });
  box.addEventListener('touchend', () => {
    const t = t0; t0 = null;
    if (!t || !tripEdit.mode || Date.now() - t.t > 600) return;
    const r = box.getBoundingClientRect(), c = map.unproject([t.x - r.left, t.y - r.top]);
    tripTap([c.lng, c.lat]);
  }, { passive: true });
}

/* ---------- a day's line from a file or from the chosen route ---------- */
function tripThin(pts) {
  const out = [];
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i];
    if (!out.length || i === pts.length - 1 || dist(out[out.length - 1], p) >= TRIP_THIN) {
      const q = [p[0], p[1], p[2] == null ? null : p[2]];
      if (typeof p[3] === 'number' && p[3] > 1e11) { q[3] = 0; q[4] = 0; q[5] = Math.round(p[3] / 1000); } // a file's point carries the time it was recorded: [.., .., .., 0, name or 0, seconds]
      out.push(q);
    }
  }
  return out;
}
function tripSetDayLine(pts, name, wpts) {
  const d = trip.days[tripDay];
  if (d.pts.length > 1 && !confirm(`第 ${tripDay + 1} 天已經有路線，要換成「${name}」？`)) return;
  d.pts = tripThin(pts); d.lock = d.pts.length - 1; d.via = [d.lock];
  // The file's named marks (waypoints) become names of the nearest points of the line, when within 100 m of it:
  // they then show on the map and in the day's timetable, each with the time it is reached.
  const hhmm = (s) => { const t = new Date(s * 1000); return String(t.getHours()).padStart(2, '0') + ':' + String(t.getMinutes()).padStart(2, '0'); };
  if (typeof d.pts[0][5] === 'number') d.start = hhmm(d.pts[0][5]); // the day sets out when the recording did
  let named = 0;
  for (const w of wpts || []) {
    const nm = String(w[2] || '').trim().slice(0, 20);
    if (!nm) continue;
    let bi = -1, bm = 100;
    d.pts.forEach((p, i) => { if (Math.abs(p[1] - w[1]) < 0.002 && Math.abs(p[0] - w[0]) < 0.002) { const m = dist(p, w); if (m < bm) { bm = m; bi = i; } } });
    if (bi >= 0 && !tripNameOf(d.pts[bi])) { d.pts[bi][3] = 0; d.pts[bi][4] = nm; named++; }
  }
  tripChanged(); tripFit();
  toast(`已放進第 ${tripDay + 1} 天` + (named ? `，帶入 ${named} 個地點名稱` : '') + (typeof d.pts[0][5] === 'number' ? '，時間依 GPX 的記錄' : '') + '。整趟一條線的話，按「切過夜點」分成多天。', 6000);
}

/* ---------- wiring ---------- */
$('trip-credit').textContent = tripRouter.credit + '。畫線需要網路；步行時間不含休息。';
$('route-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) tripPane(b.dataset.pane); });
document.querySelector('#tabs [data-sheet=route]').addEventListener('click', () => { if (!$('sheet-route').hidden) tripPane(store.get('routePane', 'lib')); });
$('trip-new').addEventListener('click', () => {
  const name = (prompt('行程名稱', '') || '').trim().slice(0, 30);
  if (!name) return;
  trip = { id: Date.now() + '-' + Math.random().toString(36).slice(2, 7), name, date: '', pace: 1, days: [tripNewDay()] };
  trips.unshift(trip); tripDay = 0;
  tripChanged();
});
$('trip-ren').addEventListener('click', () => {
  const name = (prompt('行程名稱', trip.name) || '').trim().slice(0, 30);
  if (name) { trip.name = name; tripChanged(); }
});
$('trip-close').addEventListener('click', () => { tripMode(''); trip = null; tripChanged(); });
$('trip-del').addEventListener('click', () => {
  if (!confirm(`刪除行程「${trip.name}」？`)) return;
  tripMode('');
  trips = trips.filter((t) => t !== trip); trip = null;
  tripChanged();
});
$('trip-date').addEventListener('change', () => { trip.date = $('trip-date').value || ''; tripChanged(); });
$('trip-pace').addEventListener('change', () => { trip.pace = +$('trip-pace').value || 1; tripChanged(); });
$('trip-add').addEventListener('click', () => {
  if (trip.days.length >= TRIP_MAX_DAYS) return;
  trip.days.push(tripNewDay()); tripDay = trip.days.length - 1;
  tripChanged();
});
$('trip-fit').addEventListener('click', () => { tripFit(); openSheet(''); });
$('trip-draw').addEventListener('click', () => tripMode('draw'));
$('trip-cut').addEventListener('click', () => tripMode('cut'));
// A day's line from a GPX: one already in 我的路線, or a file on the phone.
function tripPickList() {
  const box = $('trip-pick-list');
  box.textContent = '';
  if ($('trip-pick').hidden) return;
  if (!library.length) { const p = document.createElement('p'); p.className = 'empty'; p.textContent = '「我的路線」裡還沒有路線。'; box.append(p); return; }
  for (const r of library) {
    const b = document.createElement('button'), n = document.createElement('b'), s = document.createElement('span');
    b.type = 'button'; b.className = 'tday';
    n.textContent = r.name; s.textContent = `${r.km} km` + (r.up != null ? `　爬升 ${r.up} m` : '');
    b.append(n, s);
    b.addEventListener('click', () => { $('trip-pick').hidden = true; tripSetDayLine(r.pts, r.name, r.wpts); });
    box.append(b);
  }
}
$('trip-add-gpx').addEventListener('click', () => { $('trip-pick').hidden = !$('trip-pick').hidden; tripPickList(); if (!$('trip-pick').hidden) $('trip-pick').scrollIntoView({ block: 'nearest' }); });
for (const id of ['trip-gpx', 'trip-gpx-all']) $(id).addEventListener('change', async (ev) => {
  const f = ev.target.files[0];
  ev.target.value = '';
  if (!f || !trip) return;
  try { const data = parseGpx(await f.text()); $('trip-pick').hidden = true; tripSetDayLine(data.pts, data.name || f.name.replace(/\.gpx$/i, ''), data.wpts); }
  catch (e) { toast(/\.gpx$/i.test(f.name) ? '無法載入：' + e.message : `「${f.name}」不是 GPX 檔。`, 5000); } // the file window cannot be relied on to hide other kinds of file
});
$('trip-nav').addEventListener('click', () => {
  const d = trip.days[tripDay];
  if (d.pts.length < 2) return;
  setRoute({ name: `${trip.name} 第 ${tripDay + 1} 天`, pts: d.pts.map((p) => p.slice(0, 3)) });
  store.del('routeId');
  tripPane('lib');
  toast('已選為路線，按「開始導航」就能用。');
});
$('trip-day-del').addEventListener('click', () => {
  const d = trip.days[tripDay];
  if (d.pts.length > 1) { if (!confirm(`清除第 ${tripDay + 1} 天的路線？`)) return; d.pts = []; d.via = []; d.lock = -1; }
  else if (trip.days.length > 1) { trip.days.splice(tripDay, 1); tripDay = Math.max(0, tripDay - 1); }
  tripChanged();
});
$('trip-undo').addEventListener('click', tripUndo);
$('trip-pt-del').addEventListener('click', () => { if (tripEdit.sel >= 0) tripRebuild(tripEdit.sel, null); });
$('trip-pt-name').addEventListener('click', () => { const d = trip.days[tripDay]; if (tripEdit.sel >= 0) tripAskName(d, d.via[tripEdit.sel]); });
$('trip-pt-no').addEventListener('click', () => { tripEdit.sel = -1; tripBar(); tripDraw(); });
$('trip-line').addEventListener('click', () => { tripEdit.straight = !tripEdit.straight; tripBar(); toast(tripEdit.straight ? '接下來每一段用直線相連。' : '接下來每一段沿道路或步道連線。'); });
// The cross marks the place the map is centred on. Bird's-eye view shows that place two thirds of the way down the
// screen (by the map's padding), so the cross goes there too: a place found by search is then under the cross.
function tripCrossAt() {
  const box = map.getContainer(), pd = map.getPadding(), W = box.clientWidth, H = box.clientHeight;
  return [pd.left + (W - pd.left - pd.right) / 2, pd.top + (H - pd.top - pd.bottom) / 2];
}
function tripCrossPut() { const c = tripCrossAt(), s = $('trip-cross').style; s.left = c[0] + 'px'; s.top = c[1] + 'px'; }
map.on('move', () => { if (tripEdit.mode) tripCrossPut(); });
$('trip-here').addEventListener('click', () => { // the cross: exact, and the finger is not in the way
  const c = map.unproject(tripCrossAt());
  tripEdit.tapAt = 0;
  // A place found by search sits under the cross: the point takes the place's name and its exact position.
  const found = sim && simName && dist(sim, [c.lng, c.lat]) < 150;
  tripTap(found ? [sim[0], sim[1]] : [c.lng, c.lat], found ? simName : '');
});
$('trip-done').addEventListener('click', () => { tripMode(''); openSheet('route'); tripPane('trip'); });

{
  const ready = () => {
    const round = { 'line-join': 'round', 'line-cap': 'round' };
    map.addSource('trip', { type: 'geojson', data: EMPTY });
    map.addLayer({ id: 'trip-case', type: 'line', source: 'trip', layout: round, paint: { 'line-color': '#fff', 'line-width': 7, 'line-opacity': 0.9, 'line-offset': ['get', 'o'] } });
    map.addLayer({ id: 'trip', type: 'line', source: 'trip', filter: ['!=', ['get', 's'], 1], layout: round, paint: { 'line-color': ['get', 'c'], 'line-width': 4, 'line-offset': ['get', 'o'] } });
    map.addLayer({ id: 'trip-straight', type: 'line', source: 'trip', filter: ['==', ['get', 's'], 1], paint: { 'line-color': ['get', 'c'], 'line-width': 4, 'line-dasharray': [1.2, 1.2], 'line-offset': ['get', 'o'] } });
    map.getContainer().appendChild($('trip-cross'));
    tripDraw();
  };
  if (map.getSource('route')) ready(); else map.on('load', ready);
}
