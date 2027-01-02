'use strict';
/* 登山 3D 導航 — MapLibre GL JS, no build step. */

// Shown on the map. major.minor.patch: 0.x while the app is still being tested; minor goes up with a new feature
// (patch back to 0), patch with a correction only. Raise it with every release, together with the three ?v= in index.html.
const APP_VERSION = 'v0.21.0-beta23';
const $ = (id) => document.getElementById(id);
const RAD = Math.PI / 180;
const EARTH_R = 6371008.8;
const TILE_CACHE = 'tiles-v1'; // must match TILES in sw.js
const OFF_ROUTE_M = 50;
const TW = { w: 119.3, e: 122.1, s: 21.8, n: 25.4 };

const BASES = {
  rudy: {
    name: '台灣・魯地圖',
    url: 'https://tile.happyman.idv.tw/map/moi_osm/{z}/{x}/{y}.png',
    maxzoom: 18,
    attr: '© <a href="https://rudy.basecamp.tw/taiwan_topo.html" target="_blank">魯地圖</a>、OpenStreetMap、內政部',
  },
  photo: {
    name: '台灣・正射影像',
    url: 'https://wmts.nlsc.gov.tw/wmts/PHOTO2/default/GoogleMapsCompatible/{z}/{y}/{x}',
    maxzoom: 19,
    attr: '© 內政部國土測繪中心',
  },
  topo: {
    name: '全球・OpenTopoMap',
    url: 'https://a.tile.opentopomap.org/{z}/{x}/{y}.png',
    maxzoom: 17,
    attr: '© <a href="https://opentopomap.org" target="_blank">OpenTopoMap</a> (CC-BY-SA)、OpenStreetMap',
  },
};
const DEM_URL = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const DEM_MAXZ = 13;

const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
  del(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } },
};
// Once: display settings kept from earlier versions go back to the defaults, so that every device looks like a
// freshly installed app. Routes, recordings, the nickname and the team are not touched.
// Text size chosen in the settings: every size in style.css is multiplied by --fs, and so are the names drawn on
// the map's own canvas.
const FONT_K = { std: 1, big: 1.15, huge: 1.3 };
let fontK = 1;
function setFont(v) { fontK = FONT_K[v] || 1.3; document.documentElement.style.setProperty('--fs', fontK); }
setFont(store.get('font', 'huge')); // extra large unless chosen otherwise: older hikers found the text too small
if (store.get('prefsV', 0) < 71) {
  for (const k of ['base', 'tint', 'contrast', 'shade', 'is3d', 'teamFar', 'teamTrails', 'teamNameSet']) store.del(k);
  store.set('prefsV', 71);
}

/* ---------- small helpers ---------- */
function dist(a, b) { // metres between [lon,lat] points
  const dLat = (b[1] - a[1]) * RAD, dLon = (b[0] - a[0]) * RAD;
  const s = Math.sin(dLat / 2) ** 2 + Math.cos(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_R * Math.asin(Math.min(1, Math.sqrt(s)));
}
function bearing(a, b) {
  const y = Math.sin((b[0] - a[0]) * RAD) * Math.cos(b[1] * RAD);
  const x = Math.cos(a[1] * RAD) * Math.sin(b[1] * RAD) - Math.sin(a[1] * RAD) * Math.cos(b[1] * RAD) * Math.cos((b[0] - a[0]) * RAD);
  return (Math.atan2(y, x) / RAD + 360) % 360;
}
function destPoint(p, brgDeg, d) { // point d metres from p in direction brgDeg
  const b = brgDeg * RAD;
  return [p[0] + d * Math.sin(b) / (EARTH_R * Math.cos(p[1] * RAD)) / RAD, p[1] + d * Math.cos(b) / EARTH_R / RAD];
}
function cumAscent(pts, thr) { // cumulative climb with hysteresis, ignores noise below thr metres
  const out = new Float64Array(pts.length);
  let ref = null, acc = 0;
  for (let i = 0; i < pts.length; i++) {
    const e = pts[i][2];
    if (e != null && isFinite(e)) {
      if (ref == null) ref = e;
      else if (e - ref >= thr) { acc += e - ref; ref = e; }
      else if (ref - e >= thr) ref = e;
    }
    out[i] = acc;
  }
  return out;
}
function inTaiwan(lon, lat) { return lon >= TW.w && lon <= TW.e && lat >= TW.s && lat <= TW.n; }
function lineFeature(pts) {
  return { type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: pts.map((p) => [p[0], p[1]]) } };
}
const EMPTY = { type: 'FeatureCollection', features: [] };
function escXml(s) { return String(s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c])); }

let toastTimer = 0;
function toast(msg, ms = 3500) {
  const t = $('toast');
  t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms);
}

/* ---------- map ---------- */
const style = {
  version: 8,
  sources: {
    dem: { type: 'raster-dem', tiles: [DEM_URL], tileSize: 256, maxzoom: DEM_MAXZ, encoding: 'terrarium', attribution: '地形：AWS Terrain Tiles、山名、山屋、營地、水源：© OpenStreetMap 貢獻者（水源僅供參考，可能乾涸）' },
  },
  transition: { duration: 0, delay: 0 }, // paint changes apply at once; a fade left the cached ground textures half-way
  layers: [{ id: 'bg', type: 'background', paint: { 'background-color': '#dfe6dc' } }],
  sky: {
    'sky-color': '#7fb0e6', 'horizon-color': '#e4edf5', 'fog-color': '#e4edf5',
    'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.5, 'fog-ground-blend': 0.2, 'atmosphere-blend': 0,
  },
};
for (const [id, b] of Object.entries(BASES)) {
  style.sources[id] = { type: 'raster', tiles: [b.url], tileSize: 256, maxzoom: b.maxzoom, attribution: b.attr };
  style.layers.push({ id, type: 'raster', source: id, layout: { visibility: 'none' }, paint: id === 'photo' ? {} : { 'raster-contrast': ({ hi: 0.35, max: 0.55 })[store.get('contrast', 'hi')] || 0, 'raster-saturation': ({ hi: 0.45, max: 0.8 })[store.get('contrast', 'hi')] || 0 } });
}
// Ground colour over the base map (under the relief shading): a plain green wash, or the aerial photo shown faintly.
const TINT = { off: null, g2: ['green', 0.5], p2: ['photo', 0.65], h2: ['relief', 0.6] };
let tintPref = store.get('tint', 'off'); // default: the base map as it is, nothing laid over it
tintPref = { g1: 'g2', p1: 'p2', h1: 'h2' }[tintPref] || tintPref; // the fainter variants are gone: the contrast setting thins the wash
if (!(tintPref in TINT)) tintPref = 'off';
style.layers.push({ id: 'tint-green', type: 'background', layout: { visibility: 'none' }, paint: { 'background-color': '#6cc04a', 'background-opacity': 0.3 } });
// its own source, limited to level 15: enough for a colour wash, and the same levels the offline download saves
const TINT_MAXZ = 15;
style.sources.phototint = { type: 'raster', tiles: [BASES.photo.url], tileSize: 256, maxzoom: TINT_MAXZ, attribution: BASES.photo.attr };
style.layers.push({ id: 'tint-photo', type: 'raster', source: 'phototint', layout: { visibility: 'none' }, paint: { 'raster-opacity': 0.4, 'raster-saturation': 0.5, 'raster-fade-duration': 0 } });
// Colour by height (green lowlands, yellow, brown, grey summits), from its own copy of the elevation tiles.
style.sources.dem3 = { type: 'raster-dem', tiles: [DEM_URL], tileSize: 256, maxzoom: DEM_MAXZ, encoding: 'terrarium' };
style.layers.push({
  id: 'tint-relief', type: 'color-relief', source: 'dem3', layout: { visibility: 'none' },
  paint: {
    'color-relief-opacity': 0.6,
    'color-relief-color': ['interpolate', ['linear'], ['elevation'], 0, '#8fd07f', 500, '#a2d47c', 1200, '#c6dc86', 2000, '#e6de92', 2800, '#ecc584', 3400, '#d6a274', 3800, '#cdbdb4', 3952, '#f4f4f4'],
  },
});
// Contrast. A colour wash laid over the map lightens its lines and letters as much as it colours the paper. So for more
// contrast the wash is made thinner and its colours deeper by the same measure: white paper ends up the same colour as
// before, while lines keep more of their darkness. The base map image itself is given more contrast as well.
const RELIEF_STOPS = [[0, '#8fd07f'], [500, '#a2d47c'], [1200, '#c6dc86'], [2000, '#e6de92'], [2800, '#ecc584'], [3400, '#d6a274'], [3800, '#cdbdb4'], [3952, '#f4f4f4']];
const CONTRAST = { std: [0, 1, 0], hi: [0.35, 0.6, 0.45], max: [0.55, 0.45, 0.8] }; // [contrast of the base image, share of the wash opacity kept, added colour strength of the base image: its roads are told apart by colour]
let contrastPref = store.get('contrast', 'hi');
if (!(contrastPref in CONTRAST)) contrastPref = 'hi';
function reliefRamp(a0, a1) {
  const out = ['interpolate', ['linear'], ['elevation']];
  for (const [h, hex] of RELIEF_STOPS) {
    const c = [1, 3, 5].map((i) => {
      const t = parseInt(hex.slice(i, i + 2), 16) / 255;
      return Math.round(255 * Math.min(1, Math.max(0, (a0 * t + a1 - a0) / a1)));
    });
    out.push(h, `rgb(${c[0]},${c[1]},${c[2]})`);
  }
  return out;
}
function applyContrast() {
  for (const id of Object.keys(BASES)) if (id !== 'photo' && map.getLayer(id)) { map.setPaintProperty(id, 'raster-contrast', CONTRAST[contrastPref][0]); map.setPaintProperty(id, 'raster-saturation', CONTRAST[contrastPref][2]); }
  applyTint();
}
function applyTint() {
  const t = TINT[tintPref];
  const relief = t && t[0] === 'relief' && activeBase !== 'photo';
  map.setLayoutProperty('tint-relief', 'visibility', relief ? 'visible' : 'none');
  if (relief) {
    const a1 = t[1] * CONTRAST[contrastPref][1];
    map.setPaintProperty('tint-relief', 'color-relief-color', reliefRamp(t[1], a1));
    map.setPaintProperty('tint-relief', 'color-relief-opacity', a1);
  }
  const photo = t && t[0] === 'photo' && activeBase !== 'photo'; // pointless on top of the photo itself
  map.setLayoutProperty('tint-green', 'visibility', t && t[0] === 'green' && activeBase !== 'photo' ? 'visible' : 'none');
  map.setLayoutProperty('tint-photo', 'visibility', photo ? 'visible' : 'none');
  // the plain washes are simply thinned for more contrast
  if (t && t[0] === 'green') map.setPaintProperty('tint-green', 'background-opacity', t[1] * CONTRAST[contrastPref][1]);
  if (photo) map.setPaintProperty('tint-photo', 'raster-opacity', t[1] * CONTRAST[contrastPref][1]);
}
// Relief shading on top of the base map: slopes facing away from the north-west light are darkened.
// Its own copy of the elevation source: sharing one with the 3D terrain gives artefacts.
const SHADE = { off: 0, mid: 0.45, strong: 0.85 };
let shadePref = store.get('shade', 'mid');
style.sources.dem2 = { type: 'raster-dem', tiles: [DEM_URL], tileSize: 256, maxzoom: DEM_MAXZ, encoding: 'terrarium' };
style.layers.push({
  id: 'hills', type: 'hillshade', source: 'dem2',
  layout: { visibility: shadePref === 'off' ? 'none' : 'visible' },
  paint: {
    'hillshade-exaggeration': SHADE[shadePref] || 0.45, 'hillshade-illumination-direction': 315, 'hillshade-illumination-anchor': 'map',
    'hillshade-shadow-color': '#1d2b3a', 'hillshade-highlight-color': '#ffffff', 'hillshade-accent-color': '#33402f',
  },
});

const view = store.get('view', { c: [120.957, 23.47], z: 12.5, b: 0 });
const map = new maplibregl.Map({
  container: 'map', style, center: view.c, zoom: view.z, bearing: view.b, pitch: 60,
  maxPitch: 85, attributionControl: false, maxTileCacheSize: 300,
});
window._map = map;
map.addControl(new maplibregl.NavigationControl({ showZoom: false, visualizePitch: true }), 'top-right');
map.addControl(new maplibregl.ScaleControl({ maxWidth: 110, unit: 'metric' }), 'bottom-left');
map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');
map.on('error', () => { /* missing tiles while offline are expected */ });

let is3d = store.get('is3d', true);
let basePref = store.get('base', 'auto');
let activeBase = null;

function resolveBase() {
  if (basePref !== 'auto') return basePref;
  // The Rudy map is in Chinese: a phone set to another language gets OpenTopoMap in Taiwan as well.
  const c = map.getCenter();
  return inTaiwan(c.lng, c.lat) && /^zh\b/i.test(navigator.language || 'zh') ? 'rudy' : 'topo';
}
function applyBase() {
  const want = resolveBase();
  if (want !== activeBase) {
    activeBase = want;
    for (const id of Object.keys(BASES)) map.setLayoutProperty(id, 'visibility', id === want ? 'visible' : 'none');
    applyTint();
  }
}
function set3d(on, animate = true) {
  is3d = on; store.set('is3d', on);
  map.setTerrain(on ? { source: 'dem', exaggeration: 1 } : null);
  if (animate) map.easeTo({ pitch: on ? 60 : 0, duration: 600 });
  $('opt-3d').checked = on;
}

/* ---------- overlay canvas on top of the map: summit names are drawn on it ---------- */
const ghost = { canvas: null, ctx: null };
function terrainEle(lon, lat) {
  try {
    const e = map.queryTerrainElevation([lon, lat]); // absolute metres in MapLibre 5; 0 where the tile is not loaded yet
    return e != null && isFinite(e) && e !== 0 ? e : null;
  } catch (err) { return null; }
}
/* Ground height read straight from the elevation tiles. The map can only answer for terrain tiles it has loaded
   for the current view, and in real view the tile under the camera is often not one of them. */
const dem = { tiles: new Map(), max: 80, version: 0 };
function demTile(z, x, y) {
  const key = z + '/' + x + '/' + y;
  let t = dem.tiles.get(key);
  if (t) {
    if (t.failed && Date.now() - t.failed > 30000) dem.tiles.delete(key); else return t;
  }
  t = { data: null, failed: 0 };
  dem.tiles.set(key, t);
  if (dem.tiles.size > dem.max) dem.tiles.delete(dem.tiles.keys().next().value);
  const img = new Image();
  img.crossOrigin = 'anonymous';
  img.onload = () => {
    try {
      const cv = document.createElement('canvas');
      cv.width = cv.height = 256;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, 256, 256);
      t.data = ctx.getImageData(0, 0, 256, 256).data;
      dem.version++;
      map.triggerRepaint();
    } catch (e) { t.failed = Date.now(); }
  };
  img.onerror = () => { t.failed = Date.now(); };
  img.src = DEM_URL.replace('{z}', z).replace('{x}', x).replace('{y}', y);
  return t;
}
function demSample(lon, lat, z, spread) { // highest value within `spread` pixels; null until the tile has arrived
  const n = 2 ** z;
  const fx = (lon + 180) / 360 * n, fy = (1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * n;
  const x = Math.floor(fx), y = Math.floor(fy);
  const t = demTile(z, x, y);
  if (!t.data) return null;
  const px = Math.floor((fx - x) * 256), py = Math.floor((fy - y) * 256);
  let best = -Infinity;
  for (let dy = -spread; dy <= spread; dy++) {
    for (let dx = -spread; dx <= spread; dx++) {
      const i = (Math.max(0, Math.min(255, py + dy)) * 256 + Math.max(0, Math.min(255, px + dx))) * 4;
      const e = t.data[i] * 256 + t.data[i + 1] + t.data[i + 2] / 256 - 32768;
      if (e > best) best = e;
    }
  }
  return best;
}
function groundEle(lon, lat) { // never lower than any terrain model the map might be drawing here
  const v = [demSample(lon, lat, DEM_MAXZ, 1), demSample(lon, lat, 11, 0), terrainEle(lon, lat)].filter((e) => e != null);
  return v.length ? Math.max(...v) : null;
}

const HID_Z = 12; // elevation tile zoom for line-of-sight checks: about 35 m per pixel
function drawGhost(matrix) {
  const cv = ghost.canvas, ctx = ghost.ctx;
  const box = map.getContainer();
  const W = box.clientWidth, H = box.clientHeight, dpr = Math.min(window.devicePixelRatio || 1, 2);
  if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
    cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, W, H);
  const m = matrix.length ? matrix : (matrix.defaultProjectionData && matrix.defaultProjectionData.mainMatrix); // takes mercator 0..1 coordinates
  if (!m) return;
  const cl = map.transform.getCameraLngLat(), cam = { lon: cl.lng, lat: cl.lat, alt: map.transform.getCameraAltitude() };
  // any tilted 3D view shows the summits too: bird's-eye, and the view of a place found by search
  if (real.on || (is3d && map.getPitch() > 40)) drawPeaks(ctx, m, W, H, cam, false);
  else if (map.getZoom() >= FLAT_MIN_ZOOM) drawPeaks(ctx, m, W, H, cam, true); // ordinary map: huts and camps only
}
window._drawGhost = drawGhost;

/* ---------- names in real view: the nearest few named peaks, huts and camps that are on screen and not behind a ridge ---------- */
const peaks = { list: null, asked: null, sel: [], key: '', at: 0 };
const PEAK_RANGE = 40000, PEAK_NEAR = 80;
// by kind: 0 peak, 1 hut, 2 camp, 3 water. Huts and camps share one allowance, and only the high ones count.
const KIND_MAX = [10, 4, 4, 4], KIND_RANGE = [40000, 15000, 15000, 8000], KIND_MIN_H = [1000, 1000, 1500, 500], KIND_GRP = [0, 1, 1, 2];
KIND_MAX[0] = [6, 10, 15].includes(store.get('peakN', 10)) ? store.get('peakN', 10) : 10; // summits named at once: chosen in the settings
const FLAT_MAX = 14, FLAT_RANGE = 30000, FLAT_MIN_ZOOM = 11.5; // huts and camps on the ordinary map
const KIND_COL = [['#b71c1c', '#7f0000'], ['#0d47a1', '#0b3270'], ['#1b5e20', '#124116'], ['#00838f', '#005f69']], KIND_WORD = ['山峰', '山屋', '營地', '水源'];
function loadPeaks() { // [[lon, lat, height or 0, name, kind]], from OpenStreetMap; peaks have no kind
  if (peaks.asked) return peaks.asked;
  const huts = fetch('huts.json').then((r) => r.json()).catch(() => []);
  peaks.asked = fetch('peaks.json').then((r) => r.json()).then((a) => huts.then((h) => { peaks.list = a.concat(h); peaks.key = ''; map.triggerRepaint(); }))
    .catch(() => { setTimeout(() => { peaks.asked = null; }, 30000); });
  return peaks.asked;
}
function projectPt(m, x, y, z, W, H) {
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (cw <= 1e-6) return null;
  return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * 0.5 + 0.5) * W, (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * 0.5) * H];
}
function pickPeaks(m, W, H, cam0, flat) {
  let cam = cam0;
  if (flat) { const c = map.getCenter(); cam = { lon: c.lng, lat: c.lat, alt: cam0.alt }; } // nearest to the middle of the map first
  const kx = RAD * EARTH_R * Math.cos(cam.lat * RAD), ky = RAD * EARTH_R;
  const dLat = PEAK_RANGE / ky, dLon = PEAK_RANGE / kx, cand = [];
  for (const p of peaks.list) {
    if (Math.abs(p[1] - cam.lat) > dLat || Math.abs(p[0] - cam.lon) > dLon) continue;
    const d = Math.hypot((p[0] - cam.lon) * kx, (p[1] - cam.lat) * ky);
    if (flat ? !p[4] || d > FLAT_RANGE : d > PEAK_RANGE || d < PEAK_NEAR) continue;
    if (sim && simName && Math.hypot((p[0] - sim[0]) * kx, (p[1] - sim[1]) * ky) < 60) continue; // the chosen place carries its own name
    cand.push([d, p]);
  }
  cand.sort((a, b) => a[0] - b[0]);
  const sel = [], n = [0, 0, 0];
  let checked = 0;
  for (const [d, p] of cand) {
    const kind = p[4] || 0, grp = KIND_GRP[kind];
    if (!flat && (n[grp] >= KIND_MAX[kind] || d > KIND_RANGE[kind])) continue;
    const g = demSample(p[0], p[1], HID_Z, kind ? 0 : 1);
    if (!p[2] && g == null) continue; // height not known yet
    if (!p[6] && (p[2] || g) < KIND_MIN_H[kind]) continue; // listed height, or the terrain's where none is listed; p[6]: always shown
    // a summit is the highest point around; a hut or a camp sits on the ground as drawn
    let e = kind ? (g != null ? g : p[2]) : Math.max(p[2] || 0, g != null ? g : 0);
    if (!is3d) e = 0; // the map is drawn flat
    const mc = maplibregl.MercatorCoordinate.fromLngLat([p[0], p[1]], e);
    const s = projectPt(m, mc.x, mc.y, mc.z, W, H);
    if (!s || s[0] < 0 || s[0] > W || s[1] < 0 || s[1] > H) continue;
    if (++checked > 60) break;
    if (flat) {
      const hh = p[2] || (g != null ? Math.round(g / 10) * 10 : 0);
      sel.push({ x: mc.x, y: mc.y, z: mc.z, lon: p[0], lat: p[1], kind, water: p[5], name: p[3], sub: (hh ? hh + ' m' : '') + (p[5] ? '・有取水點' : '') });
      if (sel.length >= FLAT_MAX) break;
      continue;
    }
    // is there ground above the line of sight between the camera and the summit?
    // A sample every 75 m or so: a sharp ridge in front stands above the line for only a few hundred metres of it,
    // and with wider steps a summit just behind such a ridge was named as if it stood on the ridge's near side.
    const steps = Math.max(6, Math.min(450, Math.round(d / 75)));
    let hidden = false;
    for (let i = 1; i < steps && !hidden; i++) {
      const t = i / steps; // 0 at the summit, 1 at the camera
      if (t * d < 200 || (1 - t) * d < 200) continue;
      const h = demSample(p[0] + (cam.lon - p[0]) * t, p[1] + (cam.lat - p[1]) * t, HID_Z, 0);
      if (h != null && h > e + (cam.alt - e) * t + 15) hidden = true;
    }
    if (hidden) continue;
    const h = p[2] || (kind && g != null ? Math.round(g / 10) * 10 : 0);
    sel.push({ x: mc.x, y: mc.y, z: mc.z, lon: p[0], lat: p[1], kind, water: p[5], name: p[3], sub: (h ? h + ' m' : '') + (p[5] ? (h ? '・' : '') + '有取水點' : '') }); // no distance: in a straight line it says little on a mountain
    n[grp]++;
    if (n[0] >= KIND_MAX[0] && n[1] >= KIND_MAX[1] && n[2] >= KIND_MAX[3]) break;
  }
  return sel;
}
function drawPeaks(ctx, m, W, H, cam, flat) {
  if (!peaks.list) { loadPeaks(); return; }
  const now = performance.now();
  const key = [cam.lon.toFixed(4), cam.lat.toFixed(4), Math.round(cam.alt / 5), Math.round(map.getBearing() / 2), Math.round(map.getPitch() / 2), W, H, dem.version, flat, is3d, real.zoom.toFixed(1)].join();
  if (key !== peaks.key) {
    if (now - peaks.at > 300) { peaks.key = key; peaks.at = now; peaks.sel = pickPeaks(m, W, H, cam, flat); }
    else { clearTimeout(peaks.again); peaks.again = setTimeout(() => map.triggerRepaint(), 320); }
  }
  const F = 'system-ui, -apple-system, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
  const K = fontK, LH = 38 * K; /* LH: the height of one name with its second line */
  const boxes = [];
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round'; ctx.setLineDash([]);
  for (const p of peaks.sel) { // nearest first, so a nearer name keeps the lower place
    if (p.kind && is3d) {
      // A hut, camp or water point stands on the ground exactly as the map draws it: that height changes with the
      // detail of the terrain loaded, and a mark placed at any other height seems to float when the view is tilted.
      const te = terrainEle(p.lon, p.lat);
      if (te != null) p.z = maplibregl.MercatorCoordinate.fromLngLat([p.lon, p.lat], te).z;
    }
    const s = projectPt(m, p.x, p.y, p.z, W, H);
    if (!s || s[0] < -50 || s[0] > W + 50 || s[1] < 0 || s[1] > H + 50) continue;
    // on the ordinary map a water point without a name of its own is only a drop: the word would be the same everywhere
    if (flat && p.kind === 3 && p.name === '水源') { boxes.push([s[0], s[1] - 38, 20, s, p, true]); continue; }
    ctx.font = '700 ' + 16 * K + 'px ' + F;
    const w = Math.max(ctx.measureText(p.name).width, 70 * K) + 10;
    const xMin = w / 2 + (real.on ? 56 : 4), xMax = W - w / 2 - 74; // keep clear of the height lever and the buttons
    const x0 = Math.max(xMin, Math.min(xMax, s[0]));
    const free = (x, top) => !boxes.some((b) => Math.abs(b[0] - x) < (b[2] + w) / 2 + 4 && Math.abs(b[1] - top) < LH);
    let x = x0, top = Math.max(4, s[1] - 24 - LH), found = false;
    // straight above the summit if there is room; otherwise higher, then to either side
    for (const dx of [0, 1, -1, 2, -2, 3, -3]) {
      const xx = x0 + dx * (w + 8);
      if (xx < xMin || xx > xMax) continue;
      for (let t = Math.max(4, s[1] - 24 - LH); t >= 4 && !found; t -= LH) if (free(xx, t)) { x = xx; top = t; found = true; }
      if (found) break;
    }
    if (!found) continue; // no room left for this name
    boxes.push([x, top, w, s, p]);
  }
  for (const [x, top, , s, p] of boxes) { // all the pointers first, so none runs across a name
    const col = KIND_COL[p.kind][0];
    ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 3.5;
    ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(x, top + LH); ctx.stroke();
    ctx.strokeStyle = col; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(x, top + LH); ctx.stroke();
    ctx.fillStyle = col; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath();
    const X = s[0], Y = s[1];
    if (p.kind === 1) { // hut: a house with a door
      ctx.moveTo(X, Y - 11); ctx.lineTo(X + 11, Y - 1); ctx.lineTo(X + 8, Y - 1); ctx.lineTo(X + 8, Y + 8);
      ctx.lineTo(X - 8, Y + 8); ctx.lineTo(X - 8, Y - 1); ctx.lineTo(X - 11, Y - 1); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.fillRect(X - 2.5, Y + 1, 5, 7);
      if (p.water) { // a small drop beside the house: water can be drawn here
        const x = X + 13, y = Y - 8;
        ctx.fillStyle = KIND_COL[3][0]; ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.5; ctx.beginPath();
        ctx.moveTo(x, y - 8); ctx.bezierCurveTo(x + 2, y - 4, x + 5, y - 1, x + 5, y + 1.5);
        ctx.arc(x, y + 1.5, 5, 0, Math.PI); ctx.bezierCurveTo(x - 5, y - 1, x - 2, y - 4, x, y - 8); ctx.closePath();
        ctx.fill(); ctx.stroke();
      }
    } else if (p.kind === 2) { // camp: a tent with its opening
      ctx.moveTo(X, Y - 10); ctx.lineTo(X + 12, Y + 8); ctx.lineTo(X - 12, Y + 8); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.beginPath(); ctx.moveTo(X, Y - 1); ctx.lineTo(X + 4.5, Y + 8); ctx.lineTo(X - 4.5, Y + 8); ctx.closePath(); ctx.fill();
    } else if (p.kind === 3) { // water: a drop
      ctx.moveTo(X, Y - 12); ctx.bezierCurveTo(X + 3, Y - 6, X + 8, Y - 2, X + 8, Y + 2);
      ctx.arc(X, Y + 2, 8, 0, Math.PI); ctx.bezierCurveTo(X - 8, Y - 2, X - 3, Y - 6, X, Y - 12); ctx.closePath();
      ctx.fill(); ctx.stroke();
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1.6; ctx.beginPath(); ctx.arc(X, Y + 2, 4.5, 0.15 * Math.PI, 0.6 * Math.PI); ctx.stroke();
    } else { ctx.arc(X, Y, 4, 0, 2 * Math.PI); ctx.fill(); ctx.stroke(); }
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 4;
  for (const [x, top, , , p, bare] of boxes) {
    if (bare) continue;
    ctx.font = '700 ' + 16 * K + 'px ' + F;
    ctx.strokeText(p.name, x, top + 16 * K); ctx.fillStyle = KIND_COL[p.kind][1]; ctx.fillText(p.name, x, top + 16 * K);
    ctx.font = '600 ' + 12 * K + 'px ' + F;
    ctx.strokeText(p.sub, x, top + 32 * K); ctx.fillStyle = '#222'; ctx.fillText(p.sub, x, top + 32 * K);
  }
}

/* ---------- position, compass, follow ---------- */
let fix = null;          // { p:[lon,lat], alt, acc, spd, t }
let heading = null;      // compass heading in degrees, null if unknown
let follow = 0;          // 0 off, 1 keep centred, 2 centred + map turned to heading
let watchId = null, firstFix = true, lastBearingAt = 0;

const meEl = document.createElement('div');
meEl.className = 'me';
meEl.innerHTML = '<div class="cone"></div><div class="dot"></div>';
// opacityWhenCovered: the library fades a marker to 20 % when it judges the terrain to be in front of it, and it
// often judges wrongly (terrain still loading, coarse far tiles): your own position must never fade away.
const meMarker = new maplibregl.Marker({ element: meEl, rotationAlignment: 'map', pitchAlignment: 'map', opacityWhenCovered: '1' });

function setFollow(mode) {
  const was = follow;
  follow = mode;
  const b = $('b-loc');
  b.textContent = mode === 2 ? '朝前' : mode === 1 ? '跟隨' : '定位';
  b.classList.toggle('on', mode > 0);
  if (fix && mode > 0) {
    const o = { center: fix.p, duration: 600 };
    if (mode === 2 && heading != null) o.bearing = heading;
    if (mode === 1 && was === 2) o.bearing = 0;
    if (map.getZoom() < 13) o.zoom = 15;
    map.easeTo(o);
  }
}
map.on('dragstart', () => { autoReal = false; if (follow) setFollow(0); });

const GPS_OPT = { enableHighAccuracy: true, maximumAge: 1000, timeout: 30000 };
let gpsDog = 0, gpsTries = 0;
function gpsStatus(s) { if (!fix) $('coords').textContent = s; }
// Inside the Android app the position comes from a native service that keeps running with the screen off.
const NATIVE_GPS = !!(window.Capacitor && typeof Capacitor.nativeCallback === 'function' &&
  (Capacitor.PluginHeaders || []).some((h) => h.name === 'BackgroundGeolocation'));
let nativeWatch = null;
function stopWatch() {
  if (watchId === 'native') {
    if (nativeWatch) Capacitor.nativePromise('BackgroundGeolocation', 'removeWatcher', { id: nativeWatch }).catch(() => {});
    nativeWatch = null;
  } else if (watchId != null) navigator.geolocation.clearWatch(watchId);
  watchId = null;
}
function startNativeGps() {
  gpsStatus('定位中…');
  watchId = 'native';
  const id = Capacitor.nativeCallback('BackgroundGeolocation', 'addWatcher', {
    backgroundTitle: '山友同行正在定位', backgroundMessage: '螢幕關閉時仍會持續記錄位置',
    requestPermissions: true, stale: false, distanceFilter: 0,
  }, (loc, err) => {
    if (err || !loc) { onGpsError({ code: err && err.code === 'NOT_AUTHORIZED' ? 1 : 2, message: (err && err.message) || '' }); return; }
    onFix({ coords: { longitude: loc.longitude, latitude: loc.latitude, altitude: loc.altitude, accuracy: loc.accuracy, speed: loc.speed, heading: loc.bearing }, timestamp: loc.time || Date.now() });
  });
  Promise.resolve(id).then((v) => { if (watchId === 'native') nativeWatch = v; }).catch(() => {});
}
function startGps() {
  if (watchId != null) return;
  if (NATIVE_GPS) { startNativeGps(); return; }
  if (!('geolocation' in navigator)) { toast('這支手機不支援定位'); gpsStatus('這支手機不支援定位'); return; }
  if (!window.isSecureContext) { toast('定位需要 https 連線'); gpsStatus('定位需要 https 連線'); return; }
  gpsStatus('定位中…');
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, GPS_OPT);
  // A quick coarse answer first: indoors the precise one can take a long time (or never comes).
  navigator.geolocation.getCurrentPosition((p) => { if (!fix) onFix(p); }, () => {}, { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 });
  // Some iOS home-screen apps never call back at all: start the watch again when nothing has arrived.
  clearTimeout(gpsDog);
  gpsDog = setTimeout(() => {
    if (fix || watchId == null) return;
    stopWatch();
    if (++gpsTries <= 3) { startGps(); gpsStatus(`定位中…（已等 ${gpsTries * 20} 秒，重試第 ${gpsTries} 次）`); }
    else { gpsTries = 0; gpsStatus('定位沒有回應（系統未回報位置，也未回報錯誤）'); toast('手機一直沒有回報位置。請確認定位服務已開啟，再按一次「定位」。', 9000); }
  }, 20000);
}
function onGpsError(err) {
  const detail = `代碼 ${err.code}` + (err.message ? `：${err.message}` : '');
  if (err.code === 1) {
    toast('定位權限被拒絕。請到手機的設定，允許這個 App 使用位置。', 8000);
    gpsStatus(`定位被拒絕（${detail}）`);
    stopWatch(); clearTimeout(gpsDog); setFollow(0);
  } else if (!fix) {
    gpsStatus(err.code === 3 ? `等不到位置，持續嘗試中（${detail}）` : `無法取得位置，持續嘗試中（${detail}）`);
    toast('還收不到 GPS 訊號，請到空曠處稍候…');
  }
}
function onFix(pos) {
  const c = pos.coords;
  fix = { p: [c.longitude, c.latitude], alt: c.altitude, acc: c.accuracy, spd: c.speed, t: pos.timestamp };
  meMarker.setLngLat(fix.p);
  if (firstFix) { meMarker.addTo(map); }
  if (heading == null && c.heading != null && !isNaN(c.heading) && c.speed > 0.5) {
    meEl.classList.add('has-heading'); meMarker.setRotation(c.heading);
  }
  $('s-alt').textContent = c.altitude != null ? Math.round(c.altitude) : '–';
  $('s-spd').textContent = c.speed != null && !isNaN(c.speed) ? (c.speed * 3.6).toFixed(1) : '–';
  $('s-acc').textContent = Math.round(c.accuracy);
  $('coords').textContent = `${c.latitude.toFixed(5)}°, ${c.longitude.toFixed(5)}°（WGS84）`;

  if (firstFix) {
    firstFix = false;
    if (autoReal && !real.on && !navOn && !document.querySelector('.sheet:not([hidden])')) {
      // Open straight into the bird's-eye view of where you stand. The map was somewhere else until now: go there
      // first and wait for the terrain of the place, without which the camera ends up in the ground.
      map.jumpTo({ center: fix.p, zoom: Math.max(map.getZoom(), 14) });
      const t0 = Date.now();
      const go = () => {
        if (!autoReal || real.on || navOn || !fix) return; // the user has started doing something else
        if (groundEle(fix.p[0], fix.p[1]) == null && Date.now() - t0 < 8000) { setTimeout(go, 300); return; }
        autoReal = false;
        birdseye();
      };
      setTimeout(go, 300);
    } else {
      autoReal = false;
      if (follow) map.flyTo({ center: fix.p, zoom: Math.max(map.getZoom(), 15), duration: 1200 });
    }
  } else if (follow) {
    // While the map keeps gliding after you it never takes up the ground height of the new place: after a jump from
    // the mountains to the plains the centre stayed 3900 m up, the camera kilometres too high and your own mark far
    // off the middle of the screen. Once the map has arrived, put the centre on the real ground.
    const c0 = map.getCenter(), te = is3d && !real.on ? terrainEle(fix.p[0], fix.p[1]) : null;
    if (te != null && Math.abs(map.transform.elevation - te) > 30 && Math.hypot((c0.lng - fix.p[0]) * 102000, (c0.lat - fix.p[1]) * 111000) < 200) {
      map.stop();
      map.setCenterClampedToGround(false);
      map.jumpTo({ center: fix.p, elevation: te, zoom: Math.max(map.getZoom(), 15) });
      map.setCenterClampedToGround(true);
    }
    const o = { center: fix.p, duration: 800, easing: (t) => t };
    if (follow === 2 && heading != null) o.bearing = heading;
    map.easeTo(o);
  }
  recordPoint();
  updateNav();
  if (typeof teamOnFix === 'function') teamOnFix(); // with the screen off timers are slowed down; positions still arrive
}

function onOrientation(e) {
  let h = null;
  const so = (screen.orientation && screen.orientation.angle) || window.orientation || 0;
  // angle between the phone's back camera and straight down: 0 = lying flat, 90 = held upright, >90 = pointing up
  let tilt = null;
  if (e.beta != null && e.gamma != null) tilt = Math.acos(Math.max(-1, Math.min(1, Math.cos(e.beta * RAD) * Math.cos(e.gamma * RAD)))) / RAD;
  if (typeof e.webkitCompassHeading === 'number' && !isNaN(e.webkitCompassHeading)) h = e.webkitCompassHeading + so; // iOS
  else if (e.absolute && e.alpha != null) {                                                                         // Android
    if (tilt != null && tilt > 50) { // held up: use the direction the back camera points
      const a = e.alpha * RAD, b = e.beta * RAD, g = e.gamma * RAD;
      const vx = -Math.cos(a) * Math.sin(g) - Math.sin(a) * Math.sin(b) * Math.cos(g);
      const vy = -Math.sin(a) * Math.sin(g) + Math.cos(a) * Math.sin(b) * Math.cos(g);
      h = Math.atan2(vx, vy) / RAD;
    } else h = 360 - e.alpha + so;                                                                                  // lying flat: top edge of the phone
  }
  if (h == null) return;
  h = (h % 360 + 360) % 360;
  heading = h;
  if (tilt != null) {
    real.h = real.h == null ? h : (real.h + (((h - real.h + 540) % 360) - 180) * 0.2 + 360) % 360;
    real.p = real.p == null ? tilt : real.p + (tilt - real.p) * 0.2;
  }
  meEl.classList.add('has-heading');
  meMarker.setRotation(h);
  if (follow === 2 && fix) {
    const now = Date.now();
    const d = Math.abs(((h - map.getBearing() + 540) % 360) - 180);
    if (now - lastBearingAt > 350 && d > 4) { lastBearingAt = now; map.easeTo({ bearing: h, center: fix.p, duration: 300, easing: (t) => t }); }
  }
}
// Open in real view once the first position arrives, unless the user has already started doing something else.
let autoReal = true;
document.addEventListener('click', (e) => {
  ensureCompass(); // iOS hands out the compass only after a tap: the first tap anywhere will do
  if (e.target.closest && e.target.closest('#side, #tabs')) autoReal = false;
}, true);
let compassAsked = false;
function ensureCompass() { // must be called from a tap: iOS only grants the compass after a user gesture
  if (compassAsked) return;
  compassAsked = true;
  const listen = () => {
    window.addEventListener('deviceorientationabsolute', onOrientation);
    window.addEventListener('deviceorientation', onOrientation);
  };
  const D = window.DeviceOrientationEvent;
  if (D && typeof D.requestPermission === 'function') {
    D.requestPermission().then((r) => { if (r === 'granted') listen(); }).catch(() => {});
  } else if (D) listen();
}

let audioCtx = null;
function ensureAudio() {
  try { audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)(); if (audioCtx.state === 'suspended') audioCtx.resume(); } catch (e) { /* no audio */ }
}
function alarm() {
  if (navigator.vibrate) navigator.vibrate([300, 150, 300]);
  if (!audioCtx) return;
  try {
    for (let k = 0; k < 2; k++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = 880; g.gain.value = 0.25;
      o.connect(g); g.connect(audioCtx.destination);
      o.start(audioCtx.currentTime + k * 0.4); o.stop(audioCtx.currentTime + k * 0.4 + 0.25);
    }
  } catch (e) { /* ignore */ }
}

/* ---------- real view: camera at your own position, looking where the phone points ---------- */
// man: the direction set by a finger on the screen ({ h, p }); ref: where the phone pointed when the finger let go
const real = { on: false, hover: false, eye: 15, h: null, p: null, raf: 0, t: 0, ground: null, anchor: null, key: '', man: null, ref: null, touching: false, zoom: 1 };
const EYE_HEIGHT = 15;   // metres above the terrain model, so its coarse grid does not block the view
const DEFAULT_FOV = 36.87, REAL_FOV = 55, REAL_FAR = 60000; // REAL_FAR: how far real view draws, metres
// the lever on the left lifts the eye straight up from your own position (log scale); at the bottom you stand on the ground
const HOVER_MIN = EYE_HEIGHT, HOVER_MAX = 3000, HOVER_FROM = 30; // from HOVER_FROM metres up it counts as looking from the air
let hoverH = EYE_HEIGHT;
// Zooming in real view is a longer lens from the same place: the field of view narrows, the camera does not move.
const REAL_ZOOM_MAX = 8;
function realFov() { return 2 * Math.atan(Math.tan(REAL_FOV * RAD / 2) / real.zoom) / RAD; }
function setRealZoom(z) {
  z = Math.max(1, Math.min(REAL_ZOOM_MAX, z));
  if (z < 1.04) z = 1;
  if (z === real.zoom) return;
  real.zoom = z; real.key = '';
  if (real.on) map.setVerticalFieldOfView(realFov());
  const el = $('real-zoom');
  el.hidden = !real.on || z === 1;
  el.textContent = (z < 10 ? z.toFixed(1) : Math.round(z)) + '× 還原';
}
function renderReal() {
  if (!real.on) return;
  real.raf = requestAnimationFrame(renderReal);
  const now = performance.now();
  // After a swipe the view keeps turning and slows down, like something with weight.
  if (real.vel && real.man && !real.touching) {
    const dt = Math.min(64, now - (real.velT || now));
    real.velT = now;
    real.man.h = ((real.man.h + real.vel.h * dt) % 360 + 360) % 360;
    real.man.p = Math.max(real.hover ? 5 : 25, Math.min(140, real.man.p + real.vel.p * dt));
    const f = Math.exp(-dt / REAL_GLIDE);
    real.vel.h *= f; real.vel.p *= f;
    if (Math.hypot(real.vel.h, real.vel.p) < 0.004) real.vel = null;
  }
  // every frame while a finger turns the view or it still glides: anything slower looks jerky under the finger
  if (now - real.t < (real.touching || real.vel ? 12 : 50)) return;
  real.t = now;
  const pos = viewPos() || real.anchor;
  const g = groundEle(pos[0], pos[1]);
  // rise at once so the camera is never under the surface; settle downwards gently
  if (g != null) real.ground = real.ground == null || g > real.ground ? g : real.ground + (g - real.ground) * 0.2;
  const ground = real.ground != null ? real.ground : (!sim && fix && fix.alt != null ? fix.alt : 0);
  // A finger on the screen has the last word, until the phone itself is clearly turned or tilted again.
  if (real.man && !real.touching && !real.vel && real.h != null) {
    if (!real.ref) real.ref = { h: real.h, p: real.p };
    else if (Math.abs(((real.h - real.ref.h + 540) % 360) - 180) > REAL_BACK_TURN || Math.abs(real.p - real.ref.p) > REAL_BACK_TILT) { real.man = null; real.ref = null; }
  }
  const brg = real.man ? real.man.h : real.h != null ? real.h : map.getBearing();
  let pitch = Math.max(real.hover ? 5 : 25, Math.min(140, real.man ? real.man.p : real.p != null ? real.p : map.getPitch()));
  if (Math.abs(pitch - 90) < 0.1) pitch = pitch < 90 ? 89.9 : 90.1; // exactly level has no ground point under the screen centre and never finishes loading
  const eye = real.eye;
  const key = [pos[0], pos[1], Math.round(ground), brg.toFixed(1), pitch.toFixed(1), Math.round(eye), real.zoom.toFixed(2)].join();
  if (key === real.key) return;
  real.key = key;
  // The map "centre" is a point on the line of sight, and MapLibre's near clipping plane sits at about 1/48 of the
  // camera-to-centre distance. The library's own centre is where the line of sight meets sea level: kilometres
  // away when looking level, so everything within hundreds of metres was clipped and the skirts of far tiles
  // showed as a striped wall. Keep the centre within 100 m; looking down, put it where the sight line meets the
  // ground so its height (used as the assumed height of tiles whose elevation is not loaded yet) is realistic.
  // High above the ground nothing is close, so the centre may sit further away (better depth precision).
  const camAlt = ground + eye, pr = pitch * RAD, dMax = Math.max(100, eye / 2);
  const D = pitch < 90 ? Math.min(dMax, eye / Math.max(Math.cos(pr), 1e-6)) : dMax;
  const tgt = destPoint(pos, brg, D * Math.sin(pr));
  const o = map.calculateCameraOptionsFromTo(new maplibregl.LngLat(pos[0], pos[1]), camAlt,
    new maplibregl.LngLat(tgt[0], tgt[1]), camAlt - D * Math.cos(pr));
  o.bearing = brg; o.pitch = pitch;
  map.jumpTo(o);
  document.body.style.setProperty('--brg', (-brg).toFixed(1) + 'deg'); // the compass needle, see style.css
  // MapLibre puts the far clipping plane at a distance in proportion to the camera's height above sea level, so
  // from low ground the mountains a few kilometres away were cut off. Draw to a fixed distance instead.
  const tr = map.transform;
  if (tr.overrideNearFarZ) { tr.overrideNearFarZ(tr.height / 50 * real.zoom, REAL_FAR * tr.pixelsPerMeter); map.triggerRepaint(); }
}
// Tile detail for real view: simply by distance from the camera. MapLibre's default lowers detail sharply at
// grazing angles, which at eye level leaves the ground around you as a smear of low-zoom tiles.
function realTileZoom(centerZoom, dist2d, distZ, distCenter) {
  return centerZoom - 1 + Math.log2(distCenter / Math.max(Math.hypot(dist2d, distZ), distCenter / 8));
}
function setTileZoomFn(fn) {
  for (const id of Object.keys(BASES).concat(['phototint', 'dem', 'dem2', 'dem3', 'route', 'rec'])) {
    const s = map.getSource(id);
    if (s) s.calculateTileZoom = fn;
  }
}
function hoverLabel() {
  $('hover-val').textContent = hoverH <= HOVER_MIN + 0.5 ? '地面' : hoverH < 1000 ? Math.round(hoverH) + ' m' : (hoverH / 1000).toFixed(2) + ' km';
  const f = Math.log(hoverH / HOVER_MIN) / Math.log(HOVER_MAX / HOVER_MIN);
  $('hover-fill').style.height = (f * 100) + '%';
  $('hover-thumb').style.bottom = `calc(16px + ${f} * (100% - 32px))`;
}
function setHoverH(h, save) {
  hoverH = Math.max(HOVER_MIN, Math.min(HOVER_MAX, h));
  if (hoverH < HOVER_MIN * 1.05) hoverH = HOVER_MIN;
  real.eye = hoverH;
  real.hover = real.on && hoverH >= HOVER_FROM;
  meEl.style.visibility = real.on && !real.hover ? 'hidden' : ''; // from the air your own position is worth seeing
  hoverLabel();
}
const REAL_BACK_TURN = 25, REAL_BACK_TILT = 15; // degrees the phone has to move before it takes the view back
// Real view: a finger dragged over the screen turns the view. The view turns REAL_DRAG times further than the scene
// under the finger would, so a short stroke looks well around; a stroke let go in motion glides on and fades out
// over REAL_GLIDE (ms, the time to fall to about a third).
const REAL_DRAG = 1.6, REAL_GLIDE = 320, REAL_VMAX = 0.3; // REAL_VMAX: degrees per ms
{
  const cv = map.getCanvas();
  let last = null, v = { h: 0, p: 0 };
  const start = (x, y) => {
    if (!real.on) return;
    last = { x, y, t: performance.now() }; real.touching = true; real.ref = null; real.vel = null; v = { h: 0, p: 0 };
    if (!real.man) real.man = { h: map.getBearing(), p: map.getPitch() };
  };
  const move = (x, y) => {
    if (!real.on || !last || !real.man) return;
    const k = REAL_DRAG * realFov() / Math.max(200, cv.clientHeight); // degrees per pixel
    const dh = -(x - last.x) * k, dp = (y - last.y) * k, now = performance.now(), dt = Math.max(1, now - last.t);
    real.man.h = ((real.man.h + dh) % 360 + 360) % 360;
    real.man.p = Math.max(real.hover ? 5 : 25, Math.min(140, real.man.p + dp));
    const w = Math.min(1, dt / 60); // the speed of the last moments of the stroke, a single event weighing little
    v = { h: v.h * (1 - w) + dh / dt * w, p: v.p * (1 - w) + dp / dt * w };
    last = { x, y, t: now };
  };
  const end = () => {
    if (last && real.on && real.man && performance.now() - last.t < 90) { // let go in motion, not after resting
      const s = Math.hypot(v.h, v.p), f = s > REAL_VMAX ? REAL_VMAX / s : 1;
      if (s > 0.02) { real.vel = { h: v.h * f, p: v.p * f }; real.velT = performance.now(); }
    }
    last = null; real.touching = false; real.ref = null;
  };
  // two fingers: spread to zoom in, pinch to zoom out
  let pinch = null;
  const gap = (e) => Math.hypot(e.touches[0].clientX - e.touches[1].clientX, e.touches[0].clientY - e.touches[1].clientY);
  cv.addEventListener('touchstart', (e) => {
    if (e.touches.length === 1) start(e.touches[0].clientX, e.touches[0].clientY);
    else { end(); pinch = real.on && e.touches.length === 2 ? { d: Math.max(20, gap(e)), z: real.zoom } : null; }
  }, { passive: true });
  cv.addEventListener('touchmove', (e) => {
    if (e.touches.length === 1 && !pinch) move(e.touches[0].clientX, e.touches[0].clientY);
    else if (pinch && real.on && e.touches.length === 2) setRealZoom(pinch.z * gap(e) / pinch.d);
  }, { passive: true });
  cv.addEventListener('touchend', (e) => { if (e.touches.length === 0) { end(); pinch = null; } }, { passive: true }); // the finger left over after a pinch does not turn the view
  // Without this the browser enlarges the whole page under a pinch (iPhone ignores the page's own no-zoom setting).
  cv.addEventListener('touchmove', (e) => { if (real.on && e.cancelable) e.preventDefault(); }, { passive: false });
  for (const t of ['gesturestart', 'gesturechange']) document.addEventListener(t, (e) => e.preventDefault(), { passive: false }); // iPhone: no page zoom from the buttons or panels either
  cv.addEventListener('wheel', (e) => { if (real.on) setRealZoom(real.zoom * Math.exp(-e.deltaY / 400)); }, { passive: true });
  cv.addEventListener('touchcancel', () => { end(); pinch = null; }, { passive: true });
  let lastTouch = 0; // a phone makes up mouse events after a touch: not taken twice
  cv.addEventListener('touchstart', () => { lastTouch = Date.now(); }, { passive: true });
  cv.addEventListener('mousedown', (e) => { if (e.button === 0 && Date.now() - lastTouch > 800) start(e.clientX, e.clientY); });
  window.addEventListener('mousemove', (e) => { if (last && Date.now() - lastTouch > 800) move(e.clientX, e.clientY); });
  window.addEventListener('mouseup', () => { if (last && Date.now() - lastTouch > 800) end(); });
}
function setRealView(on) {
  on = !!on;
  if (on === real.on) return;
  real.on = on; real.key = ''; real.man = null; real.ref = null; real.touching = false; real.vel = null;
  if (on) setBird(false);
  $('b-real').classList.toggle('on', on);
  $('hover-box').hidden = !on;
  setHoverH(EYE_HEIGHT); // always start standing on the ground
  real.zoom = 1; $('real-zoom').hidden = true;
  for (const h of [map.touchZoomRotate, map.scrollZoom, map.doubleClickZoom, map.touchPitch]) if (h) h[on ? 'disable' : 'enable'](); // the map's own zoom would move the camera
  setTileZoomFn(on ? realTileZoom : undefined);
  document.body.classList.toggle('real', on);
  const pos = viewPos() || map.getCenter().toArray();
  if (on) {
    if (!is3d) set3d(true, false);
    setFollow(0);
    real.anchor = pos; real.ground = null; real.key = '';
    const startBearing = map.getBearing();
    map.stop();
    map.setMaxPitch(150);
    map.setCenterClampedToGround(false);
    map.setVerticalFieldOfView(REAL_FOV);
    // The haze is worked out from the far clipping plane and the pitch; with real view's long range it turned
    // distant mountains plain white at some angles, hiding their relief. No haze on the ground in real view.
    map.setSky({ ...style.sky, 'fog-ground-blend': 1 });
    // That setting alone is not enough: from a high place, looking above the horizon, the haze depth comes out
    // beyond its range and the whole terrain was painted in the haze colour. Switch the haze off at its source.
    if (map.style.sky) map.style.sky.calculateFogBlendOpacity = () => 0;
    map.dragPan.disable();
    if (real.h == null) map.jumpTo({ center: pos, bearing: startBearing, pitch: 85, zoom: 15 });
    renderReal();
    if (sim) toast('從選定的地點看出去。轉動手機或用手指拖動畫面可環顧四周，左側拉桿可升空看遠方。', 5000);
    else if (!fix) toast('尚未定位，先從畫面中心示範。可按「搜尋」指定地點，或按「定位」從你的位置看出去。', 5000);
    else if (compassAsked) setTimeout(() => { if (real.on && real.h == null) toast('收不到指南針，無法對準手機方位。可用手指拖動畫面環顧四周。', 5000); }, 3000);
  } else {
    cancelAnimationFrame(real.raf);
    if (map.transform.clearNearFarZOverride) map.transform.clearNearFarZOverride();
    map.setCenterClampedToGround(true);
    map.setVerticalFieldOfView(DEFAULT_FOV);
    if (map.style.sky) delete map.style.sky.calculateFogBlendOpacity;
    map.setSky(style.sky);
    map.jumpTo({ center: pos, pitch: 60, zoom: 15, bearing: map.getBearing() });
    map.setMaxPitch(85);
    map.dragPan.enable();
  }
}

let birdOn = false; // summit names stay on after bird's-eye until the map is flattened or the position button is pressed
function setBird(on) { // the dark button: moving the map picks a place
  birdOn = on; $('b-bird').classList.toggle('on', on);
  if (!on) setBirdTurn(false);
  if (!on && map.getPadding().top) map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 }); // the place back in the middle
}
// The first press looks from the south to the north; every further press turns the view an eighth of a circle to
// the right, around the same place, to look at what lies around it.
let birdBrg = 0;
// The button reads 旋轉 while its next press turns the view; after the map was moved by hand or the compass was
// pressed it reads 鳥瞰 again and the next press looks from the south once more.
let birdTurn = false;
function setBirdTurn(on) { birdTurn = on; $('b-bird').textContent = on ? '旋轉' : '鳥瞰'; }
const BIRD_Y = 2 / 3;
function birdseye(north) {
  birdBrg = birdTurn && birdOn && !real.on && !north ? (birdBrg + 45) % 360 : 0;
  setRealView(false);
  setBird(true); setBirdTurn(!north); fitSeq++; // cancels a pending re-framing
  if (!is3d) set3d(true, false);
  const c = viewPos() || map.getCenter().toArray();
  const brg = birdBrg;
  // The place can be far from what the map shows (back to your own position from a place found by search). The
  // terrain there is not loaded then, and the camera kept the height of the ground it came from: from a high
  // mountain back to the plains it ended up kilometres too high, the position out of sight. Go there first, at the
  // best height known, and place the camera once the terrain of the place has arrived.
  if (dist(map.getCenter().toArray(), c) > 2000) {
    const g0 = groundEle(c[0], c[1]);
    map.setCenterClampedToGround(false);
    map.jumpTo({ center: c, elevation: g0 != null ? g0 : (!sim && fix && fix.alt) || 0, zoom: Math.max(map.getZoom(), 14) });
    map.setCenterClampedToGround(true);
    const seq = fitSeq, t0 = Date.now();
    const go = () => {
      if (seq !== fitSeq || real.on || !birdOn) return; // something else was started meanwhile
      if (groundEle(c[0], c[1]) == null && Date.now() - t0 < 8000) { setTimeout(go, 300); return; }
      birdCam(c, brg);
    };
    setTimeout(go, 300);
  } else birdCam(c, brg);
  if (!sim && !fix) toast('尚未定位，先以畫面中心鳥瞰。', 4000);
}
function birdCam(c, brg) {
  // Camera 800 m above the place (your position or the picked one) and 1 km behind it, looking at the place. The
  // place is shown a third of the way up the screen (BIRD_Y, a share of the screen height from the top), where the
  // finger that picks a place sits too. That is done with the map's padding: aiming at a point beyond the place
  // instead put it somewhere else on every slope, the ground there being higher or lower.
  const ground = groundEle(c[0], c[1]) || (!sim && fix && fix.alt) || 0;
  const camPos = destPoint(c, brg + 180, 1000);
  const camAlt = Math.max(ground + 800, (groundEle(camPos[0], camPos[1]) || 0) + 400);
  const o = map.calculateCameraOptionsFromTo(new maplibregl.LngLat(camPos[0], camPos[1]), camAlt,
    new maplibregl.LngLat(c[0], c[1]), ground);
  o.padding = { top: Math.round(map.getContainer().clientHeight * (2 * BIRD_Y - 1)), bottom: 0, left: 0, right: 0 };
  follow = 0; setFollow(0);
  if (Math.abs((map.transform.elevation || 0) - ground) > 10) { // a height left over from somewhere else, or from before the terrain was there
    map.setCenterClampedToGround(false); map.jumpTo({ elevation: ground }); map.setCenterClampedToGround(true);
  }
  map.easeTo({ center: o.center, elevation: o.elevation, zoom: o.zoom, pitch: Math.min(o.pitch, 80), bearing: o.bearing, padding: o.padding, duration: 1200 });
}

/* ---------- picked place: run bird's-eye / real view / see-through from any point on the map ---------- */
let sim = null;
const simEl = document.createElement('div');
simEl.className = 'sim';
const simNameEl = document.createElement('span');
simNameEl.className = 'sim-name';
simEl.appendChild(simNameEl);
let simName = '';
const simMarker = new maplibregl.Marker({ element: simEl, opacityWhenCovered: '1' });
function viewPos() { return sim || (fix && fix.p) || null; }
function renderPick() {
  const b = $('b-pick');
  const back = !!sim && !document.body.classList.contains('tripedit'); // while a trip line is drawn the button always searches
  b.textContent = back ? '原位' : '搜尋';
  b.classList.toggle('on', back);
}
function setSim(p, name) {
  sim = p;
  simName = (p && name) || ''; simNameEl.textContent = simName; simNameEl.hidden = !simName; peaks.key = '';
  if (p) {
    simMarker.setLngLat(p).addTo(map);
    real.ground = null; real.key = '';
    const e = groundEle(p[0], p[1]);
    toast(`已選地點${simName ? '「' + simName + '」' : ''} ${p[1].toFixed(5)}°, ${p[0].toFixed(5)}°` + (e != null ? `，地形高度約 ${Math.round(e)} m` : '') + '。按「原位」回到自己的位置。', 5000);
  } else {
    simMarker.remove();
    if (real.on) setRealView(false);
  }
  renderPick();
}

/* ---------- GPX route + navigation ---------- */
let route = null; // { name, pts:[[lon,lat,ele]], cum, asc, total, hasEle, last, done, wpts }
let wptMarkers = [];
let offCount = 0, lastAlarm = 0;

function parseGpx(text) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  if (doc.getElementsByTagName('parsererror').length) throw new Error('不是有效的 GPX 檔');
  const read = (tag) => Array.from(doc.getElementsByTagName(tag)).map((n) => {
    const eleN = n.getElementsByTagName('ele')[0], nameN = n.getElementsByTagName('name')[0], timeN = n.getElementsByTagName('time')[0];
    const ele = eleN ? parseFloat(eleN.textContent) : NaN, t = timeN ? Date.parse(timeN.textContent.trim()) : NaN;
    return { lon: parseFloat(n.getAttribute('lon')), lat: parseFloat(n.getAttribute('lat')), ele: isFinite(ele) ? ele : null, t: isFinite(t) ? t : null, name: nameN ? nameN.textContent.trim() : '' };
  }).filter((p) => isFinite(p.lon) && isFinite(p.lat));
  let trk = read('trkpt');
  if (trk.length < 2) trk = read('rtept');
  if (trk.length < 2) throw new Error('GPX 檔裡沒有軌跡或路線');
  const nameN = doc.querySelector('trk > name, rte > name, metadata > name');
  return {
    name: nameN ? nameN.textContent.trim() : '',
    pts: trk.map((p) => [+p.lon.toFixed(6), +p.lat.toFixed(6), p.ele == null ? null : +p.ele.toFixed(1)].concat(p.t == null ? [] : [p.t])), // the time, when the file has it: photos are placed by it
    wpts: read('wpt').slice(0, 200).map((p) => [+p.lon.toFixed(6), +p.lat.toFixed(6), p.name, p.ele, p.t]), // [lon, lat, name, height, time]
  };
}
/* GPX library, kept on the device in IndexedDB */
const lib = {
  p: null,
  open() {
    if (!this.p) {
      this.p = new Promise((res, rej) => {
        const r = indexedDB.open('hiking3d', 2); // 2: the photos taken while recording, as { id, b: the picture }
        r.onupgradeneeded = () => {
          for (const n of ['routes', 'photos']) if (!r.result.objectStoreNames.contains(n)) r.result.createObjectStore(n, { keyPath: 'id' });
        };
        r.onsuccess = () => { r.result.onversionchange = () => r.result.close(); res(r.result); };
        r.onerror = () => rej(r.error);
      });
    }
    return this.p;
  },
  async run(mode, fn, name = 'routes') {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction(name, mode);
      const rq = fn(t.objectStore(name));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  all() { return this.run('readonly', (s) => s.getAll()); },
  put(r) { return this.run('readwrite', (s) => s.put(r)); },
  del(id) { return this.run('readwrite', (s) => s.delete(id)); },
};
let library = []; // [{ id, name, pts, wpts, photos, km, up, added }]
let libOk = false; // the list was read from the phone: only then is it known which photos are still in use
async function loadLibrary() {
  try { library = (await lib.all()).sort((a, b) => b.added - a.added); libOk = true; } catch (e) { /* keep what is in memory */ }
  renderRouteList();
}
async function addToLibrary(data) {
  const pts = data.pts;
  let m = 0;
  for (let i = 1; i < pts.length; i++) m += dist(pts[i - 1], pts[i]);
  const hasEle = pts.filter((p) => p[2] != null).length > pts.length / 2;
  const old = library.find((r) => r.name === data.name && r.pts.length === pts.length); // same file added again: replace it
  const item = {
    id: old ? old.id : Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    name: data.name || '路線', pts, wpts: data.wpts || [], photos: data.photos || (old && old.photos) || [], added: Date.now(),
    km: +(m / 1000).toFixed(1), up: hasEle ? Math.round(cumAscent(pts, 5)[pts.length - 1]) : null,
  };
  try { await lib.put(item); await loadLibrary(); }
  catch (e) {
    library = [item].concat(library.filter((r) => r.id !== item.id)); renderRouteList();
    toast('無法保存路線，關閉 App 後需重新加入。', 6000);
  }
  return item;
}
function selectRoute(item) {
  setRoute(item);
  store.set('routeId', item.id);
  fitRoute();
}
function renderRouteList() {
  const box = $('route-list');
  box.textContent = '';
  if (!library.length) {
    const p = document.createElement('p');
    p.className = 'empty'; p.textContent = '還沒有路線。按下方「加入 GPX 檔」。';
    box.appendChild(p);
    return;
  }
  for (const r of library) {
    const row = document.createElement('div');
    row.className = 'item' + (route && route.id === r.id ? ' on' : '') + (r.photos && r.photos.length ? ' ph' : '');
    const pick = document.createElement('button');
    pick.type = 'button'; pick.className = 'pick';
    const b = document.createElement('b'); b.textContent = r.name;
    const s = document.createElement('span');
    s.textContent = `${r.km} km` + (r.up != null ? `｜爬升 ${r.up} m` : '') + (r.photos && r.photos.length ? `｜照片 ${r.photos.length}` : '') + (route && route.id === r.id ? '｜使用中' : '');
    pick.append(b, s);
    pick.addEventListener('click', () => { selectRoute(r); openSheet(''); });
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'del'; del.textContent = '刪除';
    del.addEventListener('click', async () => {
      if (!confirm(`從列表刪除「${r.name}」？`)) return;
      if (route && route.id === r.id) clearRoute(true);
      library = library.filter((x) => x.id !== r.id);
      try { await lib.del(r.id); } catch (e) { /* ignore */ }
      renderRouteList(); photoSweep();
    });
    const exp = document.createElement('button');
    const hasPh = !!(r.photos && r.photos.length);
    exp.type = 'button'; exp.className = 'exp'; exp.textContent = hasPh ? 'GPX' : '匯出';
    exp.addEventListener('click', () => exportTrack(r.name, r.pts, r.wpts));
    const kmz = document.createElement('button');
    kmz.type = 'button'; kmz.className = 'exp'; kmz.textContent = 'KMZ'; kmz.hidden = !hasPh;
    kmz.addEventListener('click', () => exportKmz(r.name, r.pts, r.photos, r.wpts));
    const ren = document.createElement('button');
    ren.type = 'button'; ren.className = 'exp'; ren.textContent = '改名';
    ren.addEventListener('click', async () => {
      const n = (prompt('路線名稱', r.name) || '').trim().slice(0, 60);
      if (!n || n === r.name) return;
      r.name = n;
      if (route && route.id === r.id) { route.name = n; renderRouteInfo(); }
      try { await lib.put(r); } catch (e) { toast('無法保存新名稱', 5000); }
      renderRouteList();
    });
    const play = document.createElement('button');
    play.type = 'button'; play.className = 'exp'; play.textContent = '重播';
    play.addEventListener('click', () => startReplay(r));
    row.append(pick, play, ren, exp, kmz, del);
    box.appendChild(row);
  }
}

function wptMark(w, onTap) {
  const el = document.createElement('div');
  el.className = 'wpt'; el.textContent = w[2] || '•';
  if (onTap) { el.style.cursor = 'pointer'; el.addEventListener('click', (e) => { e.stopPropagation(); onTap(); }); }
  return new maplibregl.Marker({ element: el, anchor: 'bottom', opacityWhenCovered: '1' }).setLngLat([w[0], w[1]]).addTo(map);
}
function renderRouteWpts() {
  wptMarkers.forEach((m) => m.remove()); wptMarkers = [];
  if (!route) return;
  const saved = !!(route.id && library.some((r) => r.id === route.id));
  route.wpts.forEach((w, i) => wptMarkers.push(wptMark(w, saved ? () => openMark({ owner: 'route', i }) : null)));
  renderRecWpts();
}
function setRoute(data) {
  clearRoute(false);
  const pts = data.pts, n = pts.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  route = {
    id: data.id || null, name: data.name || '路線', pts, cum, asc: cumAscent(pts, 5), total: cum[n - 1],
    hasEle: pts.filter((p) => p[2] != null).length > n / 2, last: null, done: 0, wpts: data.wpts || [], photos: data.photos || [],
  };
  map.getSource('route').setData(lineFeature(pts));
  renderRouteWpts();
  for (const id of ['route-fit', 'route-rev', 'route-clear', 'dl-route', 'nav-toggle']) $(id).disabled = false;
  $('route-photo').disabled = !(route.id && pts.some((p) => p[3] != null)); // photos are placed by time
  renderNav();
  renderRouteInfo();
  updateNav();
  renderPhotoMarks();
}
/* Navigation is a separate step from choosing a route: a chosen route is only drawn on the map; remaining distance
   and off-route warnings run between "start" and "end". */
let navOn = store.get('navOn', false);
function renderNav() {
  const active = navOn && !!route;
  $('nav-row').hidden = !active;
  if (!active) { $('banner').hidden = true; $('stats').classList.remove('off'); }
  $('nav-toggle').textContent = active ? '結束導航' : '開始導航';
  $('nav-toggle').classList.toggle('danger', active); $('nav-toggle').classList.toggle('primary', !active);
  const tab = document.querySelector('#tabs [data-sheet=route]');
  tab.textContent = active ? '● 導航中' : '路線'; tab.classList.toggle('live', active);
  map.resize();
}
function setNav(on) {
  navOn = on && !!route; store.set('navOn', navOn);
  offCount = 0; lastAlarm = 0;
  if (route) { route.last = null; route.done = 0; }
  renderNav();
  setWake();
  if (navOn) {
    startGps();
    if (!follow && !real.on) setFollow(1);
    updateNav();
    if (fix) {
      const d = nearestOnRoute(fix.p, 0, route.pts.length - 1).d;
      toast(d > 2000 ? `導航已開始。你距離路線還有 ${(d / 1000).toFixed(1)} km，接近路線後才會開始偏離提醒。` : '導航已開始。離開路線超過 50 公尺會提醒。', 5000);
    } else toast('導航已開始，等待定位中…');
  }
  if (!$('sheet-route').hidden) drawProfile();
}
function clearRoute(forget) {
  if (replay.on) stopReplay();
  route = null; offCount = 0;
  if (forget) { navOn = false; store.set('navOn', false); }
  if (map.getSource('route')) map.getSource('route').setData(EMPTY);
  wptMarkers.forEach((m) => m.remove()); wptMarkers = [];
  renderPhotoMarks(); renderRecWpts();
  if (forget) store.del('routeId');
  for (const id of ['route-fit', 'route-rev', 'route-clear', 'dl-route', 'nav-toggle', 'route-photo']) $(id).disabled = true;
  renderNav();
  if (forget) setWake();
  renderRouteInfo();
}
function routeBounds(pad) {
  let w = 180, e = -180, s = 90, n = -90;
  for (const p of route.pts) { if (p[0] < w) w = p[0]; if (p[0] > e) e = p[0]; if (p[1] < s) s = p[1]; if (p[1] > n) n = p[1]; }
  return { w: w - pad, e: e + pad, s: s - pad, n: n + pad };
}
function fitRoute() {
  if (!route) return;
  const b = routeBounds(0);
  setRealView(false); // real view owns the camera; an overview needs the normal map
  setFollow(0);
  // Turn the map so the start is at the bottom and the route runs up the screen: face from the start toward the
  // point of the route farthest from it (for a loop that is the far side of the loop).
  const start = route.pts[0];
  let far = start, farD = 0;
  const step = Math.max(1, Math.floor(route.pts.length / 500));
  for (let i = 0; i < route.pts.length; i += step) { const d = dist(start, route.pts[i]); if (d > farD) { farD = d; far = route.pts[i]; } }
  const brg = farD > 20 ? bearing(start, far) : 0;
  // Size of the route in that turned frame (u = to the right, v = up the screen), in metres from the start.
  const br = brg * RAD, kx = RAD * EARTH_R * Math.cos(start[1] * RAD), ky = RAD * EARTH_R;
  let u0 = 0, u1 = 0, v0 = 0, v1 = 0;
  for (let i = 0; i < route.pts.length; i += step) {
    const x = (route.pts[i][0] - start[0]) * kx, y = (route.pts[i][1] - start[1]) * ky;
    const u = x * Math.cos(br) - y * Math.sin(br), v = x * Math.sin(br) + y * Math.cos(br);
    if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
  }
  const pitch = is3d ? 30 : 0, box = map.getContainer();
  const wPx = Math.max(120, box.clientWidth - 130), hPx = Math.max(120, box.clientHeight - 200); // room for the buttons and for relief
  // tilting squeezes the up-screen direction by about cos(pitch)
  const mpp = Math.max((u1 - u0) / wPx, (v1 - v0) * Math.cos(pitch * RAD) / hPx, 0.5);
  const uc = (u0 + u1) / 2, vc = (v0 + v1) / 2;
  const cx = uc * Math.cos(br) + vc * Math.sin(br), cy = -uc * Math.sin(br) + vc * Math.cos(br);
  const center = [start[0] + cx / kx, start[1] + cy / ky];
  const zoom = Math.min(16, Math.log2(40075016.686 * Math.cos(center[1] * RAD) / (512 * mpp)));
  const cam = { center, zoom, bearing: brg, pitch };
  const seq = ++fitSeq;
  map.easeTo(Object.assign({ duration: 1000 }, cam));
  // When the terrain under the new centre arrives after the move, MapLibre keeps the camera where it is and slides
  // the centre instead, which throws the framing off by kilometres in the mountains. Set the view again once the
  // terrain is there, unless the user has taken over in the meantime.
  const again = () => {
    if (seq !== fitSeq || real.on || follow) return;
    let g = terrainEle(center[0], center[1]);
    if (g == null) g = demSample(center[0], center[1], DEM_MAXZ, 0);
    if (g == null || !is3d) { map.jumpTo(cam); return; }
    map.setCenterClampedToGround(false); // place the centre at its true height ourselves, so nothing slides
    map.jumpTo(Object.assign({ elevation: g }, cam));
    map.setCenterClampedToGround(true);
  };
  setTimeout(() => map.once('idle', () => { again(); setTimeout(again, 1500); }), 1100);
}
let fitSeq = 0;
map.on('movestart', (e) => { if (e.originalEvent) fitSeq++; }); // a touch or mouse gesture cancels the re-framing
function renderRouteInfo() {
  const info = $('route-info');
  renderRouteList();
  if (!route) { info.textContent = '尚未選擇路線。'; $('profile').hidden = true; return; }
  const up = route.asc[route.pts.length - 1];
  info.textContent = `${route.name}｜全長 ${(route.total / 1000).toFixed(1)} km` + (route.hasEle ? `｜總爬升 ${Math.round(up)} m` : '｜檔案沒有高度資料');
  drawProfile();
}
function nearestOnRoute(p, i0, i1) {
  const pts = route.pts, kx = RAD * EARTH_R * Math.cos(p[1] * RAD), ky = RAD * EARTH_R;
  let best = { d: Infinity, i: i0, t: 0 };
  for (let i = i0; i < i1; i++) {
    const ax = (pts[i][0] - p[0]) * kx, ay = (pts[i][1] - p[1]) * ky;
    const dx = (pts[i + 1][0] - p[0]) * kx - ax, dy = (pts[i + 1][1] - p[1]) * ky - ay;
    const L2 = dx * dx + dy * dy;
    const t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    const d = Math.hypot(ax + t * dx, ay + t * dy);
    if (d < best.d) best = { d, i, t };
  }
  return best;
}
function updateNav() {
  if (!route || !fix || !navOn) return;
  const n = route.pts.length;
  let b = null;
  if (route.last != null) { // look near the last position first, so out-and-back routes do not jump to the return leg
    b = nearestOnRoute(fix.p, Math.max(0, route.last - 50), Math.min(n - 1, route.last + 200));
    if (b.d > 30) b = null;
  }
  if (!b) b = nearestOnRoute(fix.p, 0, n - 1);
  route.last = b.i;
  route.done = route.cum[b.i] + b.t * (route.cum[b.i + 1] - route.cum[b.i]);
  $('s-rem').textContent = ((route.total - route.done) / 1000).toFixed(2);
  $('s-asc').textContent = route.hasEle ? Math.round(route.asc[n - 1] - route.asc[b.i]) : '–';
  $('s-off').textContent = Math.round(b.d);

  const off = b.d > OFF_ROUTE_M && fix.acc <= OFF_ROUTE_M;
  offCount = off ? offCount + 1 : (b.d <= OFF_ROUTE_M ? 0 : offCount);
  const show = offCount >= 3 && b.d <= 2000; // farther than 2 km: you are simply not on this hike yet
  $('banner').hidden = !show;
  $('banner').textContent = `已偏離路線 ${Math.round(b.d)} m`;
  $('stats').classList.toggle('off', show);
  if (show && Date.now() - lastAlarm > 60000) { lastAlarm = Date.now(); alarm(); }
  if (!$('sheet-route').hidden) drawProfile();
}
function drawProfile() {
  const cv = $('profile');
  if (!route || !route.hasEle) { cv.hidden = true; return; }
  cv.hidden = false;
  const W = cv.clientWidth, H = cv.clientHeight;
  if (!W) return;
  const dpr = window.devicePixelRatio || 1;
  cv.width = W * dpr; cv.height = H * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  const pts = route.pts, n = pts.length;
  let lo = Infinity, hi = -Infinity;
  for (const p of pts) if (p[2] != null) { if (p[2] < lo) lo = p[2]; if (p[2] > hi) hi = p[2]; }
  if (hi - lo < 20) hi = lo + 20;
  const X = (d) => d / route.total * W, Y = (e) => H - 14 - (e - lo) / (hi - lo) * (H - 30);
  const step = Math.max(1, Math.floor(n / (W * 2)));
  ctx.beginPath(); ctx.moveTo(0, H);
  let last = lo;
  for (let i = 0; i < n; i += step) { if (pts[i][2] != null) last = pts[i][2]; ctx.lineTo(X(route.cum[i]), Y(last)); }
  ctx.lineTo(W, H); ctx.closePath();
  ctx.fillStyle = 'rgba(31,111,84,0.25)'; ctx.fill();
  ctx.strokeStyle = '#1f6f54'; ctx.lineWidth = 1.5; ctx.stroke();
  ctx.fillStyle = '#3d5248'; ctx.font = 11 * fontK + 'px system-ui, sans-serif';
  ctx.fillText(Math.round(hi) + ' m', 4, 11 * fontK);
  ctx.fillText(Math.round(lo) + ' m', 4, H - 3);
  if (fix && route.last != null) {
    ctx.strokeStyle = '#1565c0'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(X(route.done), 0); ctx.lineTo(X(route.done), H); ctx.stroke();
  }
}

/* ---------- track recording ---------- */
let rec = store.get('rec', { on: false, pts: [], dist: 0, photos: [] }); // pts: [lon,lat,ele,timeMs]; photos: [{ id, lon, lat, ele, t, note }]
if (!rec.photos) rec.photos = [];
if (!rec.wpts) rec.wpts = []; // marks set while recording: [lon, lat, name, height, time]
let unsaved = 0, wakeLock = null;

// The screen is kept on while navigating: the map is being read. Inside the app recording and team sharing go on with
// the screen off, so they do not hold it; in a browser (testing only) they stop with the screen and do.
function wakeWanted() {
  return navOn || (!NATIVE_GPS && (rec.on || (typeof team !== 'undefined' && team.on)));
}
async function setWake() {
  const on = wakeWanted();
  try {
    if (on && !wakeLock && 'wakeLock' in navigator) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
    else if (on && !('wakeLock' in navigator)) wakeWarn();
  } catch (e) { if (on && document.visibilityState === 'visible') wakeWarn(); }
}
let wakeWarned = false;
function wakeWarn() {
  if (wakeWarned) return;
  wakeWarned = true;
  toast('無法保持螢幕開啟。', 5000);
}
function saveRec() { unsaved = 0; if (!store.set('rec', rec)) toast('儲存空間不足，請先匯出軌跡'); }
function recordPoint() {
  if (!rec.on || !fix || fix.acc > 50) return;
  const last = rec.pts[rec.pts.length - 1];
  let d = 0;
  if (last) {
    d = dist(last, fix.p); if (d < 5) return;
    const gap = fix.t - last[3];
    if (gap > 180000) toast(`記錄中斷了 ${Math.round(gap / 60000)} 分鐘，已從目前位置接續。`, 8000);
  }
  rec.pts.push([+fix.p[0].toFixed(6), +fix.p[1].toFixed(6), fix.alt == null ? null : +fix.alt.toFixed(1), fix.t]);
  rec.dist += d;
  if (++unsaved >= 5) saveRec();
  renderRec(true);
}
// Where no position arrived for a while the track is not joined up as if walked: the gap is drawn dashed.
const GAP_MS = 30000, GAP_M = 30;
function recParts(pts) {
  const feats = []; let cur = [], gaps = 0, maxGap = 0;
  const line = (co, g) => feats.push({ type: 'Feature', properties: { g }, geometry: { type: 'LineString', coordinates: co } });
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i], q = pts[i - 1];
    if (q && p[3] - q[3] > GAP_MS && dist(q, p) > GAP_M) {
      gaps++; maxGap = Math.max(maxGap, p[3] - q[3]);
      if (cur.length > 1) line(cur, 0);
      line([[q[0], q[1]], [p[0], p[1]]], 1);
      cur = [];
    }
    cur.push([p[0], p[1]]);
  }
  if (cur.length > 1) line(cur, 0);
  return { data: { type: 'FeatureCollection', features: feats }, gaps, maxGap };
}
function renderRec(lineChanged) {
  const n = rec.pts.length;
  $('r-dist').textContent = (rec.dist / 1000).toFixed(2);
  const sec = n > 1 ? Math.round((rec.pts[n - 1][3] - rec.pts[0][3]) / 1000) : 0;
  $('r-time').textContent = Math.floor(sec / 3600) + ':' + String(Math.floor(sec % 3600 / 60)).padStart(2, '0');
  $('r-asc').textContent = n ? Math.round(cumAscent(rec.pts, 10)[n - 1]) : 0;
  $('rec-toggle').textContent = rec.on ? '暫停記錄' : (n ? '繼續記錄' : '開始記錄');
  const np = rec.photos.length;
  $('rec-export').disabled = n < 2; $('rec-save').disabled = n < 2; $('rec-clear').disabled = n === 0 && !np && !rec.wpts.length;
  $('rec-kmz').hidden = !np; $('rec-kmz').textContent = `匯出 KMZ（含 ${np} 張照片）`;
  const bp = $('b-photo');
  if (bp.hidden && rec.on) { bp.classList.remove('hint'); void bp.offsetWidth; bp.classList.add('hint'); } // it has just appeared: a few pulses draw the eye to it
  bp.hidden = !rec.on; // photos belong to a recording: the button is there only while one runs
  $('b-mark').hidden = !rec.on;
  $('tab-rec').classList.toggle('live', rec.on);
  $('tab-rec').textContent = rec.on ? '● 記錄中' : '記錄';
  if (lineChanged && map.getSource('rec')) {
    const parts = recParts(rec.pts);
    map.getSource('rec').setData(n > 1 ? parts.data : EMPTY);
    const s = Math.round(parts.maxGap / 1000);
    $('r-gaps').textContent = n < 2 ? '' : (parts.gaps ? `定位中斷 ${parts.gaps} 次，最長 ${s >= 120 ? Math.round(s / 60) + ' 分鐘' : s + ' 秒'}（地圖上以虛線表示）` : '定位沒有中斷');
  }
}
function toGpx(name, pts, wpts) {
  const wp = (wpts || []).map((w) => `<wpt lat="${w[1]}" lon="${w[0]}">${w[3] != null ? `<ele>${w[3]}</ele>` : ''}${w[4] != null ? `<time>${new Date(w[4]).toISOString()}</time>` : ''}<name>${escXml(w[2] || '')}</name></wpt>\n`).join('');
  const seg = pts.map((p) => `<trkpt lat="${p[1]}" lon="${p[0]}">${p[2] != null ? `<ele>${p[2]}</ele>` : ''}${p[3] != null ? `<time>${new Date(p[3]).toISOString()}</time>` : ''}</trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="MontTeam" xmlns="http://www.topografix.com/GPX/1/1">\n${wp}<trk><name>${escXml(name)}</name><trkseg>\n${seg}\n</trkseg></trk>\n</gpx>\n`;
}
function recName() {
  const d = new Date(rec.pts.length ? rec.pts[0][3] : (rec.photos[0] ? rec.photos[0].t : Date.now()));
  return `track-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
}
function exportRec() {
  if (rec.pts.length < 2) return;
  return exportTrack(recName(), rec.pts, rec.wpts);
}
// The Android app hands the GPX file to the system's share sheet (LINE, mail, Drive, ...) through two native plugins.
const NATIVE_SHARE = !!(window.Capacitor && typeof Capacitor.nativePromise === 'function' &&
  ['Filesystem', 'Share'].every((n) => (Capacitor.PluginHeaders || []).some((h) => h.name === n)));
// pts: [lon, lat, ele or null, time ms (absent for a route from a file)]
async function exportTrack(name, pts, wpts) {
  if (pts.length < 2) return;
  const file = new File([toGpx(name, pts, wpts)], name.replace(/[\\/:*?"<>|]/g, '-') + '.gpx', { type: 'application/gpx+xml' });
  if (NATIVE_SHARE) {
    try {
      const w = await Capacitor.nativePromise('Filesystem', 'writeFile', { path: file.name, data: toGpx(name, pts, wpts), directory: 'CACHE', encoding: 'utf8' });
      await Capacitor.nativePromise('Share', 'share', { title: name, files: [w.uri] });
      return;
    } catch (e) {
      if (/cancel/i.test(String((e && e.message) || e))) return;
      // anything else: fall back to the clipboard below
    }
  }
  if (navigator.maxTouchPoints > 0 && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  if (window.Capacitor && window.Capacitor.nativeCallback) {
    // The Android wrapper can neither share nor save a file from the page, so hand the text over on the clipboard.
    // A long track as GPX is megabytes, more than the clipboard takes: above 3000 points send a compact form
    // (H3D1;start ms, 0 when the points carry no time;count; then per point the change in lon*1e6, lat*1e6, ele*10, time/100 ms).
    const big = pts.length > 3000;
    let text;
    if (big) {
      const t0 = pts[0][3] || 0; let px = 0, py = 0, pe = 0, pt = 0;
      const out = [`H3D1;${t0};${pts.length};`];
      pts.forEach((p, i) => {
        const x = Math.round(p[0] * 1e6), y = Math.round(p[1] * 1e6), t = p[3] != null ? Math.round((p[3] - t0) / 100) : pt;
        let e = '';
        if (p[2] != null) { const q = Math.round(p[2] * 10); e = q - pe; pe = q; }
        out.push(`${x - px},${y - py},${e},${t - pt};`); px = x; py = y; pt = t;
        if (i % 8 === 7) out.push('\n');
      });
      text = out.join('');
    } else text = toGpx(name, pts, wpts);
    let ok = false;
    try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
      const ta = document.createElement('textarea');
      ta.value = text; ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0';
      document.body.appendChild(ta); ta.select();
      try { ok = document.execCommand('copy'); } catch (e2) { /* stays false */ }
      ta.remove();
    }
    toast(ok ? `已把${big ? '軌跡（點數很多，改用精簡格式）' : ' GPX 內容'}複製到剪貼簿（${pts.length} 點，${Math.round(text.length / 1024)} KB）。到 Gmail、LINE 或記事本長按貼上，就能傳出去。` : '複製失敗，這支手機暫時無法匯出。', 10000);
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

/* ---------- photos taken while recording ----------
   A photo belongs to the recording: it gets the position and time of the moment, shows as a mark on the trail and is
   saved with the track. The pictures stay on this phone (IndexedDB 'photos', full size); nothing of them goes to the
   team or the relay. A KMZ file (track + reduced pictures) is how they leave the phone, when the owner exports one. */
const photoDb = {
  put(id, b) { return lib.run('readwrite', (s) => s.put({ id, b }), 'photos'); },
  async get(id) { const r = await lib.run('readonly', (s) => s.get(id), 'photos'); return r ? r.b : null; },
  del(id) { return lib.run('readwrite', (s) => s.delete(id), 'photos'); },
  keys() { return lib.run('readonly', (s) => s.getAllKeys(), 'photos'); },
};
const hasPlugin = (n) => !!(window.Capacitor && typeof Capacitor.nativePromise === 'function' && (Capacitor.PluginHeaders || []).some((h) => h.name === n));
const NATIVE_CAM = hasPlugin('Camera');
let photoBusy = false;
async function takePhoto() {
  if (photoBusy) return;
  if (!fix && !rec.pts.length) { toast('還沒有定位，請稍候再拍。'); return; }
  if (!NATIVE_CAM) { $('photo-file').value = ''; $('photo-file').click(); return; } // browser, or an app from before the camera part
  photoBusy = true;
  try {
    let r;
    try {
      // No width or height: the phone's album then gets the full picture (with a size given it would get the reduced one).
      r = await Capacitor.nativePromise('Camera', 'getPhoto', { quality: 95, resultType: 'uri', source: 'CAMERA', saveToGallery: true, correctOrientation: true });
    } catch (e) {
      const m = String((e && e.message) || e);
      if (!/cancel/i.test(m)) toast(/denied|permission/i.test(m) ? '沒有相機權限，無法拍照。' : '無法開啟相機：' + m, 6000);
      return;
    }
    let blob = null;
    try { const res = await fetch(r.webPath); if (res.ok) blob = await res.blob(); } catch (e) { /* read it through the file plugin below */ }
    if ((!blob || !blob.size) && r.path && hasPlugin('Filesystem')) {
      try {
        const f = await Capacitor.nativePromise('Filesystem', 'readFile', { path: r.path });
        blob = await (await fetch('data:image/jpeg;base64,' + f.data)).blob();
      } catch (e) { blob = null; }
    }
    if (r.path && hasPlugin('Filesystem')) Capacitor.nativePromise('Filesystem', 'deleteFile', { path: r.path }).catch(() => {}); // the camera's working copy
    if (!blob || !blob.size) { toast(r.saved ? '照片已在相簿，但沒能放進軌跡。' : '沒有拿到照片。', 6000); return; }
    await addPhoto(blob, r.saved);
  } finally { photoBusy = false; }
}
async function addPhoto(blob, inAlbum) {
  const last = rec.pts[rec.pts.length - 1];
  const p = fix ? [fix.p[0], fix.p[1], fix.alt] : last;
  if (!p) return;
  const m = {
    id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
    lon: +p[0].toFixed(6), lat: +p[1].toFixed(6), ele: p[2] == null ? null : +p[2].toFixed(1), t: Date.now(), note: '',
  };
  if (inAlbum) m.app = 1; // the album has it too: not offered again when photos are added from the album
  rec.photos.push(m); // named before it is stored, so that a clean-up in between does not take it for a leftover
  try { await photoDb.put(m.id, blob); }
  catch (e) { rec.photos.pop(); toast('儲存空間不足，照片沒有放進軌跡。', 6000); return; }
  saveRec(); renderRec(false); renderPhotoMarks();
  toast(inAlbum ? '已拍照：位置已記下，原圖也在相簿。' : '已拍照，位置已記下。');
}
let photoMarks = [];
function renderPhotoMarks() {
  photoMarks.forEach((m) => m.remove()); photoMarks = [];
  const seen = new Set();
  for (const m of rec.photos.concat((route && route.photos) || [])) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    const el = document.createElement('div');
    el.className = 'pmk'; el.textContent = '📷';
    el.addEventListener('click', (e) => { e.stopPropagation(); openPhoto(m.id); });
    photoMarks.push(new maplibregl.Marker({ element: el, anchor: 'bottom', opacityWhenCovered: '1' }).setLngLat([m.lon, m.lat]).addTo(map));
  }
}
// The same photo can be listed by the running recording and by tracks saved from it: a change goes to all of them.
async function photoEach(id, fn) {
  const touch = (list) => { const i = list ? list.findIndex((x) => x.id === id) : -1; if (i >= 0) fn(list, i); return i >= 0; };
  if (touch(rec.photos)) saveRec();
  for (const r of library) if (touch(r.photos)) { try { await lib.put(r); } catch (e) { /* stays in memory */ } }
  if (route && route.photos && !library.some((r) => r.photos === route.photos)) touch(route.photos);
}
function photoFind(id) {
  return rec.photos.find((x) => x.id === id) || (route && route.photos || []).find((x) => x.id === id) ||
    library.map((r) => (r.photos || []).find((x) => x.id === id)).find(Boolean) || null;
}
let photoOpen = null; // { id, url }
async function openPhoto(id) {
  const m = photoFind(id);
  if (!m) return;
  let blob = null;
  try { blob = await photoDb.get(id); } catch (e) { /* shown without a picture */ }
  closePhoto();
  photoOpen = { id, url: blob ? URL.createObjectURL(blob) : '' };
  $('photo-img').src = photoOpen.url; $('photo-img').hidden = !blob;
  const d = new Date(m.t), z = (v) => String(v).padStart(2, '0');
  $('photo-info').textContent = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}` +
    (m.ele != null ? `｜${Math.round(m.ele)} m` : '') + (blob ? '' : '｜照片檔已不在這支手機');
  $('photo-note').value = m.note || '';
  setPhotoZoom(false);
  $('photo').hidden = false;
}
function closePhoto() {
  if (!photoOpen) return;
  if (photoOpen.url) URL.revokeObjectURL(photoOpen.url);
  photoOpen = null; $('photo').hidden = true; $('photo-img').removeAttribute('src');
}
function setPhotoZoom(on) {
  $('photo-box').classList.toggle('zoom', on);
  $('photo-zoom').textContent = on ? '縮小' : '放大';
  if (on) { const b = $('photo-box'); requestAnimationFrame(() => { b.scrollLeft = (b.scrollWidth - b.clientWidth) / 2; b.scrollTop = (b.scrollHeight - b.clientHeight) / 2; }); }
}
$('photo-zoom').addEventListener('click', () => setPhotoZoom(!$('photo-box').classList.contains('zoom')));
$('photo-close').addEventListener('click', closePhoto);
$('photo-note').addEventListener('change', async () => {
  if (!photoOpen) return;
  const v = $('photo-note').value.trim().slice(0, 60);
  await photoEach(photoOpen.id, (list, i) => { list[i].note = v; });
});
$('photo-del').addEventListener('click', async () => {
  if (!photoOpen || !confirm('從軌跡刪除這張照片？（相簿裡的原圖不受影響）')) return;
  const id = photoOpen.id;
  closePhoto();
  await photoEach(id, (list, i) => { list.splice(i, 1); });
  try { await photoDb.del(id); } catch (e) { /* ignore */ }
  renderRec(false); renderPhotoMarks(); renderRouteList();
});
$('b-photo').addEventListener('click', takePhoto);
$('photo-file').addEventListener('change', async () => {
  const f = $('photo-file').files[0];
  if (f) await addPhoto(f, false);
});
// Pictures that neither the recording nor a saved track lists any more are removed.
async function photoSweep() {
  if (!libOk) return;
  try {
    const used = new Set(rec.photos.map((x) => x.id));
    for (const r of library) for (const x of r.photos || []) used.add(x.id);
    for (const k of await photoDb.keys()) if (!used.has(k)) await photoDb.del(k);
  } catch (e) { /* tried again next time */ }
}

/* Photos taken with the phone's own camera can be added to a saved track afterwards: each one goes where the track was
   at the moment the picture was taken; pictures from outside the time of the track are left out. */
const PHOTO_EDGE = 10 * 60000; // a picture this long before the start or after the end still counts (at the first or last point)
async function exifTime(file) {
  try {
    const v = new DataView(await file.slice(0, 262144).arrayBuffer());
    if (v.getUint16(0) !== 0xFFD8) return null;
    for (let o = 2; o + 12 < v.byteLength;) {
      const mk = v.getUint16(o), len = v.getUint16(o + 2);
      if (mk === 0xFFE1 && v.getUint32(o + 4) === 0x45786966) {
        const t = o + 10, le = v.getUint16(t) === 0x4949, u16 = (p) => v.getUint16(p, le), u32 = (p) => v.getUint32(p, le);
        const ifd = (p) => { const r = {}; for (let i = 0, n = u16(p); i < n; i++) r[u16(p + 2 + i * 12)] = p + 2 + i * 12; return r; };
        const str = (e) => { const n = u32(e + 4), p = n > 4 ? t + u32(e + 8) : e + 8; let s = ''; for (let i = 0; i < n - 1; i++) s += String.fromCharCode(v.getUint8(p + i)); return s; };
        const a = ifd(t + u32(t + 4));
        let dt = '', off = '';
        if (a[0x8769]) { const x = ifd(t + u32(a[0x8769] + 8)); if (x[0x9003]) dt = str(x[0x9003]); if (x[0x9011]) off = str(x[0x9011]); }
        if (!dt && a[0x0132]) dt = str(a[0x0132]);
        const m = /^(\d{4}):(\d\d):(\d\d) (\d\d):(\d\d):(\d\d)/.exec(dt);
        if (!m) return null;
        if (/^[+-]\d\d:\d\d$/.test(off)) return Date.parse(`${m[1]}-${m[2]}-${m[3]}T${m[4]}:${m[5]}:${m[6]}${off}`);
        return new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime(); // no time zone in the file: the phone's
      }
      if ((mk & 0xFF00) !== 0xFF00 || mk === 0xFFDA) break;
      o += 2 + len;
    }
  } catch (e) { /* no usable time in the file */ }
  return null;
}
// tp: the points of a track that have a time, in order
function posAt(tp, t) {
  const a = tp[0], b = tp[tp.length - 1];
  if (t < a[3] - PHOTO_EDGE || t > b[3] + PHOTO_EDGE) return null;
  if (t <= a[3]) return a;
  if (t >= b[3]) return b;
  let lo = 0, hi = tp.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (tp[mid][3] <= t) lo = mid; else hi = mid; }
  const p = tp[lo], q = tp[hi], k = q[3] > p[3] ? (t - p[3]) / (q[3] - p[3]) : 0;
  return [p[0] + (q[0] - p[0]) * k, p[1] + (q[1] - p[1]) * k, p[2] != null && q[2] != null ? p[2] + (q[2] - p[2]) * k : (p[2] != null ? p[2] : q[2])];
}
// A photo taken in the app is in the album as well, with a time a few seconds off: it is not taken a second time.
const photoHas = (item, t) => item.photos.some((x) => Math.abs(x.t - t) < (x.app ? 6000 : 1000));
// the chosen track and its points that have a time, or null (said on screen) when photos cannot be placed on it
function photoTrack() {
  const item = route && library.find((r) => r.id === route.id);
  if (!item) return null;
  const tp = item.pts.filter((p) => p[3] != null).sort((x, y) => x[3] - y[3]);
  if (tp.length < 2) { toast('這條路線沒有時間資料，無法依時間放照片。', 6000); return null; }
  if (!item.photos) item.photos = [];
  return { item, tp };
}
// list: [{ t: time taken (ms) or null, get(): the picture }]
async function placePhotos(item, tp, list) {
  let ok = 0, out = 0, dup = 0, bad = 0, full = false;
  for (const e of list) {
    const p = e.t == null ? null : posAt(tp, e.t);
    if (!p) { out++; continue; }
    if (photoHas(item, e.t)) { dup++; continue; }
    let blob = null;
    try { blob = await e.get(); } catch (err) { /* counted below */ }
    if (!blob || !blob.size) { bad++; continue; }
    const m = {
      id: 'p' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      lon: +p[0].toFixed(6), lat: +p[1].toFixed(6), ele: p[2] == null ? null : +p[2].toFixed(1), t: e.t, note: '',
    };
    item.photos.push(m);
    try { await photoDb.put(m.id, blob); ok++; } catch (err) { item.photos.pop(); full = true; break; }
    if (list.length > 3) toast(`正在加入照片… ${ok}／${list.length}`, 60000);
  }
  item.photos.sort((x, y) => x.t - y.t);
  try { await lib.put(item); } catch (e) { /* stays in memory */ }
  if (route && route.id === item.id) route.photos = item.photos;
  renderPhotoMarks(); renderRouteList();
  toast(`已加入 ${ok} 張照片` + (out ? `；${out} 張不在這條軌跡的時間內` : '') + (dup ? `；${dup} 張已經加過` : '') + (bad ? `；${bad} 張讀不到` : '') + (full ? '；儲存空間不足，其餘沒有加入' : '') + '。', 8000);
}
// from the phone's own picture chooser (browser, or when the app may not read the album): it shows every picture,
// the ones from outside the time of the track are left out afterwards
async function importPhotos(files) {
  const k = photoTrack();
  if (!k || !files.length) return;
  toast('正在比對照片時間…', 60000);
  const list = [];
  for (const f of files) {
    let t = await exifTime(f);
    if (t == null) t = f.lastModified || null;
    list.push({ t, get: async () => f });
  }
  await placePhotos(k.item, k.tp, list);
}
/* In the Android app the album is read directly (native part PhotoPick): only the pictures taken during the track are
   shown, all ticked; the ones not wanted are unticked. */
const NATIVE_PICK = hasPlugin('PhotoPick');
let pickDenied = false, pickList = [], pickFor = null;
function renderPickCount() {
  const n = pickList.filter((x) => x.on).length;
  $('pick-add').textContent = `加入 ${n} 張`; $('pick-add').disabled = !n;
}
async function openPick() {
  const k = photoTrack();
  if (!k) return;
  let r;
  try {
    r = await Capacitor.nativePromise('PhotoPick', 'list', { from: String(k.tp[0][3] - PHOTO_EDGE), to: String(k.tp[k.tp.length - 1][3] + PHOTO_EDGE) });
  } catch (e) {
    pickDenied = true; // the next press goes to the phone's own chooser
    toast('沒有讀取相片的權限。再按一次「加入照片」會改用手機的選圖畫面。', 8000);
    return;
  }
  pickList = ((r && r.photos) || []).map((x) => ({ id: x.id, t: +x.t, on: true })).filter((x) => isFinite(x.t) && !photoHas(k.item, x.t));
  if (!pickList.length) { toast('相簿裡沒有這條軌跡時間內、還沒加入的照片。', 6000); return; }
  pickFor = k;
  const z = (v) => String(v).padStart(2, '0'), box = $('pick-grid');
  box.textContent = '';
  for (const x of pickList) {
    const d = new Date(x.t), b = document.createElement('button'), im = document.createElement('img'), tm = document.createElement('span');
    b.type = 'button'; b.className = 'pcell on'; tm.textContent = `${z(d.getHours())}:${z(d.getMinutes())}`;
    b.append(im, tm);
    b.addEventListener('click', () => { x.on = !x.on; b.classList.toggle('on', x.on); renderPickCount(); });
    x.img = im; box.appendChild(b);
  }
  $('pick-title').textContent = `這條軌跡時間內拍的照片：${pickList.length} 張`;
  renderPickCount();
  $('pick').hidden = false;
  const mine = pickList;
  for (const x of mine) {
    if ($('pick').hidden || pickList !== mine) break;
    try { x.img.src = 'data:image/jpeg;base64,' + (await Capacitor.nativePromise('PhotoPick', 'thumb', { id: x.id })).data; } catch (e) { /* stays blank */ }
  }
}
// the picture file, fetched in parts: one very long text would not get through from the native side
async function pickRead(id) {
  const CH = 1048576, parts = [];
  for (let off = 0; ; off += CH) {
    const r = await Capacitor.nativePromise('PhotoPick', 'read', { id, offset: String(off), length: String(CH) });
    const n = +r.n;
    if (n > 0) parts.push(await (await fetch('data:application/octet-stream;base64,' + r.data)).arrayBuffer());
    if (!(n >= CH)) break;
  }
  return new Blob(parts, { type: 'image/jpeg' });
}
$('pick-cancel').addEventListener('click', () => { $('pick').hidden = true; pickList = []; });
$('pick-add').addEventListener('click', async () => {
  const sel = pickList.filter((x) => x.on), k = pickFor;
  $('pick').hidden = true; pickList = [];
  if (!sel.length || !k) return;
  toast('正在加入照片…', 60000);
  await placePhotos(k.item, k.tp, sel.map((x) => ({ t: x.t, get: () => pickRead(x.id) })));
});
$('route-photo').addEventListener('click', () => {
  if (NATIVE_PICK && !pickDenied) { openPick(); return; }
  // An installed app from before the album part can only call the phone's own chooser, which shows every picture.
  if (!NATIVE_PICK && window.Capacitor && typeof Capacitor.nativePromise === 'function') toast('這支手機的 App 是舊版：請重新下載安裝 APK，才會只列出軌跡時間內的照片。', 9000);
  $('photo-pick').value = ''; $('photo-pick').click();
});
$('photo-pick').addEventListener('change', (ev) => importPhotos(Array.from(ev.target.files)));

/* KMZ: a zip file with doc.kml (the track and one pin per photo) and the pictures, reduced so that the file can be sent. */
const KMZ_PX = 1600;
async function photoSmall(blob) {
  try {
    const bmp = await createImageBitmap(blob);
    const k = Math.min(1, KMZ_PX / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * k); c.height = Math.round(bmp.height * k);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    if (bmp.close) bmp.close();
    const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', 0.8));
    if (out && out.size) return new Uint8Array(await out.arrayBuffer());
  } catch (e) { /* the picture as it is */ }
  return new Uint8Array(await blob.arrayBuffer());
}
function toKml(name, pts, photos, wpts, have) {
  const z = (v) => String(v).padStart(2, '0');
  const co = (p) => `${p[0]},${p[1]}` + (p[2] != null ? `,${p[2]}` : '');
  const out = [`<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>${escXml(name)}</name>`,
    '<Style id="trk"><LineStyle><color>ff00d6ff</color><width>4</width></LineStyle></Style>'];
  if (pts.length > 1) out.push(`<Placemark><name>${escXml(name)}</name><styleUrl>#trk</styleUrl><LineString><tessellate>1</tessellate><coordinates>\n${pts.map(co).join('\n')}\n</coordinates></LineString></Placemark>`);
  for (const w of wpts || []) out.push(`<Placemark><name>${escXml(w[2] || '')}</name><Point><coordinates>${w[0]},${w[1]}</coordinates></Point></Placemark>`);
  for (const m of photos) {
    const d = new Date(m.t), hm = `${z(d.getHours())}:${z(d.getMinutes())}`;
    const html = (have.has(m.id) ? `<img src="files/${m.id}.jpg" width="480"/><br/>` : '') + (m.note ? escXml(m.note) + '<br/>' : '') +
      `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${hm}` + (m.ele != null ? `　${Math.round(m.ele)} m` : '');
    out.push(`<Placemark><name>${escXml(m.note || hm)}</name><TimeStamp><when>${d.toISOString()}</when></TimeStamp>` +
      `<description><![CDATA[${html.replace(/]]>/g, ']]&gt;')}]]></description><Point><coordinates>${co([m.lon, m.lat, m.ele])}</coordinates></Point></Placemark>`);
  }
  out.push('</Document></kml>\n');
  return out.join('\n');
}
const CRC_T = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(u) { let c = 0xFFFFFFFF; for (let i = 0; i < u.length; i++) c = CRC_T[(c ^ u[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
// files: [{ name, data: Uint8Array }] -> zip without compression (JPEG does not shrink anyway)
function zipStore(files) {
  const enc = new TextEncoder(), parts = [], cen = [];
  let off = 0;
  for (const f of files) {
    const nm = enc.encode(f.name), crc = crc32(f.data), n = f.data.length;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(12, 0x21, true);
    h.setUint32(14, crc, true); h.setUint32(18, n, true); h.setUint32(22, n, true); h.setUint16(26, nm.length, true);
    parts.push(new Uint8Array(h.buffer), nm, f.data);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(14, 0x21, true);
    c.setUint32(16, crc, true); c.setUint32(20, n, true); c.setUint32(24, n, true); c.setUint16(28, nm.length, true); c.setUint32(42, off, true);
    cen.push(new Uint8Array(c.buffer), nm);
    off += 30 + nm.length + n;
  }
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true);
  e.setUint32(12, cen.reduce((a, b) => a + b.length, 0), true); e.setUint32(16, off, true);
  return new Blob(parts.concat(cen, [new Uint8Array(e.buffer)]), { type: 'application/vnd.google-earth.kmz' });
}
function b64(u) { let s = ''; for (let i = 0; i < u.length; i += 0x8000) s += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000)); return btoa(s); }
let kmzBusy = false;
async function exportKmz(name, pts, photos, wpts) {
  if (kmzBusy) return;
  kmzBusy = true;
  try {
    toast('正在製作 KMZ…', 120000);
    const files = [], have = new Set();
    for (const m of photos || []) {
      let blob = null;
      try { blob = await photoDb.get(m.id); } catch (e) { /* left out */ }
      if (!blob) continue;
      files.push({ name: `files/${m.id}.jpg`, data: await photoSmall(blob) }); have.add(m.id);
    }
    files.unshift({ name: 'doc.kml', data: new TextEncoder().encode(toKml(name, pts, photos || [], wpts, have)) });
    const blob = zipStore(files), fname = name.replace(/[\\/:*?"<>|]/g, '-') + '.kmz';
    const lost = (photos || []).length - have.size;
    const done = `KMZ 已製作（${have.size} 張照片，${(blob.size / 1048576).toFixed(1)} MB）` + (lost ? `；有 ${lost} 張照片檔已不在這支手機。` : '。');
    if (NATIVE_SHARE) {
      try {
        const u = new Uint8Array(await blob.arrayBuffer()), CH = 3 * 256 * 1024; // in pieces: one big text would not get through to the native side
        let w = null;
        for (let i = 0; i < u.length || i === 0; i += CH) {
          const o = { path: fname, data: b64(u.subarray(i, i + CH)), directory: 'CACHE' };
          if (i === 0) w = await Capacitor.nativePromise('Filesystem', 'writeFile', o);
          else await Capacitor.nativePromise('Filesystem', 'appendFile', o);
        }
        toast(done, 5000);
        await Capacitor.nativePromise('Share', 'share', { title: name, files: [w.uri] });
      } catch (e) {
        const m = String((e && e.message) || e);
        if (!/cancel/i.test(m)) toast('KMZ 匯出失敗：' + m, 8000);
      }
      return;
    }
    if (window.Capacitor && window.Capacitor.nativeCallback) { toast('這個版本的 App 還不能匯出 KMZ，請先更新 App。', 8000); return; }
    const file = new File([blob], fname, { type: blob.type });
    toast(done, 5000);
    if (navigator.maxTouchPoints > 0 && navigator.canShare && navigator.canShare({ files: [file] })) {
      try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
    }
    const a = document.createElement('a');
    a.href = URL.createObjectURL(file); a.download = fname;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
  } catch (e) { toast('KMZ 匯出失敗：' + ((e && e.message) || e), 8000); }
  finally { kmzBusy = false; }
}
$('rec-kmz').addEventListener('click', () => exportKmz(recName(), rec.pts, rec.photos, rec.wpts));

/* ---------- marks set while recording ----------
   A press on 標記 puts a named mark at the place where one stands: a name is picked from a few usual ones or typed.
   A tap on a mark renames or removes it, also later on the saved track. They are the waypoints of the GPX file. */
const MARK_NAMES = ['岔路', '水源', '休息點', '登山口', '山屋', '營地', '三角點', '展望點', '危險路段']; // the most used first
let recWptMarks = [], markCtx = null; // markCtx: { add: [lon, lat, height, time] } or { owner: 'rec' | 'route', i }
function renderRecWpts() {
  recWptMarks.forEach((m) => m.remove()); recWptMarks = [];
  rec.wpts.forEach((w, i) => {
    if (route && route.wpts.some((x) => x[0] === w[0] && x[1] === w[1] && x[4] === w[4])) return; // the saved track of this recording shows it already
    recWptMarks.push(wptMark(w, () => openMark({ owner: 'rec', i })));
  });
}
function markList(owner) {
  if (owner === 'rec') return rec.wpts;
  const item = route && library.find((r) => r.id === route.id);
  return item ? (item.wpts || (item.wpts = [])) : null;
}
async function markChanged(owner) {
  if (owner === 'rec') { saveRec(); renderRec(false); renderRecWpts(); return; }
  const item = route && library.find((r) => r.id === route.id);
  if (!item) return;
  route.wpts = item.wpts; renderRouteWpts(); // shown at once, stored after
  try { await lib.put(item); } catch (e) { /* stays in memory */ }
}
function openMark(ctx) {
  const list = ctx.add ? null : markList(ctx.owner);
  if (!ctx.add && (!list || !list[ctx.i])) return;
  markCtx = ctx;
  $('mark-title').textContent = ctx.add ? '這裡是什麼？' : '修改標記';
  $('mark-name').value = ctx.add ? '' : (list[ctx.i][2] || '');
  $('mark-del').hidden = !!ctx.add;
  $('mark').hidden = false;
}
async function markSave(name) {
  const ctx = markCtx;
  $('mark').hidden = true; markCtx = null;
  if (!ctx) return;
  name = String(name || '').trim().slice(0, 30);
  if (ctx.add) {
    const a = ctx.add, d = new Date(a[3]);
    if (!name) name = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; // no name given: the time
    rec.wpts.push([a[0], a[1], name, a[2], a[3]]);
    await markChanged('rec');
    toast('已標記：' + name);
    return;
  }
  const list = markList(ctx.owner);
  if (!list || !list[ctx.i] || !name) return;
  list[ctx.i][2] = name;
  await markChanged(ctx.owner);
}
for (const n of MARK_NAMES) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'btn'; b.textContent = n;
  b.addEventListener('click', () => markSave(n)); // one tap, no typing
  $('mark-chips').appendChild(b);
}
$('mark-ok').addEventListener('click', () => markSave($('mark-name').value));
$('mark-cancel').addEventListener('click', () => { $('mark').hidden = true; markCtx = null; });
$('mark-del').addEventListener('click', async () => {
  const ctx = markCtx;
  $('mark').hidden = true; markCtx = null;
  const list = ctx && !ctx.add ? markList(ctx.owner) : null;
  if (!list || !list[ctx.i]) return;
  list.splice(ctx.i, 1);
  await markChanged(ctx.owner);
});
$('b-mark').addEventListener('click', () => {
  const last = rec.pts[rec.pts.length - 1];
  const p = fix ? [fix.p[0], fix.p[1], fix.alt] : last;
  if (!p) { toast('還沒有定位，請稍候再標記。'); return; }
  openMark({ add: [+p[0].toFixed(6), +p[1].toFixed(6), p[2] == null ? null : +p[2].toFixed(1), Date.now()] }); // the place of the press, not of the answer
});

/* ---------- replay of a saved track ----------
   The view flies along the track in 3D, behind a dot that runs it from start to end. At every photo of the track the
   run stops and the photo is shown for 10 seconds, or until it is skipped. Pressing one of the view buttons ends it.
   The camera is not fixed behind the dot, it moves like one on a drone: it dives in from a view of the whole track,
   swings slowly from one side of the direction of travel to the other while it rises and sinks and comes nearer and
   goes further (three slow waves of different length, so the picture does not repeat), circles a little around the
   place of a photo before showing it, and at the end pulls out to the whole track again. */
const REPLAY_PHOTO_MS = 10000, REPLAY_IN_MS = 3000, REPLAY_CIRCLE_MS = 2500;
function replayCam(t) { // t: ms of the run -> what the camera adds to "straight behind"
  return { turn: 40 * Math.sin(t / 37000 * 2 * Math.PI), pitch: 52 + 9 * Math.sin(t / 23000 * 2 * Math.PI + 1), zoom: replay.z0 + 0.55 * Math.sin(t / 29000 * 2 * Math.PI + 2) };
}
let replay = { on: false };
const replayDot = document.createElement('div');
replayDot.className = 'rpdot';
const replayMarker = new maplibregl.Marker({ element: replayDot, opacityWhenCovered: '1' });
function replayPos(d) {
  const cum = route.cum, pts = route.pts;
  let lo = 0, hi = cum.length - 1;
  while (hi - lo > 1) { const mid = (lo + hi) >> 1; if (cum[mid] <= d) lo = mid; else hi = mid; }
  const k = cum[hi] > cum[lo] ? Math.max(0, Math.min(1, (d - cum[lo]) / (cum[hi] - cum[lo]))) : 0;
  const p = [pts[lo][0] + (pts[hi][0] - pts[lo][0]) * k, pts[lo][1] + (pts[hi][1] - pts[lo][1]) * k];
  if (pts[lo][3] != null && pts[hi][3] != null) p.t = pts[lo][3] + (pts[hi][3] - pts[lo][3]) * k; // when the walker was here
  return p;
}
// time walked so far, as on a stopwatch: 0:07:30, or 7:30 for a walk of under an hour
function replayClock(ms, long) {
  const s = Math.max(0, Math.round(ms / 1000)), z = (v) => String(v).padStart(2, '0');
  return long ? `${Math.floor(s / 3600)}:${z(Math.floor(s % 3600 / 60))}:${z(s % 60)}` : `${Math.floor(s / 60)}:${z(s % 60)}`;
}
// A mountain between the camera and the track hides it. Is the straight line from the camera (behind the place p at
// bearing b, tilted by pitch, as far off as the zoom puts it) to the point q of the track free of the ground?
function replayClear(p, b, pitch, zoom, q) {
  const g = groundEle(p[0], p[1]);
  if (g == null) return true; // terrain not known here: nothing to judge by
  const h = map.getContainer().clientHeight || 700, fov = (map.transform && map.transform.fov) || 36.87;
  const D = h / 2 / Math.tan(fov * RAD / 2) * 40075016.686 * Math.cos(p[1] * RAD) / (512 * 2 ** zoom); // metres from camera to p
  const cam = destPoint(p, b + 180, D * Math.sin(pitch * RAD)), camH = g + D * Math.cos(pitch * RAD);
  const t = q || p, tg = q ? groundEle(q[0], q[1]) : g;
  if (tg == null) return true;
  for (let i = 1; i <= 10; i++) {
    const f = i / 10.5, e = groundEle(cam[0] + (t[0] - cam[0]) * f, cam[1] + (t[1] - cam[1]) * f); // from the camera (f = 0) to the point
    if (e != null && e > camH + (tg - camH) * f - Math.max(4, D * 0.02)) return false; // the ground reaches the line of sight (with a little room)
  }
  return true;
}
// The view to use instead of (b, pitch) when the ground is in the way. A camera that only follows the direction of
// travel ends up behind every ridge the trail goes round, so the side is chosen by what it shows: the dot, the stretch
// it is about to run (so that the camera has turned before the dot goes out of sight) and the stretch it came along.
// The side that shows most wins, the one in use is kept while it is as good as any (no swinging back and forth), and
// among equals the one nearest to straight behind. Only when no side shows the dot the camera rises instead.
function replayView(p, b, pitch, zoom, dt) {
  if (replay.viewT == null || (replay.viewT += dt) >= 120) { // not every frame: the ground is asked many times per try
    replay.viewT = 0;
    replay.hold = Math.max(0, (replay.hold || 0) - 120);
    const total = route.total, ahead = replayPos(Math.min(total, replay.d + replay.look * 1.5)), behind = replayPos(Math.max(0, replay.d - replay.look));
    const score = (a) => !replayClear(p, b + a, pitch, zoom) ? 0 : !replayClear(p, b + a, pitch, zoom, ahead) ? 1 : !replayClear(p, b + a, pitch, zoom, behind) ? 2 : 3;
    const cur = replay.swingWant || 0, sg = cur < 0 ? -1 : 1;
    let pick = 0, best = score(0);
    if (cur) { // the side in use is kept while it shows the dot and what comes next, and for a while in any case
      const sc = score(cur);
      if (sc >= 2 && (replay.hold > 0 || best < 2)) { pick = cur; best = sc; }
      else if (sc > best) { pick = cur; best = sc; }
    }
    if (best < 2) { // the dot or the stretch ahead is hidden: look for a better side, a small turn before a large one
      for (const a of [30, 55, 80, 110, 140, 180]) {
        for (const o of [sg * a, -sg * a]) {
          const v = score(o);
          if (v > best) { best = v; pick = o; replay.hold = 5000; }
        }
        if (best >= 2) break;
      }
    }
    replay.swingWant = pick;
    // Rising covers what turning has not done yet: the way to the new side takes a moment, and sometimes no side is free.
    const nowB = b + (replay.swing || 0);
    let need = 0;
    while (need < pitch - 12 && !replayClear(p, nowB, pitch - need, zoom)) need += 7;
    replay.liftWant = need ? need + 5 : 0;
  }
  const sw = replay.swing || 0, lf = replay.lift || 0, lw = replay.liftWant || 0;
  replay.swing = sw + ((replay.swingWant || 0) - sw) * Math.min(1, dt / 900);
  replay.lift = lf + (lw - lf) * Math.min(1, dt / (lw > lf ? 250 : 2500));
  return { b: b + replay.swing, pitch: Math.max(10, pitch - replay.lift) };
}
function startReplay(item) {
  if (replay.on) stopReplay();
  selectRoute(item); fitSeq++;
  if (!route || route.total < 20) { toast('這條路線太短，無法重播。'); return; }
  openSheet(''); setRealView(false); setBird(false); setFollow(0);
  if (!is3d) set3d(true, false);
  const pts = route.pts, timed = pts.every((p) => p[3] != null);
  // where along the track each photo belongs: by its time when the track has times, else the nearest point
  const stops = (item.photos || []).map((m) => {
    let best = 0, bv = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const v = timed ? Math.abs(pts[i][3] - m.t) : dist(pts[i], [m.lon, m.lat]);
      if (v < bv) { bv = v; best = i; }
    }
    return { m, d: route.cum[best] };
  }).sort((a, b) => a.d - b.d);
  // Always much faster than it was walked: 15 seconds per kilometre, a short walk not under 20 seconds, and the
  // longest track two and a half minutes (the photos come on top of that).
  const dur = Math.max(20, Math.min(150, route.total / 1000 * 15)) * 1000;
  const tA = pts[0][3], tB = pts[pts.length - 1][3];
  // How near the camera flies follows the size of the track: a walk around the block is watched from close by, a
  // day in the mountains from further off. z0 is two and a half steps closer than the view that shows the whole track.
  const bb = routeBounds(0), fit = map.cameraForBounds([[bb.w, bb.s], [bb.e, bb.n]], { padding: 40 });
  // Never closer than zoom 16.5: on a short walk a closer camera sat so low that the shape of the land around was lost.
  const z0 = Math.max(15.7, Math.min(16.5, ((fit && fit.zoom) || 13) + 2.6));
  const look = Math.max(12, Math.min(150, route.total / 12)); // how far ahead the camera looks to find its direction
  replay = { on: false, z0 };
  const p0 = replayPos(0), q0 = replayPos(Math.min(route.total, look)), c0 = replayCam(0);
  const brg0 = bearing(p0, q0) || 0;
  replay = { on: true, z0, look, t0: timed && tB > tA ? tA : null, long: timed && tB - tA >= 3600000, paused: false, d: 0, dur, last: performance.now(), brg: brg0, t: 0, startAt: performance.now() + REPLAY_IN_MS + 200, stops, si: 0, show: null, circle: null, raf: 0 };
  replayMarker.setLngLat(p0).addTo(map);
  // opening: from the whole track (selectRoute has just framed it) down to the start
  map.flyTo({ center: p0, bearing: brg0 + c0.turn, pitch: c0.pitch, zoom: c0.zoom, duration: REPLAY_IN_MS, essential: true });
  $('replay-info').textContent = '重播';
  $('replay').hidden = false; $('replay-pause').textContent = '暫停';
  replay.raf = requestAnimationFrame(replayFrame);
}
function stopReplay(done) {
  if (!replay.on) return;
  cancelAnimationFrame(replay.raf); map.stop();
  replayHidePhoto();
  replay = { on: false };
  replayMarker.remove(); $('replay').hidden = true;
  if (done === true && route) { // closing: pull out, turning, until the whole track is in view
    const b = routeBounds(0.002);
    const cam = map.cameraForBounds([[b.w, b.s], [b.e, b.n]], { padding: 50 });
    if (cam) map.flyTo({ center: cam.center, zoom: cam.zoom - 0.4, pitch: 45, bearing: map.getBearing() + 60, duration: 4000, essential: true });
  }
}
function replayFrame(now) {
  if (!replay.on) return;
  replay.raf = requestAnimationFrame(replayFrame);
  if (real.on || birdOn || follow) { stopReplay(); return; } // another view was asked for
  const dt = Math.max(0, Math.min(100, now - replay.last));
  replay.last = now;
  const sh = replay.show;
  if (sh) {
    if (sh.ready && !replay.paused) sh.left -= dt;
    $('replay-left').style.width = Math.max(0, sh.left / REPLAY_PHOTO_MS * 100) + '%';
    if (sh.left <= 0) replayHidePhoto();
    return;
  }
  if (replay.paused || now < replay.startAt) return;
  const total = route.total;
  replay.t += dt;
  const cam = replayCam(replay.t);
  // at the place of a photo: a part of a circle around it, closer, then the photo
  const ci = replay.circle;
  if (ci) {
    ci.left -= dt;
    const k = 1 - Math.max(0, ci.left) / REPLAY_CIRCLE_MS, e = k * k * (3 - 2 * k);
    const cb = ci.b0 + 70 * e, cz = ci.z0 + 0.5 * e, cv = replayView(ci.p, cb, ci.p0 + (66 - ci.p0) * e, cz, dt);
    map.jumpTo({ center: ci.p, bearing: cv.b, pitch: cv.pitch, zoom: cz });
    if (ci.left <= 0) { replay.circle = null; replay.ease = { b: cb, p: 66, z: cz, left: 1500 }; replayShowPhoto(ci.m); }
    return;
  }
  let d = Math.min(total, replay.d + total * dt / replay.dur);
  const st = replay.stops[replay.si];
  if (st && d >= st.d) { d = Math.max(replay.d, st.d); replay.si++; }
  replay.d = d;
  const p = replayPos(d), q = replayPos(Math.min(total, d + replay.look));
  const want = dist(p, q) > replay.look / 6 ? bearing(p, q) : replay.brg;
  replay.brg = (replay.brg + (((want - replay.brg + 540) % 360) - 180) * Math.min(1, dt / 1200) + 360) % 360; // turns are followed gently
  let b = replay.brg + cam.turn, pi = cam.pitch, zo = cam.zoom;
  const ea = replay.ease; // after a photo: back from the circling view to the moving one without a jump
  if (ea) {
    ea.left -= dt;
    const k = Math.max(0, ea.left) / 1500, e = k * k * (3 - 2 * k);
    b += ((((ea.b - b) % 360) + 540) % 360 - 180) * e; pi += (ea.p - pi) * e; zo += (ea.z - zo) * e;
    if (ea.left <= 0) replay.ease = null;
  }
  replayMarker.setLngLat(p);
  const vw = replayView(p, b, pi, zo, dt);
  map.jumpTo({ center: p, bearing: vw.b, pitch: vw.pitch, zoom: zo });
  $('replay-info').textContent = `${(d / 1000).toFixed(total < 2000 ? 2 : 1)}／${(total / 1000).toFixed(total < 2000 ? 2 : 1)} km` + (replay.t0 != null && p.t != null ? `｜經過 ${replayClock(p.t - replay.t0, replay.long)}` : '');
  if (st && d >= st.d) { replay.circle = { m: st.m, p, b0: b, p0: pi, z0: zo, left: REPLAY_CIRCLE_MS }; return; }
  if (d >= total) { stopReplay(true); toast('重播結束。'); }
}
async function replayShowPhoto(m) {
  const sh = replay.show = { left: REPLAY_PHOTO_MS, ready: false, url: '' };
  let blob = null;
  try { blob = await photoDb.get(m.id); } catch (e) { /* passed over */ }
  if (replay.show !== sh) return; // skipped or ended meanwhile
  if (!blob) { replay.show = null; return; }
  sh.url = URL.createObjectURL(blob);
  const d = new Date(m.t), z = (v) => String(v).padStart(2, '0');
  $('replay-img').src = sh.url;
  $('replay-cap').textContent = (m.note ? m.note + '　' : '') + `${z(d.getHours())}:${z(d.getMinutes())}` + (m.ele != null ? `｜${Math.round(m.ele)} m` : '');
  $('replay-photo').hidden = false;
  sh.ready = true;
}
function replayHidePhoto() {
  const sh = replay.show;
  if (!sh) return;
  replay.show = null;
  $('replay-photo').hidden = true; $('replay-img').removeAttribute('src');
  if (sh.url) URL.revokeObjectURL(sh.url);
  replay.last = performance.now();
}
$('replay-skip').addEventListener('click', replayHidePhoto);
$('replay-end').addEventListener('click', () => stopReplay());
$('replay-stop').addEventListener('click', () => stopReplay());
$('replay-pause').addEventListener('click', () => {
  if (!replay.on) return;
  replay.paused = !replay.paused; replay.last = performance.now();
  $('replay-pause').textContent = replay.paused ? '繼續' : '暫停';
});

/* ---------- offline download ---------- */
let dlAbort = false, dlBusy = false;
const lon2x = (lon, z) => Math.floor((lon + 180) / 360 * 2 ** z);
const lat2y = (lat, z) => Math.floor((1 - Math.asinh(Math.tan(lat * RAD)) / Math.PI) / 2 * 2 ** z);
function listTiles(b, tpl, z0, z1) {
  const out = [];
  for (let z = z0; z <= z1; z++) {
    const max = 2 ** z - 1, cl = (v) => Math.max(0, Math.min(max, v));
    const x0 = cl(lon2x(b.w, z)), x1 = cl(lon2x(b.e, z)), y0 = cl(lat2y(b.n, z)), y1 = cl(lat2y(b.s, z));
    for (let x = x0; x <= x1; x++) for (let y = y0; y <= y1; y++) out.push(tpl.replace('{z}', z).replace('{x}', x).replace('{y}', y));
  }
  return out;
}
async function download(b) {
  if (dlBusy) return;
  const base = BASES[activeBase];
  const zmax = Math.min(+$('dl-zoom').value, base.maxzoom);
  const withPhoto = !!TINT[tintPref] && TINT[tintPref][0] === 'photo' && activeBase !== 'photo'; // the ground colour layer
  const urls = listTiles(b, base.url, 7, zmax).concat(listTiles(b, DEM_URL, 6, DEM_MAXZ), withPhoto ? listTiles(b, BASES.photo.url, 7, Math.min(zmax, TINT_MAXZ)) : []);
  const status = $('dl-status');
  if (urls.length > 8000) { status.textContent = `範圍太大（${urls.length} 張圖磚）。請放大地圖縮小範圍，或降低「最細層級」。`; return; }
  if (!('caches' in window)) { status.textContent = '這支手機不支援離線儲存。'; return; }
  if (!confirm(`將下載 ${urls.length} 張圖磚（${base.name}＋地形${withPhoto ? '＋衛星影像色' : ''}），約 ${Math.max(1, Math.round(urls.length * 0.04))} MB。要開始嗎？`)) return;
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
  dlBusy = true; dlAbort = false;
  const prog = $('dl-prog');
  prog.hidden = false; prog.max = urls.length; prog.value = 0; $('dl-cancel').hidden = false;
  const cache = await caches.open(TILE_CACHE);
  let done = 0, failed = 0, next = 0;
  const worker = async () => {
    while (next < urls.length && !dlAbort) {
      const u = urls[next++];
      try {
        if (!(await cache.match(u, { ignoreVary: true }))) {
          const r = await fetch(u, { mode: 'cors' });
          if (r.ok) await cache.put(u, r); else failed++;
        }
      } catch (e) { failed++; }
      done++;
      if (done % 5 === 0 || done === urls.length) { prog.value = done; status.textContent = `下載中 ${done} / ${urls.length}`; }
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  dlBusy = false; prog.hidden = true; $('dl-cancel').hidden = true;
  status.textContent = dlAbort ? `已取消（完成 ${done} 張）。` : (failed ? `完成，但有 ${failed} 張失敗，可再按一次補抓。` : `完成，共 ${urls.length} 張，這個範圍可離線使用。`);
  showUsage();
}
async function showUsage() {
  const el = $('dl-usage');
  try {
    const e = await navigator.storage.estimate();
    el.textContent = `已使用儲存空間約 ${(e.usage / 1048576).toFixed(0)} MB` + (e.quota ? `（上限約 ${(e.quota / 1048576).toFixed(0)} MB）` : '');
  } catch (err) { el.textContent = ''; }
}

/* ---------- UI wiring ---------- */
function openSheet(name) {
  for (const s of document.querySelectorAll('.sheet')) s.hidden = s.id !== 'sheet-' + name || !s.hidden;
  for (const b of document.querySelectorAll('#tabs button')) b.classList.toggle('on', !$('sheet-' + b.dataset.sheet).hidden);
  if (name === 'route') drawProfile();
  if (name === 'offline') showUsage();
}
document.querySelectorAll('#tabs button').forEach((b) => b.addEventListener('click', () => openSheet(b.dataset.sheet)));
document.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => openSheet('')));
map.on('click', () => openSheet(''));
// In bird's-eye view, moving the map by hand picks a place: a finger stays at one spot of the screen, a third
// of the way up (BIRD_Y, the same spot where bird's-eye shows the place), and the ground under it is the picked place. Real view and bird's-eye then start from there. (Picking by a tap was tried first:
// on the phone single taps did not arrive.)
let panPick = false, panTold = false;
map.on('move', (e) => {
  if (!birdOn || real.on || !e.originalEvent || document.body.classList.contains('tripedit')) return; // only what the user's own fingers do; not while a trip line is being drawn
  const box = map.getContainer();
  const c = map.unproject([box.clientWidth / 2, box.clientHeight * BIRD_Y]);
  sim = [+c.lng.toFixed(6), +c.lat.toFixed(6)];
  simName = ''; simNameEl.textContent = ''; simNameEl.hidden = true;
  simMarker.setLngLat(sim).addTo(map);
  if (birdTurn) setBirdTurn(false);
  if (!panPick) { panPick = true; renderPick(); }
});
const panDone = () => {
  if (!panPick) return;
  panPick = false;
  peaks.key = ''; real.ground = null; real.key = '';
  renderPick();
  if (!panTold) { panTold = true; toast('手指指的地方就是選定的地點：按「實景」從那裡看出去，按「定位」回到自己的位置。', 7000); }
};
map.on('moveend', panDone);
$('b-pick').addEventListener('click', () => {
  ensureCompass();
  if (sim && !document.body.classList.contains('tripedit')) { // 原位: back to my own position, in bird's-eye view from the south
    setSim(null);
    if (fix) { setBirdTurn(false); birdseye(); toast('已回到你的位置。'); }
    else toast('已清除選定地點。尚未定位，無法回到你的位置。', 5000);
  }
  else { openSheet('search'); if (!$('sheet-search').hidden) $('search-q').focus(); }
});
/* Place search: summit names from the list kept in the app (works offline), then place names from OpenStreetMap's
   search service when there is a connection. Only asked when the button is pressed, never while typing. */
let searchSeq = 0;
function goPlace(p, name) {
  openSheet(''); setRealView(false); setFollow(0);
  setSim(p, name);
  // Straight into the bird's-eye view of the place, from the south: the button then reads 旋轉 and the next press
  // turns the view. birdseye() goes to a far-away place first and waits for its terrain.
  setBirdTurn(false); birdseye();
  // While a trip line is drawn the cross sits on the place (see tripCrossAt), ready to be added as the next point.
  if (document.body.classList.contains('tripedit')) toast((name ? '「' + name + '」' : '這個地點') + '在十字的位置，按「＋十字處」加入。', 6000);
}
function searchRow(name, sub, p) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = 'srow';
  const n = document.createElement('b'), s = document.createElement('span');
  n.textContent = name; s.textContent = sub;
  b.append(n, s);
  b.addEventListener('click', () => goPlace(p, sub === '座標' ? '' : name));
  $('search-list').appendChild(b);
}
async function runSearch(online = true) { // online false: only the names built into the app, shown while typing
  const q = $('search-q').value.trim(), list = $('search-list'), note = $('search-note'), seq = ++searchSeq;
  list.textContent = ''; note.textContent = '';
  if (!q) return;
  if (!peaks.list) note.textContent = '搜尋中…';
  let found = 0;
  const m = q.match(/^(-?\d+(?:\.\d+)?)\s*[,，\s]\s*(-?\d+(?:\.\d+)?)$/);
  if (m) { // latitude, longitude (either order when one of them can only be a longitude)
    let lat = +m[1], lon = +m[2];
    if (Math.abs(lat) > 90) [lat, lon] = [lon, lat];
    if (Math.abs(lat) <= 90 && Math.abs(lon) <= 180) { searchRow(`${lat.toFixed(5)}°, ${lon.toFixed(5)}°`, '座標', [lon, lat]); found++; }
  }
  await loadPeaks();
  if (seq !== searchSeq) return;
  if (peaks.list) {
    const hits = peaks.list.filter((p) => p[3].includes(q));
    hits.sort((x, y) => (y[3] === q) - (x[3] === q) || y[2] - x[2]);
    for (const p of hits.slice(0, 8)) { searchRow(p[3], KIND_WORD[p[4] || 0] + (p[2] ? '・' + p[2] + ' m' : '') + (p[5] ? '・有取水點' : ''), [p[0], p[1]]); found++; }
  }
  if (!online) { note.textContent = found ? '' : '內建的山名裡沒有，按「搜尋」可再查其他地名。'; return; }
  note.textContent = '搜尋地名中…';
  try {
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 10000);
    const res = await fetch('https://nominatim.openstreetmap.org/search?format=jsonv2&limit=8&accept-language=zh-TW&q=' + encodeURIComponent(q), { signal: ac.signal });
    clearTimeout(timer);
    const rows = await res.json();
    if (seq !== searchSeq) return;
    for (const r of rows) {
      const lat = +r.lat, lon = +r.lon;
      if (!isFinite(lat) || !isFinite(lon)) continue;
      const full = String(r.display_name || ''), name = String(r.name || full.split(',')[0] || q);
      searchRow(name, full, [+lon.toFixed(6), +lat.toFixed(6)]); found++;
    }
    note.textContent = found ? '' : '找不到符合的地點，請換個名稱試試。';
  } catch (e) {
    if (seq !== searchSeq) return;
    note.textContent = found ? '沒有網路，只列出 App 內建的山名。' : '沒有網路，App 內建的山名裡也找不到。';
  }
}
// A form: the search key of a phone keyboard submits it even while a Chinese input method is composing,
// where a keydown for Enter may never arrive. blur: the keyboard goes away and the results show.
$('search-form').addEventListener('submit', (e) => { e.preventDefault(); $('search-q').blur(); runSearch(); });
// built-in names appear while typing, without pressing anything
let searchTyping = 0;
for (const ev of ['input', 'compositionend']) $('search-q').addEventListener(ev, () => { clearTimeout(searchTyping); searchTyping = setTimeout(() => runSearch(false), 250); });

$('b-loc').addEventListener('click', () => {
  ensureCompass(); ensureAudio(); startGps();
  setRealView(false); setBird(false); fitSeq++;
  if (sim) setSim(null);
  setFollow(follow === 1 ? 2 : 1);
  if (!fix) toast('定位中…');
});
$('b-bird').addEventListener('click', () => { ensureCompass(); ensureAudio(); birdseye(); });
// The compass of the map lays the map flat as well as turning it north. In bird's-eye view it only turns the view to
// look from the south to the north.
map.getContainer().addEventListener('click', (e) => {
  if (!birdOn || real.on || !e.target.closest || !e.target.closest('.maplibregl-ctrl-compass')) return;
  e.stopPropagation(); e.preventDefault();
  birdseye(true);
}, true);
$('real-zoom').addEventListener('click', () => setRealZoom(1));
$('b-real').addEventListener('click', () => { ensureCompass(); ensureAudio(); startGps(); setRealView(!real.on); });
{ // height lever: drag anywhere on the track; the finger's height on the track is the value (log scale)
  const track = $('hover-track');
  let dragging = false;
  const at = (e) => {
    const r = track.getBoundingClientRect(), pad = 16; // thumb radius: the ends stay reachable
    const f = Math.max(0, Math.min(1, (r.bottom - pad - e.clientY) / (r.height - 2 * pad)));
    setHoverH(HOVER_MIN * Math.pow(HOVER_MAX / HOVER_MIN, f), false);
  };
  track.addEventListener('pointerdown', (e) => { e.preventDefault(); dragging = true; try { track.setPointerCapture(e.pointerId); } catch (x) { /* fine */ } at(e); });
  track.addEventListener('pointermove', (e) => { if (dragging) { e.preventDefault(); at(e); } });
  const end = () => { if (dragging) { dragging = false; setHoverH(hoverH, true); } };
  track.addEventListener('pointerup', end); track.addEventListener('pointercancel', end);
  // ▲▼: one tap = 15 %; hold to keep going
  const hold = (id, k) => {
    let t = 0;
    const stop = () => { clearInterval(t); t = 0; setHoverH(hoverH, true); };
    $(id).addEventListener('pointerdown', (e) => { e.preventDefault(); setHoverH(hoverH * k, false); clearInterval(t); t = setInterval(() => setHoverH(hoverH * k, false), 180); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach((n) => $(id).addEventListener(n, () => { if (t) stop(); }));
    $(id).addEventListener('contextmenu', (e) => e.preventDefault());
  };
  hold('hover-up', 1.15); hold('hover-down', 1 / 1.15);
}
$('opt-3d').addEventListener('change', () => { setRealView(false); set3d($('opt-3d').checked); });
// The file window is asked for GPX only, by its file type. What it then shows is up to the phone: where it does not
// know GPX files as such they cannot be picked, so a second, unfiltered way in stands beside the first.
for (const id of ['gpx-file', 'gpx-file-all']) $(id).addEventListener('change', async (ev) => {
  const files = Array.from(ev.target.files);
  ev.target.value = '';
  let last = null, bad = 0;
  for (const f of files) {
    try {
      const data = parseGpx(await f.text());
      if (!data.name) data.name = f.name.replace(/\.gpx$/i, '');
      last = await addToLibrary(data);
    } catch (e) { bad++; if (files.length === 1) toast(/\.gpx$/i.test(f.name) ? '無法載入：' + e.message : `「${f.name}」不是 GPX 檔。`, 5000); }
  }
  if (last) selectRoute(last);
  if (bad && files.length > 1) toast(`${bad} 個檔案無法載入`, 5000);
});
$('route-fit').addEventListener('click', () => { fitRoute(); openSheet(''); });
$('route-rev').addEventListener('click', () => {
  if (!route) return;
  const data = { id: route.id, name: route.name, pts: route.pts.slice().reverse(), wpts: route.wpts, photos: route.photos };
  const item = library.find((r) => r.id === route.id);
  if (item) { item.pts = data.pts; lib.put(item).catch(() => {}); }
  setRoute(data);
  toast('已反向');
});
$('route-clear').addEventListener('click', () => clearRoute(true));
$('nav-toggle').addEventListener('click', () => {
  ensureCompass(); ensureAudio();
  setNav(!navOn);
  if (navOn) openSheet('');
});
// My own recording, and for a leader or a stay-behind the members' trails, into the route list. auto: called when
// the team ends; then nothing is stored twice if it was all saved already. Returns [own trail saved, members saved].
let savedSig = '';
async function saveTrails(auto) {
  const z = (v) => String(v).padStart(2, '0');
  const sig = (rec.pts.length ? rec.pts[0][3] : 0) + ':' + rec.pts.length + 'p' + rec.photos.length + 'w' + rec.wpts.length + '/' + (typeof teamTrailSig === 'function' ? teamTrailSig() : '');
  if (auto && sig === savedSig) return [0, 0];
  const own = rec.pts.length >= 2 ? 1 : 0;
  const d = new Date(own ? rec.pts[0][3] : Date.now());
  const stamp = `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`;
  if (own) await addToLibrary({ name: '我的軌跡 ' + stamp, pts: rec.pts.map((p) => [p[0], p[1], p[2], p[3]]), wpts: rec.wpts.map((w) => w.slice()), photos: rec.photos.map((x) => Object.assign({}, x)) }); // with the times: they go into the GPX file
  const k = typeof teamSaveTrails === 'function' ? await teamSaveTrails(stamp) : 0; // the leader keeps the members' trails too
  savedSig = sig;
  return [own, k];
}
$('rec-save').addEventListener('click', async () => {
  if (rec.pts.length < 2) return;
  const [, k] = await saveTrails(false);
  toast(k ? `已存入「路線 → 我的路線」，連同 ${k} 位隊員的軌跡` : '已存入「路線 → 我的路線」');
});

// Android pauses apps with the screen off unless they are exempt from battery saving. Inside the Android app the
// system's own one-tap question is shown when recording starts, so nobody has to find the setting.
const NATIVE_BATT = !!(window.Capacitor && typeof Capacitor.nativePromise === 'function' &&
  (Capacitor.PluginHeaders || []).some((h) => h.name === 'BatteryOptimization'));
async function askBatteryExempt() {
  if (!NATIVE_BATT) return;
  try {
    const r = await Capacitor.nativePromise('BatteryOptimization', 'isBatteryOptimizationEnabled', {});
    if (r && r.enabled) {
      toast('請在接下來的詢問選「允許」，螢幕關閉時才能不中斷地記錄。', 6000);
      await Capacitor.nativePromise('BatteryOptimization', 'requestIgnoreBatteryOptimization', {});
    }
  } catch (e) { /* not available: recording still works, with possible gaps */ }
}
$('rec-toggle').addEventListener('click', () => {
  rec.on = !rec.on;
  if (rec.on) { askBatteryExempt(); ensureCompass(); ensureAudio(); startGps(); if (!follow) setFollow(1); }
  setWake(); saveRec(); renderRec(true);
  if (typeof teamRecChanged === 'function') teamRecChanged(false); // the leader recording is what makes the members' trails be kept
});
$('rec-export').addEventListener('click', exportRec);
$('rec-clear').addEventListener('click', () => {
  if (!confirm(rec.photos.length ? '清除已記錄的軌跡和照片？尚未存入「我的路線」的會消失（相簿裡的原圖不受影響）。' : '清除已記錄的軌跡？尚未匯出的資料會消失。')) return;
  endRec();
});
// The recording is over and empty again; in a team, the members' trails of it with it.
function endRec() {
  rec = { on: false, pts: [], dist: 0, photos: [], wpts: [] }; setWake(); saveRec(); renderRec(true); renderRecWpts();
  renderPhotoMarks(); photoSweep(); // pictures of a recording that was not saved go with it
  if (typeof teamRecChanged === 'function') teamRecChanged(true);
}

$('dl-view').addEventListener('click', () => { const b = map.getBounds(); download({ w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth() }); });
$('dl-route').addEventListener('click', () => { if (route) download(routeBounds(0.01)); });
$('dl-cancel').addEventListener('click', () => { dlAbort = true; });
$('dl-clear').addEventListener('click', async () => {
  if (!confirm('刪除所有已下載的離線地圖？')) return;
  await caches.delete(TILE_CACHE); $('dl-status').textContent = '已刪除。'; showUsage();
});

$('tint').value = tintPref;
$('tint').addEventListener('change', () => { tintPref = $('tint').value; store.set('tint', tintPref); applyTint(); });
$('contrast').value = contrastPref;
$('contrast').addEventListener('change', () => { contrastPref = $('contrast').value; store.set('contrast', contrastPref); applyContrast(); });
$('shade').value = shadePref;
$('shade').addEventListener('change', () => {
  shadePref = $('shade').value; store.set('shade', shadePref);
  map.setLayoutProperty('hills', 'visibility', shadePref === 'off' ? 'none' : 'visible');
  if (shadePref !== 'off') map.setPaintProperty('hills', 'hillshade-exaggeration', SHADE[shadePref]);
});
document.querySelectorAll('input[name=base]').forEach((r) => {
  r.checked = r.value === basePref;
  r.addEventListener('change', () => { basePref = r.value; store.set('base', basePref); applyBase(); });
});

$('peak-n').value = String(KIND_MAX[0]);
$('peak-n').addEventListener('change', (e) => {
  KIND_MAX[0] = +e.target.value; store.set('peakN', KIND_MAX[0]);
  peaks.key = ''; map.triggerRepaint();
});
$('font').value = store.get('font', 'huge');
$('font').addEventListener('change', (e) => {
  store.set('font', e.target.value); setFont(e.target.value);
  peaks.key = ''; map.triggerRepaint();
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') setWake(); else if (rec.pts.length) saveRec();
});
window.addEventListener('pagehide', () => { if (rec.pts.length) saveRec(); });

map.on('zoom', () => { if (!real.on) document.body.classList.toggle('far', map.getZoom() < 11.5); });
map.on('moveend', () => {
  if (real.on) return;
  applyBase();
  const c = map.getCenter();
  store.set('view', { c: [+c.lng.toFixed(5), +c.lat.toFixed(5)], z: +map.getZoom().toFixed(2), b: Math.round(map.getBearing()) });
});

map.on('load', () => {
  map.addSource('route', { type: 'geojson', data: EMPTY });
  map.addSource('rec', { type: 'geojson', data: EMPTY });
  const round = { 'line-join': 'round', 'line-cap': 'round' };
  map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#fff', 'line-width': 7, 'line-opacity': 0.85 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#b0007a', 'line-width': 4 } });
  map.addLayer({ id: 'rec-gap', type: 'line', source: 'rec', filter: ['==', ['get', 'g'], 1], paint: { 'line-color': '#111', 'line-width': 2.5, 'line-dasharray': [1.5, 2] } });
  map.addLayer({ id: 'rec-case', type: 'line', source: 'rec', filter: ['==', ['get', 'g'], 0], layout: round, paint: { 'line-color': '#111', 'line-width': 9 } });
  map.addLayer({ id: 'rec', type: 'line', source: 'rec', filter: ['==', ['get', 'g'], 0], layout: round, paint: { 'line-color': '#ffd600', 'line-width': 5.5 } });

  ghost.canvas = document.createElement('canvas');
  ghost.canvas.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;z-index:1';
  map.getContainer().appendChild(ghost.canvas);
  ghost.ctx = ghost.canvas.getContext('2d');
  map.addLayer({ id: 'ghost', type: 'custom', renderingMode: '2d', render: (gl, matrix) => drawGhost(matrix) });

  set3d(is3d, false);
  applyBase();
  (async () => {
    const old = store.get('route', null); // route saved by the first version: move it into the library
    if (old && old.pts && old.pts.length > 1) {
      const r = await addToLibrary(old);
      if (r.id) { store.set('routeId', r.id); store.del('route'); }
    } else await loadLibrary();
    const r = library.find((x) => x.id === store.get('routeId', null));
    if (r) setRoute(r);
    if (r && navOn) { startGps(); setFollow(1); setWake(); } // navigation was running when the page was closed
    else if (navOn) { navOn = false; store.set('navOn', false); }
  })();
  renderRec(true); renderPhotoMarks(); renderRecWpts();
  if (rec.on) { startGps(); setFollow(1); setWake(); }
  else { startGps(); setFollow(1); } // ask for the position straight away: the app opens in bird's-eye view of where you stand
  window._ready = true;
});

$('ver').textContent = APP_VERSION;
if ('serviceWorker' in navigator && location.protocol !== 'file:') {
  if (navigator.serviceWorker.controller) { // an older copy is running: switch to the new one as soon as it takes over
    let reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', () => { if (!reloaded) { reloaded = true; location.reload(); } });
  }
  navigator.serviceWorker.register('sw.js?' + APP_VERSION).catch(() => {});
}
