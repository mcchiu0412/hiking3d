/* ---------- weather: hourly forecast for a place, and for a walk along the route ----------
   The forecast comes from a weather service over the network and is kept on the phone, so that what was fetched in the
   valley can still be read on the mountain. Where it comes from is one object in WX_SOURCES: another service can take
   its place without the rest changing. Coordinates are rounded to about a kilometre before they leave the phone. */
const WX_HOURS = 72;              // how far ahead is shown
const WX_FRESH = 60 * 60000;      // a forecast older than this is fetched again when there is a network
const WX_MAX_POINTS = 25;         // places along the route in one request
// "一般": 4 km an hour on the flat, 400 m of climb an hour, 800 m of descent an hour, all added up. No rests.
const WX_FLAT = 4000, WX_UP = 400, WX_DOWN = 800;

const WX_SOURCES = {
  // Open-Meteo: free for non-commercial use, no key, answers browsers directly. Data under CC BY 4.0.
  openmeteo: {
    credit: '天氣資料：Open-Meteo.com（CC BY 4.0）',
    async fetch(points) { // [{ lon, lat, ele }] -> [{ t: [seconds], temp, feel, pop, rain, code, cloud, wind, gust }]
      const q = (f) => points.map(f).join(',');
      const url = 'https://api.open-meteo.com/v1/forecast?latitude=' + q((p) => p.lat.toFixed(2)) + '&longitude=' + q((p) => p.lon.toFixed(2)) +
        '&elevation=' + q((p) => Math.round(p.ele || 0)) +
        '&hourly=temperature_2m,apparent_temperature,precipitation_probability,precipitation,weather_code,cloud_cover,wind_speed_10m,wind_gusts_10m' +
        '&wind_speed_unit=ms&timeformat=unixtime&timezone=auto&forecast_days=4';
      const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 15000);
      let j;
      try {
        const r = await fetch(url, { signal: ctl.signal, cache: 'no-store' });
        if (!r.ok) throw new Error('HTTP ' + r.status);
        j = await r.json();
      } finally { clearTimeout(timer); }
      const list = Array.isArray(j) ? j : [j];
      if (list.length !== points.length) throw new Error('answer does not match the request');
      return list.map((a) => {
        const h = a.hourly;
        return { t: h.time, temp: h.temperature_2m, feel: h.apparent_temperature, pop: h.precipitation_probability, rain: h.precipitation, code: h.weather_code, cloud: h.cloud_cover, wind: h.wind_speed_10m, gust: h.wind_gusts_10m };
      });
    },
  },
};
const wxSource = WX_SOURCES.openmeteo;

const wx = { pane: store.get('wxPane', 'here'), busy: false, here: store.get('wxHere', null), trip: store.get('wxTrip', null), plan: null };

/* ---------- what the numbers mean ---------- */
function wxSky(code, t) { // WMO weather code -> [picture, word]
  const hr = new Date(t * 1000).getHours(), night = hr < 6 || hr >= 18;
  if (code === 0) return [night ? '🌙' : '☀️', '晴'];
  if (code === 1) return [night ? '🌙' : '🌤️', '晴時多雲'];
  if (code === 2) return ['⛅', '多雲'];
  if (code === 3) return ['☁️', '陰'];
  if (code === 45 || code === 48) return ['🌫️', '霧'];
  if (code >= 51 && code <= 57) return ['🌦️', '毛毛雨'];
  if (code >= 61 && code <= 67) return ['🌧️', code >= 65 ? '大雨' : '雨'];
  if (code >= 71 && code <= 77) return ['🌨️', '雪'];
  if (code >= 80 && code <= 82) return ['🌧️', code === 82 ? '大陣雨' : '陣雨'];
  if (code === 85 || code === 86) return ['🌨️', '陣雪'];
  if (code >= 95) return ['⛈️', '雷雨'];
  return ['☁️', ''];
}
// 2: lightning, or rain or wind that stops a party; 1: worth a second look
function wxRisk(d, i) {
  if (d.code[i] >= 95 || d.rain[i] >= 15 || d.gust[i] >= 20) return 2;
  if (d.rain[i] >= 4 || d.gust[i] >= 14 || d.pop[i] >= 70 || d.feel[i] <= -5) return 1;
  return 0;
}
const WX_DAYS = '日一二三四五六';
function wxDay(t) { const d = new Date(t * 1000); return `${d.getMonth() + 1}/${d.getDate()}（${WX_DAYS[d.getDay()]}）`; }
function wxClock(t) { const d = new Date(t * 1000); return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'); }
function wxAgo(at) {
  const m = Math.max(0, Math.round((Date.now() - at) / 60000));
  return m < 2 ? '剛剛取得' : m < 60 ? `${m} 分鐘前取得` : m < 48 * 60 ? `${Math.round(m / 60)} 小時前取得` : `${Math.round(m / 1440)} 天前取得`;
}
function wxHourIndex(d, t) { // the hour that holds time t (seconds); -1 outside the forecast
  if (!d.t.length || t < d.t[0] || t >= d.t[d.t.length - 1] + 3600) return -1;
  return Math.min(d.t.length - 1, Math.floor((t - d.t[0]) / 3600));
}

/* ---------- one line of the table ---------- */
function wxCell(main, sub, cls) {
  const c = document.createElement('span'), b = document.createElement('b'), s = document.createElement('small');
  if (cls) c.className = cls;
  b.textContent = main; s.textContent = sub;
  c.append(b, s);
  return c;
}
function wxRow(d, i, first, firstSub) {
  const row = document.createElement('div'), sky = wxSky(d.code[i], d.t[i]), risk = wxRisk(d, i);
  row.className = 'wxrow' + (risk === 2 ? ' bad' : risk === 1 ? ' warn' : '');
  row.append(
    wxCell(first, firstSub, 'when'),
    wxCell(sky[0], sky[1], 'sky'),
    wxCell(Math.round(d.temp[i]) + '°', '體感 ' + Math.round(d.feel[i]) + '°'),
    wxCell((d.pop[i] == null ? '–' : d.pop[i]) + '%', d.rain[i] > 0 ? d.rain[i].toFixed(1) + ' mm' : '無雨'),
    wxCell(Math.round(d.wind[i]) + '', '陣風 ' + Math.round(d.gust[i])));
  return row;
}
function wxHead(first) {
  const row = document.createElement('div');
  row.className = 'wxrow head';
  for (const s of [first, '天氣', '氣溫', '降雨', '風 m/s']) { const c = document.createElement('span'); c.textContent = s; row.append(c); }
  return row;
}
function wxDayLine(text) { const p = document.createElement('p'); p.className = 'wxday'; p.textContent = text; return p; }

/* ---------- this place: where I am, or the place picked by a search or by moving the map ---------- */
function wxHerePlace() {
  const own = !sim && fix ? fix.p : null, p = viewPos() || map.getCenter().toArray();
  let ele = own && fix.alt != null ? fix.alt : groundEle(p[0], p[1]);
  if (ele == null) ele = 0;
  return { lon: +p[0].toFixed(2), lat: +p[1].toFixed(2), ele: Math.round(ele / 50) * 50, name: sim ? (simName || '選定的地點') : own ? '目前位置' : '畫面中心' };
}
function wxHereKey(pl) { return [pl.lon, pl.lat, pl.ele].join(); }
function wxRenderHere() {
  const pl = wxHerePlace(), c = wx.here, box = $('wx-here-list');
  $('wx-place').textContent = `${pl.name}・海拔約 ${pl.ele} m`;
  box.textContent = '';
  if (!c || c.key !== wxHereKey(pl)) { wxNote(wx.busy ? '正在取得預報…' : '還沒有這個地點的預報，需要網路才能取得。'); return; }
  const d = c.d[0], now = Date.now() / 1000;
  let day = '';
  box.append(wxHead('時間'));
  for (let i = 0, n = 0; i < d.t.length && n < WX_HOURS; i++) {
    if (d.t[i] + 3600 <= now) continue;
    const dd = wxDay(d.t[i]);
    if (dd !== day) { day = dd; box.append(wxDayLine(dd)); }
    box.append(wxRow(d, i, wxClock(d.t[i]), ''));
    n++;
  }
  wxNote(wxAgo(c.at));
}

/* ---------- a walk along the route ---------- */
// Where the walker is after every whole hour, from the distance and the climb. Returns null without a route.
function wxPlan() {
  if (!route || route.pts.length < 2) return null;
  const pace = +$('wx-pace').value || 1, pts = route.pts, cum = route.cum, total = route.total;
  const step = Math.max(25, total / 4000), n = Math.max(2, Math.ceil(total / step) + 1);
  const pos = [], ele = [];
  for (let k = 0, j = 0; k < n; k++) { // the route at even steps
    const dd = Math.min(total, k * step);
    while (j < pts.length - 2 && cum[j + 1] < dd) j++;
    const a = pts[j], b = pts[j + 1], f = cum[j + 1] > cum[j] ? (dd - cum[j]) / (cum[j + 1] - cum[j]) : 0;
    const lon = a[0] + (b[0] - a[0]) * f, lat = a[1] + (b[1] - a[1]) * f;
    let e = a[2] != null && b[2] != null ? a[2] + (b[2] - a[2]) * f : null;
    if (e == null) e = groundEle(lon, lat); // a route drawn without heights: the terrain's, where it is loaded
    pos.push([lon, lat, dd]); ele.push(e);
  }
  let lastE = ele.find((e) => e != null); if (lastE == null) lastE = 0;
  for (let k = 0; k < n; k++) { if (ele[k] == null) ele[k] = lastE; else lastE = ele[k]; }
  const sm = ele.map((e, k) => { let s = 0, c = 0; for (let q = Math.max(0, k - 3); q <= Math.min(n - 1, k + 3); q++) { s += ele[q]; c++; } return s / c; }); // GPS heights jitter
  const time = new Float64Array(n); // hours from the start
  let up = 0, down = 0;
  for (let k = 1; k < n; k++) {
    const dh = pos[k][2] - pos[k - 1][2], de = sm[k] - sm[k - 1];
    if (de > 0) up += de; else down -= de;
    time[k] = time[k - 1] + pace * (dh / WX_FLAT + (de > 0 ? de / WX_UP : -de / WX_DOWN));
  }
  const hours = time[n - 1], every = Math.max(1, Math.ceil(hours / (WX_MAX_POINTS - 2))), stops = [];
  for (let h = 0, k = 0; h < hours; h += every) {
    while (k < n - 1 && time[k + 1] <= h) k++;
    stops.push({ h, lon: pos[k][0], lat: pos[k][1], ele: sm[k], d: pos[k][2] });
  }
  stops.push({ h: hours, lon: pos[n - 1][0], lat: pos[n - 1][1], ele: sm[n - 1], d: total, end: true });
  for (const s of stops) { s.lon = +s.lon.toFixed(2); s.lat = +s.lat.toFixed(2); s.ele = Math.round(s.ele / 50) * 50; }
  return { stops, hours, up, down, total, key: [route.name, Math.round(total), route.pts.length, pace].join('|') + '|' + stops.map((s) => [s.lon, s.lat, s.ele].join()).join(';') };
}
function wxStartTime() { // seconds; the field holds local time
  const v = $('wx-start').value, t = v ? new Date(v).getTime() : NaN;
  return isFinite(t) ? t / 1000 : null;
}
function wxDefaultStart() { // the next 6 o'clock in the morning
  const d = new Date(); d.setMinutes(0, 0, 0);
  if (d.getHours() >= 6) d.setDate(d.getDate() + 1);
  d.setHours(6);
  return d;
}
function wxLocalValue(d) { const p = (x) => String(x).padStart(2, '0'); return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`; }
function wxSpan(h) { const m = Math.round(h * 60); return (m >= 60 ? Math.floor(m / 60) + ' 小時' : '') + (m % 60 || m < 60 ? ' ' + (m % 60) + ' 分' : ''); }
function wxRenderTrip() {
  const box = $('wx-trip-list'), sum = $('wx-trip-sum');
  box.textContent = '';
  const plan = wx.plan = wxPlan();
  $('wx-trip-set').hidden = !plan;
  if (!plan) { sum.textContent = '先到「路線」選一條路線，這裡就會列出沿途每個小時的天氣。'; wxNote(''); return; }
  const start = wxStartTime();
  sum.textContent = `${route.name}：${(plan.total / 1000).toFixed(1)} km，爬升 ${Math.round(plan.up)} m，下降 ${Math.round(plan.down)} m。預估步行 ${wxSpan(plan.hours).trim()}（不含休息）` + (start ? `，約 ${wxClock(start + plan.hours * 3600)} 抵達終點。` : '。');
  const c = wx.trip;
  if (!c || c.key !== plan.key) { wxNote(wx.busy ? '正在取得預報…' : '還沒有這條路線的預報，需要網路才能取得。'); return; }
  if (!start) { wxNote('請選起登時間。'); return; }
  let day = '', out = 0;
  box.append(wxHead('到達'));
  plan.stops.forEach((s, k) => {
    const t = start + s.h * 3600, d = c.d[k], i = wxHourIndex(d, t), dd = wxDay(t);
    if (dd !== day) { day = dd; box.append(wxDayLine(dd)); }
    const where = (k === 0 ? '起點 ' : s.end ? '終點 ' : '') + (s.d / 1000).toFixed(1) + ' km・' + s.ele + ' m';
    if (i < 0) {
      const row = document.createElement('div'); row.className = 'wxrow none';
      row.append(wxCell(wxClock(t), where, 'when')); const x = document.createElement('span'); x.className = 'wide'; x.textContent = '超出預報範圍'; row.append(x);
      box.append(row); out++;
    } else box.append(wxRow(d, i, wxClock(t), where));
  });
  wxNote(wxAgo(c.at) + (out ? '。預報只到三天後，請把起登時間改近一些。' : ''));
}
function wxNote(s) { $('wx-note').textContent = s; }

/* ---------- fetching ---------- */
async function wxLoad(force) {
  if (wx.busy) return;
  const trip = wx.pane === 'trip';
  let points, key, slot;
  if (trip) {
    const plan = wxPlan();
    if (!plan) { wxRender(); return; }
    points = plan.stops; key = plan.key; slot = 'trip';
  } else { const pl = wxHerePlace(); points = [pl]; key = wxHereKey(pl); slot = 'here'; }
  const c = wx[slot];
  if (!force && c && c.key === key && Date.now() - c.at < WX_FRESH) { wxRender(); return; }
  wx.busy = true; $('wx-refresh').disabled = true; wxRender();
  try {
    const d = await wxSource.fetch(points);
    wx[slot] = { key, at: Date.now(), d };
    store.set(slot === 'trip' ? 'wxTrip' : 'wxHere', wx[slot]);
    wx.busy = false; wxRender();
  } catch (e) {
    wx.busy = false; wxRender();
    const old = wx[slot] && wx[slot].key === key;
    toast(old ? '沒有網路，顯示的是先前取得的預報。' : '無法取得預報，請在有網路的地方再試一次。', 5000);
  } finally { wx.busy = false; $('wx-refresh').disabled = false; }
}
function wxRender() {
  const trip = wx.pane === 'trip';
  $('wx-here').hidden = trip; $('wx-trip').hidden = !trip;
  for (const b of $('wx-seg').children) b.classList.toggle('on', (b.dataset.pane === 'trip') === trip);
  if (trip) wxRenderTrip(); else wxRenderHere();
}
function wxOpen() { if (!$('sheet-weather').hidden) wxLoad(false); }

$('wx-credit').textContent = wxSource.credit + '。預報是模式推算的結果，山區天氣變化快，僅供參考。';
$('wx-pace').value = String(store.get('wxPace', 1));
{
  const kept = store.get('wxStart', ''), t = kept ? new Date(kept).getTime() : 0;
  $('wx-start').value = t > Date.now() - 3600000 ? kept : wxLocalValue(wxDefaultStart()); // a start in the past is no plan
}
$('wx-seg').addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  wx.pane = b.dataset.pane === 'trip' ? 'trip' : 'here'; store.set('wxPane', wx.pane);
  wxLoad(false);
});
$('wx-start').addEventListener('change', () => { store.set('wxStart', $('wx-start').value); wxRender(); });
$('wx-pace').addEventListener('change', () => { store.set('wxPace', +$('wx-pace').value); wxLoad(false); });
$('wx-refresh').addEventListener('click', () => wxLoad(true));
$('tab-weather').addEventListener('click', wxOpen);
