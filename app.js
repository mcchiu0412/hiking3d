'use strict';
/* 登山 3D 導航 — MapLibre GL JS, no build step. */

const APP_VERSION = 'v23'; // shown on the map; raise it with every release, together with the two ?v= numbers in index.html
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
    dem: { type: 'raster-dem', tiles: [DEM_URL], tileSize: 256, maxzoom: DEM_MAXZ, encoding: 'terrarium', attribution: '地形：AWS Terrain Tiles、山名：© OpenStreetMap 貢獻者' },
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
  style.layers.push({ id, type: 'raster', source: id, layout: { visibility: 'none' } });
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
let seeThrough = store.get('seeThrough', false);

function resolveBase() {
  if (basePref !== 'auto') return basePref;
  const c = map.getCenter();
  return inTaiwan(c.lng, c.lat) ? 'rudy' : 'topo';
}
function applyBase() {
  const want = resolveBase();
  if (want !== activeBase) {
    activeBase = want;
    for (const id of Object.keys(BASES)) map.setLayoutProperty(id, 'visibility', id === want ? 'visible' : 'none');
    $('base-now').textContent = '目前使用：' + BASES[want].name;
  }
  applySeeThrough();
}
/* X-ray terrain. MapLibre has no translucent terrain, so this steps in at the WebGL level: while see-through is on,
   every terrain tile is drawn without being rejected by the depth test, and the map texture is made partly
   transparent, so the ground behind a hill blends through the hill. The side skirts MapLibre hangs under each
   tile (u_ele_delta) are flattened, otherwise they would show as walls. */
const xray = { on: false, applied: null, progs: new WeakMap() };
(function installXray() {
  const gl = map.painter.context.gl;
  const drawEl = gl.drawElements.bind(gl);
  // Only this one call is replaced, and only while see-through is on. The GL state it changes is read first and
  // put back straight after, so MapLibre's own record of the state stays true.
  gl.drawElements = (mode, count, type, offset) => {
    if (xray.on) {
      const p = gl.getParameter(gl.CURRENT_PROGRAM);
      let r = p && xray.progs.get(p);
      if (p && !r) { // the on-screen terrain program is the one with both of these uniforms
        r = { ele: gl.getUniformLocation(p, 'u_ele_delta'), fog: gl.getUniformLocation(p, 'u_fog_matrix') };
        xray.progs.set(p, r);
      }
      if (r && r.ele && r.fog) {
        const func = gl.getParameter(gl.DEPTH_FUNC), delta = gl.getUniform(p, r.ele);
        gl.uniform1f(r.ele, 0); gl.depthFunc(gl.ALWAYS);
        drawEl(mode, count, type, offset);
        gl.depthFunc(func); gl.uniform1f(r.ele, delta);
        return;
      }
    }
    drawEl(mode, count, type, offset);
  };
})();
function refreshTerrainTextures() { // the ground is drawn from cached textures; throw them away so they are redrawn
  try { if (map.terrain) map.terrain.tileManager.freeRtt(); } catch (e) { /* internal API, optional */ }
  map.triggerRepaint();
}
function applySeeThrough() {
  const on = seeThrough && is3d;
  xray.on = on;
  if (xray.applied !== on) { // switching: without this the ground kept its half-transparent textures after turning off
    xray.applied = on;
    for (const ms of [0, 400, 1000]) setTimeout(refreshTerrainTextures, ms);
  }
  map.setPaintProperty('bg', 'background-opacity', on ? 0 : 1);
  for (const id of Object.keys(BASES)) map.setPaintProperty(id, 'raster-opacity', on ? 0.5 : 1);
  // shading is opaque where it is dark, which would block the view through a shaded slope
  if (shadePref !== 'off') map.setPaintProperty('hills', 'hillshade-exaggeration', SHADE[shadePref] * (on ? 0.5 : 1));
  $('b-see').classList.toggle('on', seeThrough);
  map.triggerRepaint();
}
function set3d(on, animate = true) {
  is3d = on; store.set('is3d', on);
  map.setTerrain(on ? { source: 'dem', exaggeration: 1 } : null);
  if (animate) map.easeTo({ pitch: on ? 60 : 0, duration: 600 });
  $('b-3d').classList.toggle('on', on);
  applySeeThrough();
  scheduleGhostRebuild();
}

/* ---------- see-through overlay: draws routes on top of the terrain so parts hidden behind a ridge stay visible ---------- */
const ghost = { canvas: null, ctx: null, lines: {}, src: {}, timer: 0 };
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
      if (seeThrough || real.on) map.triggerRepaint();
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

function buildGhostLine(pts, color) {
  if (!pts || pts.length < 2) return null;
  const step = Math.max(1, Math.ceil(pts.length / 2000));
  const xyz = [], ll = [];
  for (let i = 0; i < pts.length; i += step) {
    const p = pts[i];
    let e = terrainEle(p[0], p[1]);
    if (e == null) e = demSample(p[0], p[1], HID_Z, 0);
    if (e == null) e = (p[2] != null && isFinite(p[2])) ? p[2] : 0;
    const m = maplibregl.MercatorCoordinate.fromLngLat([p[0], p[1]], e + 2);
    xyz.push(m.x, m.y, m.z);
    ll.push(p[0], p[1], e);
  }
  return { xyz: Float64Array.from(xyz), ll: Float64Array.from(ll), hid: new Uint8Array(ll.length / 3), color };
}
function rebuildGhost() {
  ghost.lines.route = buildGhostLine(ghost.src.route, '200,0,140');
  ghost.lines.rec = buildGhostLine(ghost.src.rec, '21,101,192');
  ghost.camKey = '';
  map.triggerRepaint();
}
/* Which points of a line can the camera not see? Walk from each point toward the camera and check whether the
   terrain rises above the line of sight. Depends only on where the camera is, not on where it looks. */
const HID_Z = 12; // elevation tile zoom for the check: about 35 m per pixel
function computeHidden(line, cam) {
  const ll = line.ll, hid = line.hid, n = hid.length;
  const kx = RAD * EARTH_R * Math.cos(cam.lat * RAD), ky = RAD * EARTH_R;
  for (let i = 0; i < n; i++) {
    const lon = ll[i * 3], lat = ll[i * 3 + 1], e = ll[i * 3 + 2];
    const d = Math.hypot((cam.lon - lon) * kx, (cam.lat - lat) * ky);
    const steps = Math.max(6, Math.min(30, Math.round(d / 150)));
    let h = 0;
    for (let s = 1; s < steps; s++) {
      const t = s / steps; // 0 at the point, 1 at the camera
      if (t * d < 120 || (1 - t) * d < 200) continue; // the coarse grid is unreliable right next to either end
      const g = demSample(lon + (cam.lon - lon) * t, lat + (cam.lat - lat) * t, HID_Z, 0);
      if (g != null && g > e + (cam.alt - e) * t + 10) { h = 1; break; }
    }
    hid[i] = h;
  }
}
function scheduleGhostRebuild() {
  clearTimeout(ghost.timer);
  ghost.timer = setTimeout(rebuildGhost, 400);
}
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
  if (real.on) drawPeaks(ctx, m, W, H, cam);
  if (!(seeThrough && is3d)) return;
  // refresh the hidden/visible flags when the camera has moved or more elevation data has arrived
  const camKey = cam.lon.toFixed(4) + ',' + cam.lat.toFixed(4) + ',' + Math.round(cam.alt / 5) + ',' + dem.version;
  if (camKey !== ghost.camKey) {
    const now = performance.now();
    if (now - (ghost.hidAt || 0) > 250) {
      ghost.camKey = camKey; ghost.hidAt = now;
      for (const line of Object.values(ghost.lines)) if (line) computeHidden(line, cam);
    } else { clearTimeout(ghost.again); ghost.again = setTimeout(() => map.triggerRepaint(), 270); }
  }
  const EPS = 1e-6;
  ctx.lineJoin = 'round'; ctx.lineCap = 'round';
  for (const line of Object.values(ghost.lines)) {
    if (!line) continue;
    const a = line.xyz, hid = line.hid;
    ctx.beginPath();
    let px = 0, py = 0, pok = false, pen = false;
    for (let j = 0; j < hid.length; j++) {
      const x = a[j * 3], y = a[j * 3 + 1], z = a[j * 3 + 2];
      const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
      const ok = cw > EPS;
      let sx = 0, sy = 0;
      if (ok) {
        sx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * 0.5 + 0.5) * W;
        sy = (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * 0.5) * H;
      }
      // draw only the stretches the terrain hides; the map itself already shows the rest
      if (j > 0 && ok && pok && (hid[j] || hid[j - 1])) {
        if (!pen) ctx.moveTo(px, py);
        ctx.lineTo(sx, sy); pen = true;
      } else pen = false;
      px = sx; py = sy; pok = ok;
    }
    ctx.setLineDash([]);
    ctx.lineWidth = 8; ctx.strokeStyle = 'rgba(255,255,255,0.9)'; ctx.stroke();
    ctx.setLineDash([9, 8]);
    ctx.lineWidth = 4.5; ctx.strokeStyle = `rgb(${line.color})`; ctx.stroke();
  }
  ctx.setLineDash([]);
}
window._drawGhost = drawGhost;

/* ---------- summit names in real view: the nearest few named peaks that are on screen and not behind a ridge ---------- */
const peaks = { list: null, asked: false, sel: [], key: '', at: 0 };
const PEAK_MAX = 6, PEAK_RANGE = 40000, PEAK_NEAR = 80, PEAK_MIN_H = 1000;
function loadPeaks() { // [[lon, lat, height or 0, name]], from OpenStreetMap
  if (peaks.asked) return;
  peaks.asked = true;
  fetch('peaks.json').then((r) => r.json()).then((a) => { peaks.list = a; peaks.key = ''; map.triggerRepaint(); })
    .catch(() => { setTimeout(() => { peaks.asked = false; }, 30000); });
}
function projectPt(m, x, y, z, W, H) {
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (cw <= 1e-6) return null;
  return [((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw * 0.5 + 0.5) * W, (0.5 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw * 0.5) * H];
}
function pickPeaks(m, W, H, cam) {
  const kx = RAD * EARTH_R * Math.cos(cam.lat * RAD), ky = RAD * EARTH_R;
  const dLat = PEAK_RANGE / ky, dLon = PEAK_RANGE / kx, cand = [];
  for (const p of peaks.list) {
    if (Math.abs(p[1] - cam.lat) > dLat || Math.abs(p[0] - cam.lon) > dLon) continue;
    const d = Math.hypot((p[0] - cam.lon) * kx, (p[1] - cam.lat) * ky);
    if (d > PEAK_RANGE || d < PEAK_NEAR) continue;
    cand.push([d, p]);
  }
  cand.sort((a, b) => a[0] - b[0]);
  const sel = [];
  let checked = 0;
  for (const [d, p] of cand) {
    const g = demSample(p[0], p[1], HID_Z, 1);
    if (!p[2] && g == null) continue; // height not known yet
    if ((p[2] || g) < PEAK_MIN_H) continue; // listed height, or the terrain's where none is listed
    const e = Math.max(p[2] || 0, g != null ? g : 0);
    const mc = maplibregl.MercatorCoordinate.fromLngLat([p[0], p[1]], e);
    const s = projectPt(m, mc.x, mc.y, mc.z, W, H);
    if (!s || s[0] < 0 || s[0] > W || s[1] < 0 || s[1] > H) continue;
    if (++checked > 60) break;
    // is there ground above the line of sight between the camera and the summit?
    const steps = Math.max(6, Math.min(40, Math.round(d / 150)));
    let hidden = false;
    for (let i = 1; i < steps && !hidden; i++) {
      const t = i / steps; // 0 at the summit, 1 at the camera
      if (t * d < 200 || (1 - t) * d < 200) continue;
      const h = demSample(p[0] + (cam.lon - p[0]) * t, p[1] + (cam.lat - p[1]) * t, HID_Z, 0);
      if (h != null && h > e + (cam.alt - e) * t + 15) hidden = true;
    }
    if (hidden) continue;
    sel.push({ x: mc.x, y: mc.y, z: mc.z, name: p[3], sub: (p[2] ? p[2] + ' m・' : '') + (d < 1000 ? Math.round(d / 10) * 10 + ' m' : (d / 1000).toFixed(1) + ' km') });
    if (sel.length >= PEAK_MAX) break;
  }
  return sel;
}
function drawPeaks(ctx, m, W, H, cam) {
  if (!peaks.list) { loadPeaks(); return; }
  const now = performance.now();
  const key = [cam.lon.toFixed(4), cam.lat.toFixed(4), Math.round(cam.alt / 5), Math.round(map.getBearing() / 2), Math.round(map.getPitch() / 2), W, H, dem.version].join();
  if (key !== peaks.key) {
    if (now - peaks.at > 300) { peaks.key = key; peaks.at = now; peaks.sel = pickPeaks(m, W, H, cam); }
    else { clearTimeout(peaks.again); peaks.again = setTimeout(() => map.triggerRepaint(), 320); }
  }
  const F = 'system-ui, -apple-system, "PingFang TC", "Noto Sans TC", "Microsoft JhengHei", sans-serif';
  const boxes = [];
  ctx.textAlign = 'center'; ctx.textBaseline = 'alphabetic'; ctx.lineJoin = 'round'; ctx.setLineDash([]);
  for (const p of peaks.sel) { // nearest first, so a nearer name keeps the lower place
    const s = projectPt(m, p.x, p.y, p.z, W, H);
    if (!s || s[0] < -50 || s[0] > W + 50 || s[1] < 0 || s[1] > H + 50) continue;
    ctx.font = '700 16px ' + F;
    const w = Math.max(ctx.measureText(p.name).width, 70) + 10;
    const xMin = w / 2 + (real.hover ? 92 : 4), xMax = W - w / 2 - 74; // keep clear of the height lever and the buttons
    const x0 = Math.max(xMin, Math.min(xMax, s[0]));
    const free = (x, top) => !boxes.some((b) => Math.abs(b[0] - x) < (b[2] + w) / 2 + 4 && Math.abs(b[1] - top) < 38);
    let x = x0, top = Math.max(4, s[1] - 62), found = false;
    // straight above the summit if there is room; otherwise higher, then to either side
    for (const dx of [0, 1, -1, 2, -2, 3, -3]) {
      const xx = x0 + dx * (w + 8);
      if (xx < xMin || xx > xMax) continue;
      for (let t = Math.max(4, s[1] - 62); t >= 4 && !found; t -= 38) if (free(xx, t)) { x = xx; top = t; found = true; }
      if (found) break;
    }
    if (!found) continue; // no room left for this name
    boxes.push([x, top, w, s, p]);
  }
  for (const [x, top, , s] of boxes) { // all the pointers first, so none runs across a name
    ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 3.5;
    ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(x, top + 38); ctx.stroke();
    ctx.strokeStyle = '#b71c1c'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(s[0], s[1]); ctx.lineTo(x, top + 38); ctx.stroke();
    ctx.fillStyle = '#b71c1c'; ctx.strokeStyle = '#fff'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.arc(s[0], s[1], 4, 0, 2 * Math.PI); ctx.fill(); ctx.stroke();
  }
  ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = 4;
  for (const [x, top, , , p] of boxes) {
    ctx.font = '700 16px ' + F;
    ctx.strokeText(p.name, x, top + 16); ctx.fillStyle = '#7f0000'; ctx.fillText(p.name, x, top + 16);
    ctx.font = '600 12px ' + F;
    ctx.strokeText(p.sub, x, top + 32); ctx.fillStyle = '#222'; ctx.fillText(p.sub, x, top + 32);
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
const meMarker = new maplibregl.Marker({ element: meEl, rotationAlignment: 'map', pitchAlignment: 'map' });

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
function startGps() {
  if (watchId != null) return;
  if (!('geolocation' in navigator)) { toast('這個瀏覽器不支援定位'); gpsStatus('這個瀏覽器不支援定位'); return; }
  if (!window.isSecureContext) { toast('定位需要 https 連線'); gpsStatus('定位需要 https 連線'); return; }
  gpsStatus('定位中…');
  watchId = navigator.geolocation.watchPosition(onFix, onGpsError, GPS_OPT);
  // A quick coarse answer first: indoors the precise one can take a long time (or never comes).
  navigator.geolocation.getCurrentPosition((p) => { if (!fix) onFix(p); }, () => {}, { enableHighAccuracy: false, maximumAge: 60000, timeout: 15000 });
  // Some iOS home-screen apps never call back at all: start the watch again when nothing has arrived.
  clearTimeout(gpsDog);
  gpsDog = setTimeout(() => {
    if (fix || watchId == null) return;
    navigator.geolocation.clearWatch(watchId); watchId = null;
    if (++gpsTries <= 3) { startGps(); gpsStatus(`定位中…（已等 ${gpsTries * 20} 秒，重試第 ${gpsTries} 次）`); }
    else { gpsTries = 0; gpsStatus('定位沒有回應（系統未回報位置，也未回報錯誤）'); toast('手機一直沒有回報位置。請確認「設定 → 隱私權與安全性 → 定位服務」已開啟，再按一次「定位」。', 9000); }
  }, 20000);
}
function onGpsError(err) {
  const detail = `代碼 ${err.code}` + (err.message ? `：${err.message}` : '');
  if (err.code === 1) {
    toast('定位權限被拒絕。iPhone：設定 → 隱私權與安全性 → 定位服務 →「Safari 網站」選「使用 App 期間」；Android：瀏覽器的網站設定允許位置。', 10000);
    gpsStatus(`定位被拒絕（${detail}）`);
    navigator.geolocation.clearWatch(watchId); watchId = null; clearTimeout(gpsDog); setFollow(0);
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
      // open straight into real view: it is what sets this app apart
      autoReal = false;
      setRealView(true, false);
      if (real.h == null) toast('實景模式：點一下畫面啟用指南針，畫面就會跟著手機的方向轉。按「實景」可回到地圖。', 8000);
      else toast('實景模式：轉動手機環顧四周。按「實景」可回到地圖。', 5000);
    } else if (follow) map.flyTo({ center: fix.p, zoom: Math.max(map.getZoom(), 15), duration: 1200 });
    autoReal = false;
  } else if (follow) {
    const o = { center: fix.p, duration: 800, easing: (t) => t };
    if (follow === 2 && heading != null) o.bearing = heading;
    map.easeTo(o);
  }
  recordPoint();
  updateNav();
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
const real = { on: false, hover: false, eye: 15, h: null, p: null, raf: 0, t: 0, ground: null, anchor: null, key: '' };
const EYE_HEIGHT = 15;   // metres above the terrain model, so its coarse grid does not block the view
const DEFAULT_FOV = 36.87, REAL_FOV = 55, REAL_FAR = 60000; // REAL_FAR: how far real view draws, metres
// hover: the same view from straight above your own position, at a height set with the slider (log scale)
const HOVER_MIN = 20, HOVER_MAX = 3000;
let hoverH = Math.max(HOVER_MIN, Math.min(HOVER_MAX, store.get('hoverH', 300)));
function renderReal() {
  if (!real.on) return;
  real.raf = requestAnimationFrame(renderReal);
  const now = performance.now();
  if (now - real.t < 50) return;
  real.t = now;
  const pos = viewPos() || real.anchor;
  const g = groundEle(pos[0], pos[1]);
  // rise at once so the camera is never under the surface; settle downwards gently
  if (g != null) real.ground = real.ground == null || g > real.ground ? g : real.ground + (g - real.ground) * 0.2;
  const ground = real.ground != null ? real.ground : (!sim && fix && fix.alt != null ? fix.alt : 0);
  const brg = real.h != null ? real.h : map.getBearing();
  let pitch = Math.max(real.hover ? 5 : 25, Math.min(140, real.p != null ? real.p : map.getPitch()));
  if (Math.abs(pitch - 90) < 0.1) pitch = pitch < 90 ? 89.9 : 90.1; // exactly level has no ground point under the screen centre and never finishes loading
  const eye = real.eye;
  const key = [pos[0], pos[1], Math.round(ground), brg.toFixed(1), pitch.toFixed(1), Math.round(eye)].join();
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
  // MapLibre puts the far clipping plane at a distance in proportion to the camera's height above sea level, so
  // from low ground the mountains a few kilometres away were cut off. Draw to a fixed distance instead.
  const tr = map.transform;
  if (tr.overrideNearFarZ) { tr.overrideNearFarZ(tr.height / 50, REAL_FAR * tr.pixelsPerMeter); map.triggerRepaint(); }
}
// Tile detail for real view: simply by distance from the camera. MapLibre's default lowers detail sharply at
// grazing angles, which at eye level leaves the ground around you as a smear of low-zoom tiles.
function realTileZoom(centerZoom, dist2d, distZ, distCenter) {
  return centerZoom - 1 + Math.log2(distCenter / Math.max(Math.hypot(dist2d, distZ), distCenter / 8));
}
function setTileZoomFn(fn) {
  for (const id of Object.keys(BASES).concat(['dem', 'dem2', 'route', 'rec'])) {
    const s = map.getSource(id);
    if (s) s.calculateTileZoom = fn;
  }
}
function hoverLabel() {
  $('hover-val').textContent = hoverH < 1000 ? Math.round(hoverH) + ' m' : (hoverH / 1000).toFixed(2) + ' km';
  const f = Math.log(hoverH / HOVER_MIN) / Math.log(HOVER_MAX / HOVER_MIN);
  $('hover-fill').style.height = (f * 100) + '%';
  $('hover-thumb').style.bottom = `calc(16px + ${f} * (100% - 32px))`;
}
function setHoverH(h, save) {
  hoverH = Math.max(HOVER_MIN, Math.min(HOVER_MAX, h));
  if (real.hover) real.eye = hoverH;
  hoverLabel();
  if (save) store.set('hoverH', Math.round(hoverH));
}
function setRealView(on, hov) {
  hov = !!(on && hov);
  if (on === real.on && hov === real.hover) return;
  const was = real.on;
  real.on = on; real.hover = hov; real.eye = hov ? hoverH : EYE_HEIGHT; real.key = '';
  document.body.classList.toggle('hover', hov);
  $('b-hover').classList.toggle('on', hov);
  $('b-real').classList.toggle('on', on && !hov);
  $('hover-box').hidden = !hov;
  meEl.style.visibility = on && !hov ? 'hidden' : ''; // from the air your own position is worth seeing
  if (hov) {
    hoverLabel();
    toast('騰空：上下拖左側拉桿（或按 ▲▼）調整離地高度；轉動手機（或兩指旋轉畫面）可環顧四周。', 5000);
  }
  if (on && was) return; // only switched between eye level and hovering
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
    map.dragPan.disable();
    if (real.h == null) map.jumpTo({ center: pos, bearing: startBearing, pitch: hov ? 72 : 85, zoom: 15 });
    renderReal();
    if (hov) { /* its own hint is already on screen */ }
    else if (sim) toast('從選定的地點看出去。轉動手機可環顧四周。', 4000);
    else if (!fix) toast('尚未定位，先從畫面中心示範。可按「選點」指定地點，或按「定位」從你的位置看出去。', 5000);
    else if (compassAsked) setTimeout(() => { if (real.on && real.h == null) toast('收不到指南針，無法對準手機方位。可用兩指旋轉畫面。', 5000); }, 3000);
  } else {
    cancelAnimationFrame(real.raf);
    if (map.transform.clearNearFarZOverride) map.transform.clearNearFarZOverride();
    map.setCenterClampedToGround(true);
    map.setVerticalFieldOfView(DEFAULT_FOV);
    map.setSky(style.sky);
    map.jumpTo({ center: pos, pitch: 60, zoom: 15, bearing: map.getBearing() });
    map.setMaxPitch(85);
    map.dragPan.enable();
  }
}

function birdseye() {
  setRealView(false);
  if (!is3d) set3d(true, false);
  const c = viewPos() || map.getCenter().toArray();
  let brg = map.getBearing();
  if (sim) { /* picked place: keep the direction the map is facing */ }
  else if (route && fix && route.last != null) { // look along the route ahead
    const target = route.done + 800;
    let j = route.last + 1;
    while (j < route.pts.length - 1 && route.cum[j] < target) j++;
    if (dist(c, route.pts[j]) > 30) brg = bearing(c, route.pts[j]);
  } else if (heading != null) brg = heading;
  // camera 800 m above you and 1 km behind, looking at a point 500 m ahead of you
  const ground = groundEle(c[0], c[1]) || (!sim && fix && fix.alt) || 0;
  const camPos = destPoint(c, brg + 180, 1000), target = destPoint(c, brg, 500);
  const camAlt = Math.max(ground + 800, (groundEle(camPos[0], camPos[1]) || 0) + 400);
  const o = map.calculateCameraOptionsFromTo(new maplibregl.LngLat(camPos[0], camPos[1]), camAlt,
    new maplibregl.LngLat(target[0], target[1]), terrainEle(target[0], target[1]) || ground);
  follow = 0; setFollow(0);
  map.easeTo({ center: o.center, elevation: o.elevation, zoom: o.zoom, pitch: Math.min(o.pitch, 80), bearing: o.bearing, duration: 1200 });
  if (!sim && !fix) toast('尚未定位，先以畫面中心鳥瞰。可按「選點」指定地點，或按「定位」從目前位置鳥瞰。', 5000);
}

/* ---------- picked place: run bird's-eye / real view / see-through from any point on the map ---------- */
let sim = null, picking = false;
const simEl = document.createElement('div');
simEl.className = 'sim';
const simMarker = new maplibregl.Marker({ element: simEl });
function viewPos() { return sim || (fix && fix.p) || null; }
function renderPick() {
  const b = $('b-pick');
  b.textContent = picking ? '點地圖' : sim ? '清除' : '選點';
  b.classList.toggle('on', picking || !!sim);
  map.getCanvas().style.cursor = picking ? 'crosshair' : '';
}
function setSim(p) {
  sim = p; picking = false;
  if (p) {
    simMarker.setLngLat(p).addTo(map);
    real.ground = null; real.key = '';
    const e = groundEle(p[0], p[1]);
    toast(`已選地點 ${p[1].toFixed(5)}°, ${p[0].toFixed(5)}°` + (e != null ? `，地形高度約 ${Math.round(e)} m` : '') + '。可按「鳥瞰」或「實景」。', 5000);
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
    const eleN = n.getElementsByTagName('ele')[0], nameN = n.getElementsByTagName('name')[0];
    const ele = eleN ? parseFloat(eleN.textContent) : NaN;
    return { lon: parseFloat(n.getAttribute('lon')), lat: parseFloat(n.getAttribute('lat')), ele: isFinite(ele) ? ele : null, name: nameN ? nameN.textContent.trim() : '' };
  }).filter((p) => isFinite(p.lon) && isFinite(p.lat));
  let trk = read('trkpt');
  if (trk.length < 2) trk = read('rtept');
  if (trk.length < 2) throw new Error('GPX 檔裡沒有軌跡或路線');
  const nameN = doc.querySelector('trk > name, rte > name, metadata > name');
  return {
    name: nameN ? nameN.textContent.trim() : '',
    pts: trk.map((p) => [+p.lon.toFixed(6), +p.lat.toFixed(6), p.ele == null ? null : +p.ele.toFixed(1)]),
    wpts: read('wpt').slice(0, 200).map((p) => [+p.lon.toFixed(6), +p.lat.toFixed(6), p.name]),
  };
}
/* GPX library, kept on the device in IndexedDB */
const lib = {
  p: null,
  open() {
    if (!this.p) {
      this.p = new Promise((res, rej) => {
        const r = indexedDB.open('hiking3d', 1);
        r.onupgradeneeded = () => r.result.createObjectStore('routes', { keyPath: 'id' });
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
    }
    return this.p;
  },
  async run(mode, fn) {
    const d = await this.open();
    return new Promise((res, rej) => {
      const t = d.transaction('routes', mode);
      const rq = fn(t.objectStore('routes'));
      t.oncomplete = () => res(rq && rq.result);
      t.onerror = () => rej(t.error); t.onabort = () => rej(t.error);
    });
  },
  all() { return this.run('readonly', (s) => s.getAll()); },
  put(r) { return this.run('readwrite', (s) => s.put(r)); },
  del(id) { return this.run('readwrite', (s) => s.delete(id)); },
};
let library = []; // [{ id, name, pts, wpts, km, up, added }]
async function loadLibrary() {
  try { library = (await lib.all()).sort((a, b) => b.added - a.added); } catch (e) { /* keep what is in memory */ }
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
    name: data.name || '路線', pts, wpts: data.wpts || [], added: Date.now(),
    km: +(m / 1000).toFixed(1), up: hasEle ? Math.round(cumAscent(pts, 5)[pts.length - 1]) : null,
  };
  try { await lib.put(item); await loadLibrary(); }
  catch (e) {
    library = [item].concat(library.filter((r) => r.id !== item.id)); renderRouteList();
    toast('這個瀏覽器無法保存路線（可能是私密瀏覽模式），關閉後需重新加入。', 6000);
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
    row.className = 'item' + (route && route.id === r.id ? ' on' : '');
    const pick = document.createElement('button');
    pick.type = 'button'; pick.className = 'pick';
    const b = document.createElement('b'); b.textContent = r.name;
    const s = document.createElement('span');
    s.textContent = `${r.km} km` + (r.up != null ? `｜爬升 ${r.up} m` : '') + (route && route.id === r.id ? '｜使用中' : '');
    pick.append(b, s);
    pick.addEventListener('click', () => { selectRoute(r); openSheet(''); });
    const del = document.createElement('button');
    del.type = 'button'; del.className = 'del'; del.textContent = '刪除';
    del.addEventListener('click', async () => {
      if (!confirm(`從列表刪除「${r.name}」？`)) return;
      if (route && route.id === r.id) clearRoute(true);
      library = library.filter((x) => x.id !== r.id);
      try { await lib.del(r.id); } catch (e) { /* ignore */ }
      renderRouteList();
    });
    row.append(pick, del);
    box.appendChild(row);
  }
}

function setRoute(data) {
  clearRoute(false);
  const pts = data.pts, n = pts.length;
  const cum = new Float64Array(n);
  for (let i = 1; i < n; i++) cum[i] = cum[i - 1] + dist(pts[i - 1], pts[i]);
  route = {
    id: data.id || null, name: data.name || '路線', pts, cum, asc: cumAscent(pts, 5), total: cum[n - 1],
    hasEle: pts.filter((p) => p[2] != null).length > n / 2, last: null, done: 0, wpts: data.wpts || [],
  };
  map.getSource('route').setData(lineFeature(pts));
  for (const w of route.wpts) {
    const el = document.createElement('div');
    el.className = 'wpt'; el.textContent = w[2] || '•';
    wptMarkers.push(new maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([w[0], w[1]]).addTo(map));
  }
  ghost.src.route = pts; scheduleGhostRebuild();
  for (const id of ['route-fit', 'route-rev', 'route-clear', 'dl-route', 'nav-toggle']) $(id).disabled = false;
  renderNav();
  renderRouteInfo();
  updateNav();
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
  setWake(rec.on || navOn);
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
  route = null; offCount = 0;
  if (forget) { navOn = false; store.set('navOn', false); }
  if (map.getSource('route')) map.getSource('route').setData(EMPTY);
  wptMarkers.forEach((m) => m.remove()); wptMarkers = [];
  ghost.src.route = null; scheduleGhostRebuild();
  if (forget) store.del('routeId');
  for (const id of ['route-fit', 'route-rev', 'route-clear', 'dl-route', 'nav-toggle']) $(id).disabled = true;
  renderNav();
  if (forget) setWake(rec.on);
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
  ctx.fillStyle = '#3d5248'; ctx.font = '11px system-ui, sans-serif';
  ctx.fillText(Math.round(hi) + ' m', 4, 11);
  ctx.fillText(Math.round(lo) + ' m', 4, H - 3);
  if (fix && route.last != null) {
    ctx.strokeStyle = '#1565c0'; ctx.lineWidth = 2;
    ctx.beginPath(); ctx.moveTo(X(route.done), 0); ctx.lineTo(X(route.done), H); ctx.stroke();
  }
}

/* ---------- track recording ---------- */
let rec = store.get('rec', { on: false, pts: [], dist: 0 }); // pts: [lon,lat,ele,timeMs]
let unsaved = 0, wakeLock = null;

async function setWake(on) {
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
  toast('這支手機無法由網頁保持螢幕開啟。請到系統設定把「自動鎖定」改成「永不」，否則螢幕一關記錄就會中斷。', 9000);
}
// Pocket lock: the screen stays on (a web page gets no GPS once it is off) but goes black and ignores touches.
let pocketTimer = 0;
function setPocket(on) {
  $('pocket').hidden = !on;
  if (on) { openSheet(''); setWake(true); renderPocket(); }
}
function renderPocket() {
  if ($('pocket').hidden) return;
  $('pocket-info').textContent = (rec.on ? '記錄中 ' : '記錄已暫停 ') + (rec.dist / 1000).toFixed(2) + ' km';
}
function saveRec() { unsaved = 0; if (!store.set('rec', rec)) toast('儲存空間不足，請先匯出軌跡'); }
function recordPoint() {
  if (!rec.on || !fix || fix.acc > 50) return;
  const last = rec.pts[rec.pts.length - 1];
  let d = 0;
  if (last) {
    d = dist(last, fix.p); if (d < 5) return;
    const gap = fix.t - last[3];
    if (gap > 180000) toast(`記錄中斷了 ${Math.round(gap / 60000)} 分鐘（螢幕關閉或 App 被關掉期間收不到定位），已從目前位置接續。`, 8000);
  }
  rec.pts.push([+fix.p[0].toFixed(6), +fix.p[1].toFixed(6), fix.alt == null ? null : +fix.alt.toFixed(1), fix.t]);
  rec.dist += d;
  if (++unsaved >= 5) saveRec();
  renderRec(true);
}
function renderRec(lineChanged) {
  const n = rec.pts.length;
  $('r-dist').textContent = (rec.dist / 1000).toFixed(2);
  const sec = n > 1 ? Math.round((rec.pts[n - 1][3] - rec.pts[0][3]) / 1000) : 0;
  $('r-time').textContent = Math.floor(sec / 3600) + ':' + String(Math.floor(sec % 3600 / 60)).padStart(2, '0');
  $('r-asc').textContent = n ? Math.round(cumAscent(rec.pts, 10)[n - 1]) : 0;
  $('rec-toggle').textContent = rec.on ? '暫停記錄' : (n ? '繼續記錄' : '開始記錄');
  $('rec-export').disabled = n < 2; $('rec-save').disabled = n < 2; $('rec-clear').disabled = n === 0;
  $('tab-rec').classList.toggle('live', rec.on);
  $('tab-rec').textContent = rec.on ? '● 記錄中' : '記錄';
  renderPocket();
  if (lineChanged && map.getSource('rec')) {
    map.getSource('rec').setData(n > 1 ? lineFeature(rec.pts) : EMPTY);
    ghost.src.rec = n > 1 ? rec.pts : null;
    if (n % 20 === 0 || !rec.on) scheduleGhostRebuild();
  }
}
function toGpx(name, pts) {
  const seg = pts.map((p) => `<trkpt lat="${p[1]}" lon="${p[0]}">${p[2] != null ? `<ele>${p[2]}</ele>` : ''}<time>${new Date(p[3]).toISOString()}</time></trkpt>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<gpx version="1.1" creator="Hiking3D" xmlns="http://www.topografix.com/GPX/1/1">\n<trk><name>${escXml(name)}</name><trkseg>\n${seg}\n</trkseg></trk>\n</gpx>\n`;
}
async function exportRec() {
  if (rec.pts.length < 2) return;
  const d = new Date(rec.pts[0][3]);
  const name = `track-${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}`;
  const file = new File([toGpx(name, rec.pts)], name + '.gpx', { type: 'application/gpx+xml' });
  if (navigator.maxTouchPoints > 0 && navigator.canShare && navigator.canShare({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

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
  const urls = listTiles(b, base.url, 7, zmax).concat(listTiles(b, DEM_URL, 6, DEM_MAXZ));
  const status = $('dl-status');
  if (urls.length > 8000) { status.textContent = `範圍太大（${urls.length} 張圖磚）。請放大地圖縮小範圍，或降低「最細層級」。`; return; }
  if (!('caches' in window)) { status.textContent = '這個瀏覽器不支援離線儲存（需以 HTTPS 開啟）。'; return; }
  if (!confirm(`將下載 ${urls.length} 張圖磚（${base.name}＋地形），約 ${Math.max(1, Math.round(urls.length * 0.04))} MB。要開始嗎？`)) return;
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
map.on('click', (e) => {
  if (picking) { setSim([+e.lngLat.lng.toFixed(6), +e.lngLat.lat.toFixed(6)]); return; }
  openSheet('');
});
$('b-pick').addEventListener('click', () => {
  ensureCompass();
  if (picking) { picking = false; renderPick(); }
  else if (sim) { setSim(null); toast('已清除選定地點，改回使用你的 GPS 位置。'); }
  else { if (real.on) setRealView(false); picking = true; openSheet(''); renderPick(); toast('請在地圖上點一下要模擬的地點', 4000); } // back to the map: a place cannot be picked from real view
});

$('b-loc').addEventListener('click', () => {
  ensureCompass(); ensureAudio(); startGps();
  setRealView(false);
  if (sim || picking) setSim(null);
  setFollow(follow === 1 ? 2 : 1);
  if (!fix) toast('定位中…');
});
$('b-bird').addEventListener('click', () => { ensureCompass(); ensureAudio(); birdseye(); });
$('b-real').addEventListener('click', () => { ensureCompass(); ensureAudio(); startGps(); setRealView(!(real.on && !real.hover), false); });
$('b-hover').addEventListener('click', () => { ensureCompass(); ensureAudio(); startGps(); setRealView(!real.hover, true); });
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
$('b-3d').addEventListener('click', () => { setRealView(false); set3d(!is3d); });
$('b-see').addEventListener('click', () => {
  seeThrough = !seeThrough; store.set('seeThrough', seeThrough);
  if (seeThrough && !is3d) set3d(true);
  applySeeThrough(); rebuildGhost();
  if (seeThrough) toast('透視：山體變半透明，可看到被擋住的道路與地形' + (route || rec.pts.length > 1 ? '；被擋住的 GPX 路段另以粗虛線標出' : ''), 4500);
});

$('gpx-file').addEventListener('change', async (ev) => {
  const files = Array.from(ev.target.files);
  ev.target.value = '';
  let last = null, bad = 0;
  for (const f of files) {
    try {
      const data = parseGpx(await f.text());
      if (!data.name) data.name = f.name.replace(/\.gpx$/i, '');
      last = await addToLibrary(data);
    } catch (e) { bad++; if (files.length === 1) toast('無法載入：' + e.message, 5000); }
  }
  if (last) selectRoute(last);
  if (bad && files.length > 1) toast(`${bad} 個檔案無法載入`, 5000);
});
$('route-fit').addEventListener('click', () => { fitRoute(); openSheet(''); });
$('route-rev').addEventListener('click', () => {
  if (!route) return;
  const data = { id: route.id, name: route.name, pts: route.pts.slice().reverse(), wpts: route.wpts };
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
$('rec-save').addEventListener('click', async () => {
  if (rec.pts.length < 2) return;
  const d = new Date(rec.pts[0][3]);
  const name = `我的軌跡 ${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  await addToLibrary({ name, pts: rec.pts.map((p) => [p[0], p[1], p[2]]), wpts: [] });
  toast('已存入「路線 → 我的路線」');
});

$('rec-toggle').addEventListener('click', () => {
  rec.on = !rec.on;
  if (rec.on) { ensureCompass(); ensureAudio(); startGps(); if (!follow) setFollow(1); }
  setWake(rec.on || navOn); saveRec(); renderRec(true);
});
$('rec-export').addEventListener('click', exportRec);
$('rec-pocket').addEventListener('click', () => setPocket(true));
const pocketDown = (e) => { e.preventDefault(); clearTimeout(pocketTimer); $('pocket').classList.add('hold'); pocketTimer = setTimeout(() => { $('pocket').classList.remove('hold'); setPocket(false); }, 2000); };
const pocketUp = () => { clearTimeout(pocketTimer); $('pocket').classList.remove('hold'); };
$('pocket').addEventListener('pointerdown', pocketDown);
['pointerup', 'pointercancel', 'pointerleave'].forEach((t) => $('pocket').addEventListener(t, pocketUp));
$('pocket').addEventListener('contextmenu', (e) => e.preventDefault());
$('rec-clear').addEventListener('click', () => {
  if (!confirm('清除已記錄的軌跡？尚未匯出的資料會消失。')) return;
  rec = { on: false, pts: [], dist: 0 }; setWake(navOn); saveRec(); renderRec(true);
});

$('dl-view').addEventListener('click', () => { const b = map.getBounds(); download({ w: b.getWest(), e: b.getEast(), s: b.getSouth(), n: b.getNorth() }); });
$('dl-route').addEventListener('click', () => { if (route) download(routeBounds(0.01)); });
$('dl-cancel').addEventListener('click', () => { dlAbort = true; });
$('dl-clear').addEventListener('click', async () => {
  if (!confirm('刪除所有已下載的離線地圖？')) return;
  await caches.delete(TILE_CACHE); $('dl-status').textContent = '已刪除。'; showUsage();
});

$('shade').value = shadePref;
$('shade').addEventListener('change', () => {
  shadePref = $('shade').value; store.set('shade', shadePref);
  map.setLayoutProperty('hills', 'visibility', shadePref === 'off' ? 'none' : 'visible');
  applySeeThrough();
});
document.querySelectorAll('input[name=base]').forEach((r) => {
  r.checked = r.value === basePref;
  r.addEventListener('change', () => { basePref = r.value; store.set('base', basePref); applyBase(); });
});

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') { if (rec.on || navOn) setWake(true); } else if (rec.pts.length) saveRec();
});
window.addEventListener('pagehide', () => { if (rec.pts.length) saveRec(); });

map.on('zoom', () => { if (!real.on) document.body.classList.toggle('far', map.getZoom() < 11.5); });
map.on('moveend', () => {
  if (real.on) return;
  applyBase();
  const c = map.getCenter();
  store.set('view', { c: [+c.lng.toFixed(5), +c.lat.toFixed(5)], z: +map.getZoom().toFixed(2), b: Math.round(map.getBearing()) });
});
map.on('idle', () => { if (seeThrough && is3d && (ghost.src.route || ghost.src.rec)) { if (!ghost.settled) { ghost.settled = true; rebuildGhost(); } } });
map.on('movestart', () => { ghost.settled = false; });

map.on('load', () => {
  map.addSource('route', { type: 'geojson', data: EMPTY });
  map.addSource('rec', { type: 'geojson', data: EMPTY });
  const round = { 'line-join': 'round', 'line-cap': 'round' };
  map.addLayer({ id: 'route-case', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#fff', 'line-width': 7, 'line-opacity': 0.85 } });
  map.addLayer({ id: 'route', type: 'line', source: 'route', layout: round, paint: { 'line-color': '#b0007a', 'line-width': 4 } });
  map.addLayer({ id: 'rec-case', type: 'line', source: 'rec', layout: round, paint: { 'line-color': '#fff', 'line-width': 6, 'line-opacity': 0.85 } });
  map.addLayer({ id: 'rec', type: 'line', source: 'rec', layout: round, paint: { 'line-color': '#1565c0', 'line-width': 3.5 } });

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
    if (r && navOn) { startGps(); setFollow(1); setWake(true); } // navigation was running when the page was closed
    else if (navOn) { navOn = false; store.set('navOn', false); }
  })();
  renderRec(true);
  if (rec.on) { startGps(); setFollow(1); setWake(true); }
  else { startGps(); setFollow(1); } // ask for the position straight away: the app opens in real view from where you stand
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
