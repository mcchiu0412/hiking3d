/* Team: share positions inside a hiking group.
   Loaded after app.js and uses its globals (map, fix, store, toast, dist, alarm, ...).

   There is no server of our own. Each phone publishes its position to public MQTT relays and listens for the
   others. Everything is encrypted with a key derived from the team code before it leaves the phone, and the
   channel name is derived from the code as well, so the relay sees neither who nor where.
   To move to another backend later, replace mqttConn() and TEAM_RELAYS; the rest only needs
   publish(topic, bytes, retain) and a callback with (topic, bytes). */
'use strict';

const TEAM_RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']; // both at once, for redundancy
const TEAM_ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L: easy to read out loud
const TEAM_COLORS = ['#1565c0', '#6a1b9a', '#00838f', '#2e7d32', '#ad1457', '#4527a0', '#5d4037', '#00695c', '#283593', '#37474f'];
const TEAM_STALE = 5 * 60000;        // grey after this long without a report
const TEAM_SILENT = 10 * 60000;      // "has not reported" reminder
const TEAM_FORGET = 12 * 3600000;    // leftovers of an old outing are ignored
const TEAM_SEND_MIN = 10000, TEAM_SEND_MAX = 60000, TEAM_TRAIL_EVERY = 120000, TEAM_TRAIL_MAX = 200;

const team = {
  on: false, code: '', name: store.get('teamName', ''), id: store.get('teamId', ''),
  key: null, topic: '', conns: [], members: new Map(),
  lastSent: 0, lastPos: null, trail: [], trailSent: 0, trailDirty: false,
  far: store.get('teamFar', 500), showTrails: store.get('teamTrails', true), timer: 0, offlineSince: 0,
};
if (!team.id) { team.id = randomCode(8); store.set('teamId', team.id); }

function randomCode(n) {
  const r = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (let i = 0; i < n; i++) s += TEAM_ALPHA[r[i] % TEAM_ALPHA.length];
  return s;
}
function cleanCode(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
function validCode(s) { return s.length === 6 && [...s].every((ch) => TEAM_ALPHA.includes(ch)); }
function teamColor(id) { let h = 0; for (const ch of id) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return TEAM_COLORS[h % TEAM_COLORS.length]; }

/* ---------- encryption ---------- */
async function teamKeys(code) {
  const enc = new TextEncoder();
  const base = await crypto.subtle.importKey('raw', enc.encode(code), 'PBKDF2', false, ['deriveBits']);
  const bits = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: enc.encode('hiking3d-team-v1'), iterations: 200000, hash: 'SHA-256' }, base, 384));
  const key = await crypto.subtle.importKey('raw', bits.slice(0, 32), 'AES-GCM', false, ['encrypt', 'decrypt']);
  const topic = 'hk3d/' + [...bits.slice(32, 48)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { key, topic };
}
async function teamSeal(obj) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, team.key, new TextEncoder().encode(JSON.stringify(obj))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv); out.set(ct, 12);
  return out;
}
async function teamOpen(bytes) {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, team.key, bytes.slice(12));
  return JSON.parse(new TextDecoder().decode(pt));
}

/* ---------- minimal MQTT 3.1.1 over WebSocket (QoS 0 only) ---------- */
function mqttConn(url, clientId, filter, onMsg, onState) {
  const enc = new TextEncoder(), dec = new TextDecoder();
  let ws = null, alive = false, stopped = false, ping = 0, again = 0, wait = 3000, buf = new Uint8Array(0);
  const str = (s) => { const b = enc.encode(s), o = new Uint8Array(b.length + 2); o[0] = b.length >> 8; o[1] = b.length & 255; o.set(b, 2); return o; };
  const pkt = (type, parts) => {
    let len = 0;
    for (const p of parts) len += p.length;
    const head = [type];
    let n = len;
    do { const d = n % 128; n = Math.floor(n / 128); head.push(d | (n ? 128 : 0)); } while (n);
    const out = new Uint8Array(head.length + len);
    out.set(head);
    let o = head.length;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
  };
  const send = (b) => { try { ws.send(b); return true; } catch (e) { return false; } };
  function parse() {
    for (;;) {
      if (buf.length < 2) return;
      let len = 0, mul = 1, i = 1;
      for (;;) {
        if (i >= buf.length) return;
        const d = buf[i++];
        len += (d & 127) * mul; mul *= 128;
        if (!(d & 128)) break;
        if (i > 4) { ws.close(); return; }
      }
      if (buf.length < i + len) return;
      const type = buf[0] >> 4, body = buf.slice(i, i + len);
      buf = buf.slice(i + len);
      if (type === 2) { // CONNACK
        if (body[1] !== 0) { ws.close(); return; }
        alive = true; wait = 3000;
        send(pkt(0x82, [new Uint8Array([0, 1]), str(filter), new Uint8Array([0])]));
        onState(true);
      } else if (type === 3) { // PUBLISH, QoS 0
        const tl = (body[0] << 8) | body[1];
        try { onMsg(dec.decode(body.slice(2, 2 + tl)), body.slice(2 + tl)); } catch (e) { /* a bad message must not stop the rest */ }
      }
    }
  }
  function open() {
    if (stopped) return;
    try { ws = new WebSocket(url, 'mqtt'); } catch (e) { again = setTimeout(open, wait); return; }
    ws.binaryType = 'arraybuffer';
    buf = new Uint8Array(0);
    ws.onopen = () => send(pkt(0x10, [str('MQTT'), new Uint8Array([4, 2, 0, 60]), str(clientId)]));
    ws.onmessage = (e) => {
      const add = new Uint8Array(e.data), nb = new Uint8Array(buf.length + add.length);
      nb.set(buf); nb.set(add, buf.length); buf = nb;
      parse();
    };
    ws.onclose = () => {
      const was = alive;
      alive = false; clearInterval(ping);
      if (was) onState(false);
      if (!stopped) { again = setTimeout(open, wait); wait = Math.min(wait * 2, 30000); }
    };
    ws.onerror = () => { /* onclose follows */ };
    clearInterval(ping);
    ping = setInterval(() => { if (alive) send(new Uint8Array([0xc0, 0])); }, 30000);
  }
  open();
  return {
    get alive() { return alive; },
    publish(topic, payload, retain) { return alive && send(pkt(0x30 | (retain ? 1 : 0), [str(topic), payload])); },
    close() { stopped = true; clearTimeout(again); clearInterval(ping); try { ws.close(); } catch (e) { /* already closed */ } },
    retry() { if (!alive && !stopped) { clearTimeout(again); try { ws.close(); } catch (e) { /* fine */ } wait = 3000; again = setTimeout(open, 200); } },
  };
}
function teamOnline() { return team.conns.some((c) => c.alive); }
function teamPublish(sub, bytes, retain) {
  let ok = false;
  for (const c of team.conns) ok = c.publish(`${team.topic}/${team.id}/${sub}`, bytes, retain) || ok;
  return ok;
}

/* ---------- joining and leaving ---------- */
async function teamJoin(code, name) {
  code = cleanCode(code); name = String(name || '').trim().slice(0, 12);
  if (!name) { toast('請先輸入暱稱，隊友才知道你是誰'); $('team-name').focus(); return false; }
  if (!validCode(code)) { toast('隊伍代碼應為 6 碼（不含 0、1、O、I、L）'); return false; }
  if (!window.isSecureContext || !crypto.subtle) { toast('這個瀏覽器無法使用隊伍功能（需要 https）'); return false; }
  if (team.on) await teamLeave(true);
  $('team-join').disabled = $('team-create').disabled = true;
  try {
    const k = await teamKeys(code);
    team.key = k.key; team.topic = k.topic;
  } catch (e) { toast('無法建立加密金鑰：' + e.message); return false; } finally { $('team-join').disabled = $('team-create').disabled = false; }
  team.on = true; team.code = code; team.name = name;
  team.members.clear(); team.lastSent = 0; team.lastPos = null; team.trail = []; team.trailSent = 0; team.trailDirty = false; team.offlineSince = 0;
  store.set('teamName', name); store.set('team', { code, name });
  team.conns = TEAM_RELAYS.map((url, i) => mqttConn(url, `hk3d-${team.id}-${i}-${randomCode(4)}`, team.topic + '/#', teamReceive, teamNetChanged));
  clearInterval(team.timer);
  team.timer = setInterval(teamTick, 5000);
  startGps(); setWake(true);
  renderTeam();
  return true;
}
async function teamLeave(quiet) {
  if (!team.on) return;
  try {
    teamPublish('p', await teamSeal({ id: team.id, bye: 1, t: Date.now() }), false);
    teamPublish('p', new Uint8Array(0), true); teamPublish('t', new Uint8Array(0), true); // remove what the relay keeps
  } catch (e) { /* offline: the others will see us go grey */ }
  const conns = team.conns;
  setTimeout(() => conns.forEach((c) => c.close()), 800); // let the goodbye out first
  clearInterval(team.timer);
  for (const m of team.members.values()) if (m.marker) m.marker.remove();
  team.members.clear();
  team.on = false; team.conns = []; team.key = null;
  store.del('team');
  setWake(false);
  renderTeam(); renderTeamTrails();
  if (!quiet) toast('已離開隊伍，不再分享你的位置。');
}
function teamNetChanged() {
  if (!team.on) return;
  if (teamOnline()) { team.offlineSince = 0; teamSend(true); } else if (!team.offlineSince) team.offlineSince = Date.now();
  renderTeam();
}

/* ---------- sending ---------- */
async function teamSend(force) {
  if (!team.on || !teamOnline()) return;
  const now = Date.now();
  const p = fix ? fix.p : null;
  const moved = p && (!team.lastPos || dist(team.lastPos, p) >= 10);
  if (!force && !(moved && now - team.lastSent >= TEAM_SEND_MIN) && now - team.lastSent < TEAM_SEND_MAX) return;
  team.lastSent = now;
  if (p) team.lastPos = p;
  const msg = { id: team.id, n: team.name, t: now };
  if (fix) {
    msg.p = [+fix.p[0].toFixed(6), +fix.p[1].toFixed(6)];
    if (fix.alt != null) msg.e = Math.round(fix.alt);
    msg.a = Math.round(fix.acc); msg.ft = fix.t;
  }
  teamPublish('p', await teamSeal(msg), true);
  if (team.trailDirty && (force || now - team.trailSent >= TEAM_TRAIL_EVERY)) {
    team.trailSent = now; team.trailDirty = false;
    const k = Math.ceil(team.trail.length / TEAM_TRAIL_MAX);
    const tr = team.trail.filter((q, i) => i % k === 0 || i === team.trail.length - 1);
    teamPublish('t', await teamSeal({ id: team.id, t: now, tr }), true);
  }
}
function teamTick() {
  if (!team.on) return;
  if (fix && fix.acc <= 50) { // my own trail, for the others
    const last = team.trail[team.trail.length - 1];
    if (!last || dist(last, fix.p) >= 15) { team.trail.push([+fix.p[0].toFixed(5), +fix.p[1].toFixed(5)]); team.trailDirty = true; }
  }
  teamSend(false);
  teamCheck();
  if (++teamTick.n % 4 === 0) renderTeam();
}
teamTick.n = 0;

/* ---------- receiving ---------- */
async function teamReceive(topic, bytes) {
  if (!team.on || !topic.startsWith(team.topic + '/') || bytes.length < 13) return;
  let msg;
  try { msg = await teamOpen(bytes); } catch (e) { return; } // not ours, or damaged
  const parts = topic.split('/');
  const id = parts[2], kind = parts[3];
  if (!msg || msg.id !== id || id === team.id || typeof msg.t !== 'number') return;
  const now = Date.now();
  if (now - msg.t > TEAM_FORGET) return;
  let m = team.members.get(id);
  if (msg.bye) {
    if (m && msg.t >= m.t) { if (m.marker) m.marker.remove(); team.members.delete(id); toast(`${m.name} 已離開隊伍`); renderTeam(); renderTeamTrails(); }
    return;
  }
  if (!m) {
    m = { id, name: '隊友', color: teamColor(id), t: 0, p: null, e: null, a: null, base: [], live: [], baseT: 0, far: false, silent: false, marker: null, isNew: true };
    team.members.set(id, m);
  }
  if (kind === 't') {
    if (msg.t <= m.baseT || !Array.isArray(msg.tr)) return;
    m.baseT = msg.t;
    m.base = msg.tr.filter((q) => Array.isArray(q) && isFinite(q[0]) && isFinite(q[1])).slice(0, TEAM_TRAIL_MAX + 1).map((q) => [+q[0], +q[1]]);
    m.live = m.live.filter((q) => q[2] > msg.t);
    renderTeamTrails();
    return;
  }
  if (msg.t <= m.t) return; // the same report arriving through the second relay
  const fresh = m.isNew && now - msg.t < 60000;
  m.isNew = false;
  m.t = msg.t; m.silent = false;
  if (typeof msg.n === 'string' && msg.n.trim()) m.name = msg.n.trim().slice(0, 12);
  if (Array.isArray(msg.p) && isFinite(msg.p[0]) && isFinite(msg.p[1]) && Math.abs(msg.p[1]) <= 90 && Math.abs(msg.p[0]) <= 180) {
    const p = [+msg.p[0], +msg.p[1]];
    const last = m.live[m.live.length - 1];
    if (!last || dist(last, p) >= 15) { m.live.push([p[0], p[1], msg.t]); if (m.live.length > 400) m.live.shift(); }
    m.p = p; m.e = isFinite(msg.e) ? +msg.e : null; m.a = isFinite(msg.a) ? +msg.a : null;
  }
  if (fresh) toast(`${m.name} 加入了隊伍`);
  renderMate(m); renderTeam(); renderTeamTrails(); teamCheck();
}

/* ---------- reminders ---------- */
function teamCheck() {
  if (!team.on) return;
  const now = Date.now(), online = teamOnline();
  for (const m of team.members.values()) {
    const age = now - m.t;
    if (fix && m.p && age < TEAM_STALE && team.far > 0) {
      const d = dist(fix.p, m.p);
      if (d > team.far && !m.far) {
        m.far = true; alarm();
        toast(`${m.name} 離你 ${fmtDist(d)}，超過提醒距離 ${fmtDist(team.far)}`, 8000);
      } else if (d < team.far * 0.8) m.far = false;
    }
    // only meaningful while we ourselves are connected: otherwise everybody looks silent
    if (online && age > TEAM_SILENT && age < TEAM_FORGET && !m.silent) {
      m.silent = true; alarm();
      toast(`${m.name} 已 ${Math.round(age / 60000)} 分鐘沒有回報位置（可能沒有訊號或關了螢幕）`, 8000);
    }
    if (m.marker) renderMate(m);
  }
}
function fmtDist(d) { return d < 1000 ? Math.round(d) + ' m' : (d / 1000).toFixed(d < 10000 ? 2 : 1) + ' km'; }
function fmtAge(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 45) return '剛剛';
  if (s < 3600) return Math.round(s / 60) + ' 分鐘前';
  return Math.floor(s / 3600) + ' 小時 ' + Math.round(s % 3600 / 60) + ' 分前';
}

/* ---------- drawing ---------- */
function renderMate(m) {
  if (!m.p) return;
  if (!m.marker) {
    const el = document.createElement('div');
    el.className = 'mate';
    el.innerHTML = '<div class="pin"></div><div class="tag"></div>';
    el.addEventListener('click', (e) => { e.stopPropagation(); toast(teamLine(m), 5000); });
    m.marker = new maplibregl.Marker({ element: el, anchor: 'top', offset: [0, -11], opacityWhenCovered: '1' }).setLngLat(m.p).addTo(map);
  } else m.marker.setLngLat(m.p);
  const el = m.marker.getElement(), age = Date.now() - m.t, stale = age > TEAM_STALE;
  el.classList.toggle('stale', stale);
  el.querySelector('.pin').style.background = stale ? '#8a8a8a' : m.color;
  el.querySelector('.pin').textContent = [...m.name][0] || '?';
  el.querySelector('.tag').textContent = m.name + (age > 90000 ? '・' + fmtAge(age) : '');
}
function teamLine(m) {
  const age = Date.now() - m.t;
  let s = `${m.name}：${m.p ? fmtAge(age) + '回報' : '尚未定位'}`;
  if (m.p && fix) {
    s += `，距離 ${fmtDist(dist(fix.p, m.p))}`;
    if (m.e != null && fix.alt != null) { const dh = Math.round(m.e - fix.alt); s += `，${dh >= 0 ? '高' : '低'} ${Math.abs(dh)} m`; }
  } else if (m.p && m.e != null) s += `，海拔 ${m.e} m`;
  return s;
}
function renderTeamTrails() {
  const src = map.getSource('team');
  if (!src) return;
  const features = [];
  if (team.on && team.showTrails) {
    for (const m of team.members.values()) {
      const pts = m.base.concat(m.live.map((q) => [q[0], q[1]]));
      if (pts.length > 1) features.push({ type: 'Feature', properties: { color: m.color }, geometry: { type: 'LineString', coordinates: pts } });
    }
  }
  src.setData({ type: 'FeatureCollection', features });
}
function renderTeam() {
  const n = team.members.size;
  const tab = $('tab-team');
  tab.textContent = team.on ? `隊伍 ${n + 1} 人` : '隊伍';
  tab.classList.toggle('team-on', team.on);
  $('team-off').hidden = team.on; $('team-on').hidden = !team.on;
  if (!team.on) { if (!$('team-name').value) $('team-name').value = team.name; return; }
  $('team-code-show').textContent = team.code;
  const net = $('team-net');
  net.textContent = teamOnline() ? '已連線' : '未連線（沒有網路時無法收發位置，恢復後自動重連）';
  net.className = teamOnline() ? 'ok' : 'bad';
  const list = $('team-list');
  list.textContent = '';
  const row = (color, title, sub, onClick, stale) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mrow' + (stale ? ' stale' : '');
    const dot = document.createElement('i'); dot.style.background = color;
    const tx = document.createElement('span');
    const t1 = document.createElement('b'); t1.textContent = title;
    const t2 = document.createElement('small'); t2.textContent = sub;
    tx.append(t1, t2); b.append(dot, tx);
    if (onClick) b.addEventListener('click', onClick);
    list.append(b);
  };
  row('#ff3d00', `${team.name}（我）`, fix ? '正在分享位置' : '尚未定位，隊友還看不到你', fix ? () => { openSheet(''); setRealView(false); setFollow(1); } : null, false);
  const now = Date.now();
  const ms = [...team.members.values()].sort((a, b) => (fix && a.p && b.p ? dist(fix.p, a.p) - dist(fix.p, b.p) : b.t - a.t));
  for (const m of ms) {
    const stale = now - m.t > TEAM_STALE;
    row(stale ? '#8a8a8a' : m.color, m.name, teamLine(m).replace(m.name + '：', ''), m.p ? () => {
      openSheet(''); setRealView(false); setFollow(0);
      map.flyTo({ center: m.p, zoom: Math.max(map.getZoom(), 15), duration: 1200 });
    } : null, stale);
  }
  if (!n) { const p = document.createElement('p'); p.className = 'hint'; p.textContent = '還沒有其他隊友。把邀請連結或代碼傳給山友。'; list.append(p); }
}

/* ---------- invitations ---------- */
function teamLink() { return location.origin + location.pathname + '?g=' + team.code; }
async function teamShare() {
  const url = teamLink(), text = `一起登山，分享位置。點連結加入隊伍（代碼 ${team.code}）：`;
  if (navigator.share) { try { await navigator.share({ title: '登山 3D 導航・隊伍邀請', text, url }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  try { await navigator.clipboard.writeText(`${text}\n${url}`); toast('邀請連結已複製，貼到 LINE 傳給山友'); } catch (e) { prompt('複製這個連結傳給山友：', url); }
}
function teamShowQr() {
  const box = $('team-qr');
  box.hidden = !box.hidden;
  if (box.hidden) return;
  const q = qrcode(0, 'M');
  q.addData(teamLink()); q.make();
  box.innerHTML = q.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
  const cap = document.createElement('p');
  cap.textContent = '請山友用手機相機掃描'; box.append(cap);
}

/* ---------- wiring ---------- */
{
  const baseSetWake = setWake; // keep the screen on while sharing, whatever recording and navigation ask for
  setWake = (on) => baseSetWake(on || team.on); // eslint-disable-line no-func-assign

  $('team-name').value = team.name;
  $('team-far').value = String(team.far);
  $('team-trails').checked = team.showTrails;
  $('team-create').addEventListener('click', async () => {
    ensureAudio();
    if (await teamJoin(randomCode(6), $('team-name').value)) toast('隊伍已建立。按「分享邀請連結」或「顯示 QR 碼」邀請山友。', 6000);
  });
  $('team-join').addEventListener('click', async () => {
    ensureAudio();
    if (await teamJoin($('team-code').value, $('team-name').value)) toast('已加入隊伍，開始分享位置。', 4000);
  });
  $('team-code').addEventListener('input', () => { $('team-code').value = cleanCode($('team-code').value).slice(0, 6); });
  $('team-share').addEventListener('click', teamShare);
  $('team-qr-btn').addEventListener('click', teamShowQr);
  $('team-leave').addEventListener('click', () => { if (confirm('離開隊伍？隊友將不再看到你的位置。')) teamLeave(false); });
  $('team-far').addEventListener('change', () => { team.far = +$('team-far').value; store.set('teamFar', team.far); for (const m of team.members.values()) m.far = false; teamCheck(); });
  $('team-trails').addEventListener('change', () => { team.showTrails = $('team-trails').checked; store.set('teamTrails', team.showTrails); renderTeamTrails(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && team.on) { team.conns.forEach((c) => c.retry()); teamSend(true); }
  });
  window.addEventListener('online', () => team.conns.forEach((c) => c.retry()));

  const init = async () => {
    if (!map.getSource('team')) {
      map.addSource('team', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'team-case', type: 'line', source: 'team', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': 5, 'line-opacity': 0.7 } });
      map.addLayer({ id: 'team', type: 'line', source: 'team', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 2.5, 'line-dasharray': [2, 1.5] } });
    }
    const invited = cleanCode(new URLSearchParams(location.search).get('g'));
    if (invited) history.replaceState(null, '', location.pathname + location.hash); // so a reload does not ask again
    const saved = store.get('team', null);
    if (invited && validCode(invited) && !(saved && saved.code === invited)) {
      if (team.name && !saved) { if (await teamJoin(invited, team.name)) toast(`已用暱稱「${team.name}」加入隊伍 ${invited}，開始分享位置。`, 6000); }
      else {
        openSheet('team');
        $('team-code').value = invited;
        if (saved) toast(`收到隊伍 ${invited} 的邀請。你目前在隊伍 ${saved.code}，要換隊請先離開目前的隊伍。`, 8000);
        else { toast('收到隊伍邀請。輸入暱稱後按「加入隊伍」。', 6000); $('team-name').focus(); }
      }
    }
    if (saved && validCode(saved.code) && saved.name) await teamJoin(saved.code, saved.name);
    renderTeam();
    window._teamReady = true;
  };
  if (map.getSource('route')) init(); else map.once('load', init);
}
