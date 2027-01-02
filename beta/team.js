/* Team: share positions inside a hiking group.
   Loaded after app.js and uses its globals (map, fix, store, toast, dist, alarm, ...).

   There is no server of our own. Each phone publishes its position to public MQTT relays and listens for the
   others. Everything is encrypted with a key derived from the team code before it leaves the phone, and the
   channel name is derived from the code as well, so the relay sees neither who nor where.
   To move to another backend later, replace mqttConn() and TEAM_RELAYS; the rest only needs
   publish(topic, bytes, retain) and a callback with (topic, bytes).

   A team has one leader, the phone that created it, and members who joined with its code. The leader keeps a note on
   the relay (channel .../<leader id>/g): team name, when it was created, when the leader last opened the app, who was
   removed, whether the team was ended. Members follow that note: no note under a code means no such team; a note not
   renewed for two weeks, or marked ended, and everybody leaves. There being no server, none of this is enforced
   against somebody who knows the code and means harm: it is housekeeping among people who trust each other.

   A phone is in one team at a time, and keeps a list of the teams it belongs to (store 'teams'): leaving one for a
   while (teamPause) keeps it in the list, to come back to with one tap. A leader may be away like that too: the team
   stays, only nobody can start following positions meanwhile. A leader can also hand the team over (teamHandover):
   the old leader's note then only points at the new leader (nl), whose own notes name the leaders before (was), so
   that a phone that missed the moment still finds its way. */
'use strict';

const TEAM_RELAYS = ['wss://broker.emqx.io:8084/mqtt', 'wss://broker.hivemq.com:8884/mqtt']; // both at once, for redundancy
const TEAM_ALPHA = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'; // no 0/O, 1/I/L: easy to read out loud
const TEAM_COLORS = ['#1565c0', '#6a1b9a', '#00838f', '#2e7d32', '#ad1457', '#4527a0', '#5d4037', '#00695c', '#283593', '#37474f'];
const TEAM_STALE = 5 * 60000;        // grey after this long without a report
const TEAM_SILENT = 10 * 60000;      // "has not reported" reminder
const TEAM_FORGET = 12 * 3600000;    // leftovers of an old outing are ignored
const TEAM_EXPIRE = 90 * 86400000;   // a team whose leader has not opened the app for this long is over
const TEAM_INFO_EVERY = 3600000, TEAM_FIND_MS = 9000;
const TEAM_SEND_MIN = 10000, TEAM_SEND_MAX = 60000, TEAM_TRAIL_EVERY = 120000;
// A trail goes out in pieces of TEAM_CHUNK points, each under its own topic (t0, t1, ...) and kept by the relay. A full
// piece is sent once, only the last, growing one again and again: small messages, and nothing is thinned out.
const TEAM_CHUNK = 100, TEAM_CHUNKS_MAX = 300;
// Each recording has topics of its own (r<recording>-<piece>). When it is over and the team has a contact at home,
// its pieces stay on the relay for a week, for a contact who opens the app days later; otherwise they are removed.
const TEAM_KEEP = 7 * 86400000;

const team = {
  on: false, code: '', name: store.get('teamName', ''), id: store.get('teamId', ''),
  key: null, topic: '', conns: [], members: new Map(),
  lastSent: 0, lastPos: null, trail: [], trailSent: 0, trailDirty: false, trailChunks: 0,
  far: store.get('teamFar', 200), leadRec: false, recId: 0, track: false, until: 0, /* until: when following the team ends by itself, 0 = never */ leaderName: '', chat: [], shown: '', timer: 0, offlineSince: 0,
  role: 'mem', tname: '', created: 0, leaderId: '', leaderSeen: 0, infoT: 0, infoSent: 0, out: [], dup: new Set(),
  fresh: false, onlineAt: 0,
  watchIds: [], past: new Map(), pastTimer: 0, // watchIds: contacts at home seen in this team; past: trails of recordings that are over, as a contact at home collects them
  away: false, leadAway: false, was: [], // away: I, the leader, am in another team for now; leadAway: so is my leader; was: leaders before me
};
function teamSave() {
  const o = { code: team.code, name: team.name, role: team.role, tname: team.tname, created: team.created, leaderId: team.leaderId, leaderSeen: team.leaderSeen, out: team.out, recId: team.recId, track: team.track, until: team.until, was: team.was, watchIds: team.watchIds };
  store.set('team', o); teamListPut(o);
}
// The teams this phone belongs to, the one in use first. A team not heard of for three months is over.
function teamList() {
  const now = Date.now(), l = store.get('teams', []);
  return (Array.isArray(l) ? l : []).filter((e) => e && typeof e.code === 'string' && validCode(e.code) && now - (e.leaderSeen || now) <= TEAM_EXPIRE);
}
function teamListPut(o) { store.set('teams', [o].concat(teamList().filter((e) => e.code !== o.code)).slice(0, 20)); }
function teamListDel(code) { store.set('teams', teamList().filter((e) => e.code !== code)); }
if (!team.id) { team.id = randomCode(8); store.set('teamId', team.id); }

function randomCode(n) {
  const r = crypto.getRandomValues(new Uint8Array(n));
  let s = '';
  for (let i = 0; i < n; i++) s += TEAM_ALPHA[r[i] % TEAM_ALPHA.length];
  return s;
}
function cleanCode(s) { return String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, ''); }
// Team codes are six digits. A team saved before v66 may still have a code with letters, so those stay valid.
function validCode(s) { return /^\d{6}$/.test(s) || (s.length === 6 && [...s].every((ch) => TEAM_ALPHA.includes(ch))); }
function digitCode() { return String(crypto.getRandomValues(new Uint32Array(1))[0] % 1000000).padStart(6, '0'); }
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
  let ws = null, alive = false, stopped = false, ping = 0, again = 0, wait = 3000, buf = new Uint8Array(0), lastOut = 0;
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
  const send = (b) => { try { ws.send(b); lastOut = Date.now(); return true; } catch (e) { return false; } };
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
    ws.onopen = () => send(pkt(0x10, [str('MQTT'), new Uint8Array([4, 2, 0, 240]), str(clientId)]));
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
    ping() { if (alive && Date.now() - lastOut > 45000) send(new Uint8Array([0xc0, 0])); },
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
// o: { role: 'lead' | 'mem', tname, created, leaderId, leaderSeen, out, fresh }; fresh: a code just typed in, to be checked
async function teamJoin(code, name, o) {
  code = cleanCode(code); name = String(name || '').trim().slice(0, 12);
  if (!name) { toast('請先到「設定」填寫暱稱'); return false; }
  if (!validCode(code)) { toast('隊伍代碼是 6 個數字'); return false; }
  if (!window.isSecureContext || !crypto.subtle) { toast('這支手機無法使用隊伍功能'); return false; }
  if (team.on) await teamPause(true); // one team at a time; the other stays in the list
  $('team-join').disabled = $('team-create').disabled = true;
  try {
    const k = await teamKeys(code);
    team.key = k.key; team.topic = k.topic;
  } catch (e) { toast('無法建立加密金鑰：' + e.message); return false; } finally { $('team-join').disabled = $('team-create').disabled = false; }
  const now = Date.now();
  team.on = true; team.code = code; team.name = name;
  team.role = o.role === 'lead' || o.role === 'watch' ? o.role : 'mem'; // watch: the contact who stays at home
  team.tname = String(o.tname || '').trim().slice(0, 16);
  team.created = o.created || (team.role === 'lead' ? now : 0);
  team.leaderId = team.role === 'lead' ? team.id : (o.leaderId || '');
  team.leaderSeen = team.role === 'lead' ? now : (o.leaderSeen || now); // the leader opening the app is what keeps a team alive
  team.out = Array.isArray(o.out) ? o.out.slice(0, 100) : [];
  team.fresh = !!o.fresh && team.role !== 'lead'; team.onlineAt = 0; team.infoT = 0; team.infoSent = 0; team.dup.clear();
  team.members.clear(); team.lastSent = 0; team.lastPos = null; team.trail = []; team.trailSent = 0; team.trailDirty = false; team.trailChunks = 0; team.offlineSince = 0; team.leadRec = false; team.recId = +o.recId || 0; team.track = !!o.track; team.until = +o.until || 0; team.shown = '';
  team.watchIds = Array.isArray(o.watchIds) ? o.watchIds.filter((x) => typeof x === 'string').slice(0, 20) : []; team.past = new Map(); clearTimeout(team.pastTimer);
  team.away = false; team.leadAway = false; team.was = Array.isArray(o.was) ? o.was.filter((x) => typeof x === 'string').slice(-10) : [];
  const said = store.get('teamChat_' + code, null) || store.get('teamChat', null); // the messages of this team, kept on the phone (one store for all teams before v0.11)
  team.chat = said && said.code === code && Array.isArray(said.list) ? said.list : [];
  const kept = store.get('teamTrail', null); // my trail of this recording survives the app being closed
  if (team.recId && kept && kept.rs === team.recId && Array.isArray(kept.tr)) { team.trail = kept.tr; team.trailDirty = true; }
  store.set('teamName', name); teamSave();
  team.conns = TEAM_RELAYS.map((url, i) => mqttConn(url, `hk3d-${team.id}-${i}-${randomCode(4)}`, team.topic + '/#', teamReceive, teamNetChanged));
  clearInterval(team.timer);
  team.timer = setInterval(teamTick, 5000);
  startGps(); setWake();
  renderTeam(); renderChat();
  return true;
}
// end: the leader ends the team for everybody
async function teamLeave(quiet, end) {
  if (!team.on) return;
  try {
    if (team.role === 'lead' && end) await teamSendInfo(true);
    teamPublish('p', await teamSeal({ id: team.id, bye: 1, t: Date.now() }), false);
    teamPublish('p', new Uint8Array(0), true); teamPublish('c', new Uint8Array(0), true); teamTrailEnd(true); // remove what the relay keeps
  } catch (e) { /* offline: the others will see us go grey */ }
  const code = team.code;
  teamShut();
  teamListDel(code); store.del('teamChat'); store.del('teamChat_' + code); store.del('teamKept_' + code); store.del('teamGot_' + code);
  if (!quiet) toast(end ? '隊伍已解散。' : '已離開隊伍，不再分享你的位置。');
}
// Out of the team for now: it stays in the list of my teams. A leader's team stays alive without its leader.
async function teamPause(quiet) {
  if (!team.on) return;
  const name = team.tname || '隊伍';
  if (team.role !== 'mem') { try { await saveTrails(true); } catch (e) { /* nothing to keep */ } } // the members' trails are gone once the team is put aside
  try {
    if (team.role === 'lead') { team.track = false; team.until = 0; team.away = true; await teamSendInfo(false); }
    teamPublish('p', await teamSeal({ id: team.id, bye: 1, aw: 1, t: Date.now() }), false);
    teamPublish('p', new Uint8Array(0), true); await teamTrailEnd(false);
  } catch (e) { /* offline: the others will see us go grey */ }
  team.track = false; team.until = 0; // learnt again from the leader's note on coming back
  teamSave();
  teamShut();
  if (!quiet) toast(`已暫離「${name}」。隊伍留在「我的隊伍」，隨時可以回來。`, 6000);
}
function teamShut() {
  const conns = team.conns;
  setTimeout(() => conns.forEach((c) => c.close()), 800); // let the goodbye out first
  clearInterval(team.timer);
  for (const m of team.members.values()) if (m.marker) m.marker.remove();
  team.members.clear();
  team.on = false; team.conns = []; team.key = null;
  store.del('team'); team.chat = [];
  setWake();
  renderTeam(); renderTeamTrails();
}
/* A team I joined and put aside may have been ended by its leader meanwhile. The leader's last note stays on the relay,
   so while the list is on screen each such team is asked for that note, and a team that is over leaves the list. */
let teamListChecked = 0;
async function teamCheckList() {
  const now = Date.now();
  if (team.on || now - teamListChecked < 60000 || !window.isSecureContext || !crypto.subtle) return;
  const list = teamList().filter((e) => e.role !== 'lead').slice(0, 8);
  if (!list.length) return;
  teamListChecked = now;
  for (const e of list) {
    let k;
    try { k = await teamKeys(e.code); } catch (err) { continue; }
    let over = false;
    const conns = TEAM_RELAYS.map((url, i) => mqttConn(url, `hk3d-${team.id}-q${i}-${randomCode(4)}`, k.topic + '/+/g', async (topic, bytes) => {
      if (over || bytes.length < 13) return;
      let msg;
      try { msg = JSON.parse(new TextDecoder().decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.slice(0, 12) }, k.key, bytes.slice(12)))); } catch (err) { return; }
      const id = topic.split('/')[2];
      if (!msg || !msg.g || msg.id !== id || typeof msg.nl === 'string') return; // a note that hands the team over says nothing about its end
      // the leader I knew, or one who took the team over from that leader
      if (e.leaderId && e.leaderId !== id && !(Array.isArray(msg.was) && msg.was.includes(e.leaderId))) return;
      const why = msg.end ? '已被隊長解散' : Array.isArray(msg.out) && msg.out.includes(team.id) ? '的隊長已把你移出' : Date.now() - msg.t > TEAM_EXPIRE ? '超過三個月沒有使用，已解散' : '';
      if (!why || over) return;
      over = true;
      if (team.on && team.code === e.code) return; // entered meanwhile: the team itself deals with it
      teamListDel(e.code); store.del('teamChat_' + e.code); store.del('teamKept_' + e.code); store.del('teamGot_' + e.code);
      renderTeam();
      toast(`「${e.tname || '隊伍'}」${why}，已從列表移除。`, 6000);
    }, () => {}));
    setTimeout(() => conns.forEach((c) => c.close()), 8000);
  }
}
// Back into a team of the list.
async function teamResume(e) {
  ensureAudio();
  if (!team.name) { toast('請先填寫暱稱'); openSheet('layers'); $('set-name').focus(); return; }
  const lead = e.role === 'lead';
  if (await teamJoin(e.code, team.name, { role: e.role, tname: e.tname, created: e.created, leaderId: lead ? '' : e.leaderId, leaderSeen: lead ? 0 : e.leaderSeen, out: e.out, recId: lead ? 0 : e.recId, track: false, until: 0, was: e.was, watchIds: e.watchIds })) toast(`已回到「${e.tname || '隊伍'}」。`, 4000);
}
// The leader hands the team to a member and stays in it as a member.
async function teamHandover(m) {
  if (!team.on || team.role !== 'lead' || !m) return;
  if (!teamOnline()) { toast('目前沒有網路，無法指派新隊長。', 5000); return; }
  if (!confirm(`把隊長交給「${m.name}」？你會變成隊員。`)) return;
  try { await saveTrails(true); } catch (e) { /* nothing to keep */ } // a member does not hold the others' trails
  // following ends with the hand-over; not through teamTrackEnd, whose own note could arrive after this one and replace it
  team.track = false; team.until = 0;
  for (const o of team.members.values()) { o.p = null; if (o.marker) { o.marker.remove(); o.marker = null; } }
  const now = Date.now();
  teamPublish('g', await teamSeal({ id: team.id, g: 1, tn: team.tname, c: team.created, t: now, out: team.out, end: 0, rec: 0, rs: 0, trk: 0, tu: 0, ln: team.name, nl: m.id, was: team.was }), true);
  team.role = 'mem'; team.leaderId = m.id; team.leaderName = m.name; team.leaderSeen = now; team.infoT = 0; team.leadRec = false; team.leadAway = false; team.was = [];
  teamSave(); teamSend(true);
  renderTeam(); renderTeamTrails();
  toast(`已把隊長交給「${m.name}」，你現在是隊員。`, 7000);
}
function teamHasWatch() { return team.watchIds.some((x) => !team.out.includes(x)); }
function teamStamp(ms) { const d = new Date(ms), z = (v) => String(v).padStart(2, '0'); return `${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`; }
// My trail of the recording that is over (or that I leave). With a contact at home in the team its pieces stay on
// the relay, the last, unfinished one sent now; without, or when I leave the team for good (drop), they are removed.
// What is needed is taken at once: the caller empties the trail right after.
function teamTrailEnd(drop) {
  const tr = team.trail.slice(), rs = team.recId, from = team.trailChunks, keep = !drop && teamHasWatch();
  return (async () => {
    try {
      const n = Math.ceil(tr.length / TEAM_CHUNK);
      if (rs && n) {
        if (keep) {
          const now = Date.now();
          for (let k = Math.max(0, Math.min(from, n - 1)); k < n; k++) teamPublish(`r${rs}-${k}`, await teamSeal({ id: team.id, n: team.name, t: now, k, tr: tr.slice(k * TEAM_CHUNK, (k + 1) * TEAM_CHUNK), rs }), true);
          teamKept(rs, n);
        } else for (let k = 0; k < n; k++) teamPublish(`r${rs}-${k}`, new Uint8Array(0), true);
      }
      if (drop) teamKeptSweep(true);
    } catch (e) { /* offline: nothing goes out */ }
  })();
}
// The recordings whose pieces I left on the relay: [{ rs, n pieces, end }]. Removed after a week, or when I leave.
function teamKept(rs, n) {
  const l = store.get('teamKept_' + team.code, []).filter((e) => e.rs !== rs);
  l.push({ rs, n, end: Date.now() });
  store.set('teamKept_' + team.code, l);
  if (l.length > 10) teamKeptSweep(false);
}
function teamKeptSweep(all) {
  const l = store.get('teamKept_' + team.code, []), now = Date.now(), stay = [];
  l.forEach((e, i) => {
    if (!all && now - e.end <= TEAM_KEEP && i >= l.length - 10) { stay.push(e); return; }
    for (let k = 0; k < e.n; k++) teamPublish(`r${e.rs}-${k}`, new Uint8Array(0), true);
  });
  if (stay.length !== l.length) store.set('teamKept_' + team.code, stay);
}
function teamNetChanged() {
  if (!team.on) return;
  if (teamOnline()) {
    if (team.trail.length) { team.trailChunks = 0; team.trailDirty = true; } // a relay that was away has missed pieces: all again
    team.offlineSince = 0; if (!team.onlineAt) team.onlineAt = Date.now();
    teamKeptSweep(false);
    teamSendInfo(false); teamSend(true); teamChatPublish();
  } else if (!team.offlineSince) team.offlineSince = Date.now();
  renderTeam();
}
// The leader's note about the team, kept by the relay for whoever comes later.
async function teamSendInfo(end) {
  if (!team.on || team.role !== 'lead' || !teamOnline()) return;
  const now = Date.now();
  if (rec.on && !team.recId) team.recId = now; // one number per recording: the members' trails belong to it
  team.infoSent = now; team.leaderSeen = now; teamSave();
  teamPublish('g', await teamSeal({ id: team.id, g: 1, tn: team.tname, c: team.created, t: now, out: team.out, end: end ? 1 : 0, rec: rec.on ? 1 : 0, rs: team.recId, trk: team.track ? 1 : 0, tu: team.until, ln: team.name, aw: team.away ? 1 : 0, was: team.was }), true);
}
// The leader started, paused or cleared the recording.
function teamRecChanged(cleared) {
  if (!team.on || team.role !== 'lead') return;
  if (cleared) {
    teamTrailEnd(false); team.trail = []; team.trailDirty = false; team.trailChunks = 0; store.del('teamTrail');
    team.recId = 0;
    for (const m of team.members.values()) { m.base = []; m.chunks.clear(); m.live = []; m.baseT = 0; }
    renderTeamTrails();
  }
  teamSendInfo(false);
}
function teamDrop(m) {
  if (m.marker) m.marker.remove();
  team.members.delete(m.id);
}
function teamKick(m) {
  if (team.role !== 'lead' || !confirm(`把「${m.name}」移出隊伍？`)) return;
  if (!team.out.includes(m.id)) team.out.push(m.id);
  teamDrop(m); teamSave(); teamSendInfo(false);
  renderTeam(); renderTeamTrails();
}

/* ---------- sending ---------- */
async function teamSend(force) {
  if (!team.on || !teamOnline()) return;
  const now = Date.now();
  // Nobody's position goes out before the leader has started following the team, and the contact at home is not on
  // the mountain at all.
  const p = fix && team.track && team.role !== 'watch' ? fix.p : null;
  const moved = p && (!team.lastPos || dist(team.lastPos, p) >= 10);
  if (!force && !(moved && now - team.lastSent >= TEAM_SEND_MIN) && now - team.lastSent < TEAM_SEND_MAX) return;
  team.lastSent = now;
  if (p) team.lastPos = p;
  const msg = { id: team.id, n: team.name, t: now };
  if (team.role === 'watch') msg.w = 1;
  else if (p) {
    msg.p = [+fix.p[0].toFixed(6), +fix.p[1].toFixed(6)];
    if (fix.alt != null) msg.e = Math.round(fix.alt);
    msg.a = Math.round(fix.acc); msg.ft = fix.t;
  }
  teamPublish('p', await teamSeal(msg), true);
  if (team.trailDirty && (force || now - team.trailSent >= TEAM_TRAIL_EVERY)) {
    team.trailSent = now; team.trailDirty = false;
    store.set('teamTrail', { rs: team.recId, tr: team.trail });
    const tr = team.trail.slice(), full = Math.floor(tr.length / TEAM_CHUNK), rs = team.recId;
    for (let k = team.trailChunks; k <= full; k++) {
      const part = tr.slice(k * TEAM_CHUNK, (k + 1) * TEAM_CHUNK);
      if (part.length && rs) teamPublish(`r${rs}-${k}`, await teamSeal({ id: team.id, n: team.name, t: now, k, tr: part, rs }), true);
    }
    if (team.on && rs === team.recId) team.trailChunks = full;
  }
}
// Following the team ends: by the leader's button, or by itself at the time the leader chose.
// One stretch of following the team is one set of files: when it ends, the leader's trail and the members' go into
// the route list and the recording is over, so that the next day of a trip starts a new one.
async function teamTrackEnd(auto) {
  team.track = false; team.until = 0; teamSave(); // first: the tick must not come here a second time while the files are written
  let kept = 0, ok = true;
  if (team.role !== 'mem') { try { const r = await saveTrails(true); kept = r[0] + r[1]; } catch (e) { ok = false; } }
  if (!team.on) return;
  for (const m of team.members.values()) { m.p = null; if (m.marker) { m.marker.remove(); m.marker = null; } } // the positions on this phone go too
  team.lastSent = 0;
  if (team.role === 'lead') { if (ok) endRec(); else teamSendInfo(false); } // endRec tells the team too; a recording that could not be saved stays
  teamSend(true);
  renderTeam(); renderTeamTrails();
  if (auto) { alarm(); teamNotify(team.tname || '隊伍', '追蹤時間到，已停止分享位置'); }
  const files = kept ? `${kept} 條軌跡已存入「路線 → 我的路線」。` : '';
  toast((auto ? '追蹤時間到，已自動停止，不再分享位置。' : '已停止追蹤，不再分享位置。') + (ok ? files : '軌跡無法存檔，記錄仍保留在「記錄」頁。'), 10000);
}
function teamTick() {
  if (!team.on) return;
  const now = Date.now();
  if (team.track && team.until && now >= team.until) teamTrackEnd(true); // every phone ends it on its own: the leader's may be off or without signal
  if (team.role === 'lead') { if (now - team.infoSent > TEAM_INFO_EVERY) teamSendInfo(false); }
  else if (team.fresh && team.onlineAt && now - team.onlineAt > TEAM_FIND_MS) { // connected, and no leader's note under this code
    teamLeave(true, false); toast('找不到這個隊伍。請確認代碼，或請隊長打開 App 後再試。', 8000); return;
  } else if (now - team.leaderSeen > TEAM_EXPIRE) {
    teamLeave(true, false); toast('隊長已超過三個月沒有開啟 App，隊伍自動解散。', 8000); return;
  }
  // My own trail while the leader is recording: a member's for the leader and the contact at home, the leader's for
  // the contact at home.
  if (team.track && (team.role === 'mem' ? team.leadRec : team.role === 'lead' && rec.on) && fix && fix.acc <= 50) {
    const last = team.trail[team.trail.length - 1];
    if ((!last || dist(last, fix.p) >= 15) && team.trail.length < TEAM_CHUNK * TEAM_CHUNKS_MAX) { team.trail.push([+fix.p[0].toFixed(5), +fix.p[1].toFixed(5), fix.alt != null && isFinite(fix.alt) ? Math.round(fix.alt) : null, Math.round(fix.t / 1000)]); /* lon, lat, m, s */ team.trailDirty = true; }
  }
  teamSend(false);
  teamCheck();
  if (++teamTick.n % 4 === 0) renderTeam();
}
teamTick.n = 0;
// Called for every position. With the screen off timers run late or not at all, positions keep coming: they drive
// the sending, the keep-alive and the reconnecting then.
let teamFixAt = 0, teamRetryAt = 0;
// The leader's own position carries the flag too. A marker of its own: the position mark turns and tilts with the map.
let teamFlag = null;
function teamMyFlag() {
  const want = team.on && team.role === 'lead' && !!fix;
  if (!want) { if (teamFlag) { teamFlag.remove(); teamFlag = null; } return; }
  if (!teamFlag) {
    const el = document.createElement('div');
    el.className = 'myflag';
    teamFlag = new maplibregl.Marker({ element: el, anchor: 'bottom-left', offset: [-2, -6], opacityWhenCovered: '1' }).setLngLat(fix.p).addTo(map);
  } else teamFlag.setLngLat(fix.p);
}
function teamOnFix() {
  teamMyFlag();
  if (!team.on) return;
  const now = Date.now();
  if (now - teamFixAt < 4000) return;
  teamFixAt = now;
  const again = !teamOnline() && now - (team.offlineSince || now) > 20000 && now - teamRetryAt > 30000;
  if (again) teamRetryAt = now;
  for (const c of team.conns) { if (c.alive) c.ping(); else if (again) c.retry(); }
  teamTick();
}

// Is this phone collecting the members' trails right now? The leader while recording; the contact at home while
// the leader is.
function teamKeeping() { return team.track && (team.role === 'lead' ? rec.on : team.role === 'watch' && team.leadRec); }

/* ---------- receiving ---------- */
async function teamReceive(topic, bytes) {
  if (!team.on || !topic.startsWith(team.topic + '/') || bytes.length < 13) return;
  let msg;
  try { msg = await teamOpen(bytes); } catch (e) { return; } // not ours, or damaged
  const parts = topic.split('/');
  const id = parts[2], kind = parts[3];
  if (!msg || msg.id !== id || id === team.id || typeof msg.t !== 'number') return;
  const now = Date.now();
  if (kind === 'g') {
    if (!msg.g || typeof msg.c !== 'number') return;
    if (msg.nl) { // from a leader who handed the team over: it only says who leads now
      if (typeof msg.nl !== 'string' || team.role === 'lead' || (team.leaderId && team.leaderId !== id) || (team.leaderId === id && msg.t <= team.infoT)) return;
      if (msg.nl === team.id) { // me
        if (team.role === 'watch') return; // the contact at home cannot lead
        team.role = 'lead'; team.leaderId = team.id; team.created = msg.c; team.fresh = false;
        team.was = (Array.isArray(msg.was) ? msg.was.filter((x) => typeof x === 'string') : []).concat(id).slice(-10);
        team.tname = String(msg.tn || team.tname || '').trim().slice(0, 16);
        team.out = Array.isArray(msg.out) ? msg.out.filter((x) => typeof x === 'string').slice(0, 100) : [];
        team.track = false; team.until = 0; team.leadRec = false; team.leadAway = false; team.away = false; team.recId = 0;
        teamSave(); await teamSendInfo(false); teamSend(true);
        renderTeam(); renderTeamTrails();
        alarm(); teamNotify(team.tname || '隊伍', '你已被指派為隊長');
        toast('你已被指派為這個隊伍的隊長。', 10000);
        return;
      }
      const nm = team.members.get(msg.nl), quiet = team.fresh;
      team.leaderId = msg.nl; team.infoT = 0; team.created = msg.c; team.leaderName = nm ? nm.name : ''; team.leadAway = false;
      teamSave(); renderTeam();
      if (!quiet) toast(`隊長已換成${nm ? '「' + nm.name + '」' : '另一位隊員'}。`, 8000);
      return;
    }
    if (team.role === 'lead') return;
    if (team.leaderId && team.leaderId !== id) {
      // two notes under one code: the older team is the real one. Unless this leader names mine among those before:
      // the team was handed over while this phone was away
      const heir = msg.c === team.created && Array.isArray(msg.was) && msg.was.includes(team.leaderId);
      if (!heir && !(msg.c < team.created)) return;
      if (heir) team.infoT = 0;
    }
    if (team.leaderId === id && msg.t <= team.infoT) return;
    const wasFresh = team.fresh;
    team.infoT = msg.t; team.leaderId = id; team.created = msg.c; team.fresh = false;
    team.tname = String(msg.tn || '').trim().slice(0, 16);
    team.leaderName = String(msg.ln || '').trim().slice(0, 12);
    team.out = Array.isArray(msg.out) ? msg.out.filter((x) => typeof x === 'string').slice(0, 100) : [];
    if (msg.end) {
      const k = team.role === 'watch' ? (await saveTrails(true))[1] : 0; // the stay-behind keeps what was received
      await teamLeave(true, false);
      toast(k ? `隊長已解散隊伍。${k} 人的軌跡已存入「路線 → 我的路線」。` : '隊長已解散隊伍。', 8000);
      return;
    }
    if (now - msg.t > TEAM_EXPIRE) { await teamLeave(true, false); toast('隊長已超過三個月沒有開啟 App，隊伍自動解散。', 8000); return; }
    if (team.out.includes(team.id)) { await teamLeave(true, false); toast('你已被隊長移出隊伍。', 8000); return; }
    team.leaderSeen = msg.t; teamSave();
    // the contact at home keeps the trails received when the leader stops following the team, before they are cleared
    if (team.role === 'watch' && team.track && !(msg.trk && !(+msg.tu && now >= +msg.tu))) { try { await saveTrails(true); } catch (e) { /* nothing to keep */ } }
    const rs = +msg.rs || 0;
    if (rs !== team.recId) { // a new recording starts a new trail
      await teamTrailEnd(false); team.recId = rs; team.trail = []; team.trailDirty = false; team.trailChunks = 0; store.del('teamTrail');
      for (const o of team.members.values()) { o.base = []; if (o.chunks) o.chunks.clear(); o.live = []; o.baseT = 0; }
    }
    team.leadRec = !!msg.rec; team.leadAway = !!msg.aw;
    team.until = +msg.tu || 0;
    const trk = !!msg.trk && !(team.until && now >= team.until), turned = trk !== team.track; // past its time: over, even if the leader's phone could not say so
    team.track = trk; teamSave();
    if (wasFresh) toast(`已加入隊伍「${team.tname}」。` + (trk ? '隊長正在追蹤隊員位置，你的位置會分享給隊友。' : '隊長開始追蹤後，才會分享你的位置。'), 8000);
    else if (turned) {
      alarm();
      teamNotify(team.tname || '隊伍', trk ? '隊長已開始追蹤隊員位置' : '隊長已停止追蹤，不再分享位置');
      toast(trk ? (team.role === 'watch' ? '隊長已開始追蹤隊員位置。' : '隊長已開始追蹤隊員位置，你的位置現在會分享給隊友。') : '隊長已停止追蹤，不再分享位置。', 10000);
    }
    if (turned) { team.lastSent = 0; teamSend(true); } // at once: the position goes out, or is taken back
    for (const o of [...team.members.values()]) if (team.out.includes(o.id)) teamDrop(o);
    renderTeam(); renderTeamTrails();
    return;
  }
  if (team.out.includes(id)) return;
  if (kind === 'c') { teamChatReceive(id, msg); return; } // messages stay, however old: a team may be set up days before the trip
  if (kind === 'p' && msg.w && !msg.bye && !team.watchIds.includes(id)) { team.watchIds.push(id); teamSave(); } // somebody at home wants the trails
  if (kind === 'p' && msg.bye && !msg.aw && team.watchIds.includes(id)) { team.watchIds = team.watchIds.filter((x) => x !== id); teamSave(); }
  const pm = /^r(\d+)-(\d+)$/.exec(kind), piece = !!pm;
  if (now - msg.t > (piece ? TEAM_KEEP : TEAM_FORGET)) return;
  let m = team.members.get(id);
  if (kind !== 'p' && !piece) return;
  if (piece && +pm[1] !== team.recId) { if (team.role === 'watch') teamPastPiece(id, +pm[1], +pm[2], msg, m); return; } // of a recording that is over
  if (piece && (!m || team.role === 'mem')) return; // trails are for the leader and the contact at home; a trail alone does not make a member: wait for the position report
  if (msg.bye) {
    if (m && msg.t >= m.t) { if (m.marker) m.marker.remove(); team.members.delete(id); toast(msg.aw ? `${m.name} 暫時離開隊伍` : `${m.name} 已離開隊伍`); renderTeam(); renderTeamTrails(); }
    return;
  }
  if (!m) {
    m = { id, name: '隊友', color: teamColor(id), t: 0, p: null, e: null, a: null, base: [], chunks: new Map(), live: [], baseT: 0, far: false, silent: false, marker: null, isNew: true };
    team.members.set(id, m);
  }
  if (piece) {
    const k = +pm[2], had = m.chunks.get(k);
    if (k >= TEAM_CHUNKS_MAX || k !== msg.k || !Array.isArray(msg.tr) || !team.recId || msg.rs !== team.recId) return; // of an earlier recording
    if (had && had.t >= msg.t) return;
    m.chunks.set(k, { t: msg.t, pts: msg.tr.filter((q) => Array.isArray(q) && isFinite(q[0]) && isFinite(q[1])).slice(0, TEAM_CHUNK)
      .map((q) => [+q[0], +q[1], q[2] != null && isFinite(q[2]) ? +q[2] : null, q[3] > 0 && isFinite(q[3]) ? q[3] * 1000 : null]) });
    m.base = [...m.chunks.keys()].sort((a, b) => a - b).flatMap((i) => m.chunks.get(i).pts);
    m.baseT = Math.max(m.baseT, msg.t);
    m.live = m.live.filter((q) => q[2] > m.baseT);
    renderTeamTrails();
    return;
  }
  if (msg.t <= m.t) return; // the same report arriving through the second relay
  const fresh = m.isNew && now - msg.t < 60000;
  m.isNew = false;
  m.t = msg.t; m.silent = false;
  if (typeof msg.n === 'string' && msg.n.trim()) m.name = msg.n.trim().slice(0, 12);
  m.watch = !!msg.w;
  // One person, one entry. A phone that lost its data (the app installed again) comes back under a new id while the
  // relay still holds the last report of the old one: the same nickname counts as the same person, the newest wins.
  if (team.dup.has(id + '|' + m.name)) { teamDrop(m); return; }
  if (m.name === team.name) { team.dup.add(id + '|' + m.name); teamDrop(m); renderTeam(); renderTeamTrails(); return; } // my own earlier self
  for (const o of [...team.members.values()]) if (o !== m && o.name === m.name) { team.dup.add(o.id + '|' + o.name); teamDrop(o); }
  if (Array.isArray(msg.p) && isFinite(msg.p[0]) && isFinite(msg.p[1]) && Math.abs(msg.p[1]) <= 90 && Math.abs(msg.p[0]) <= 180) {
    const p = [+msg.p[0], +msg.p[1]];
    const last = m.live[m.live.length - 1];
    if (teamKeeping() && (!last || dist(last, p) >= 15)) { m.live.push([p[0], p[1], msg.t, isFinite(msg.e) ? +msg.e : null]); if (m.live.length > 400) m.live.shift(); }
    m.p = p; m.e = isFinite(msg.e) ? +msg.e : null; m.a = isFinite(msg.a) ? +msg.a : null;
  } else if (m.p) { // no longer shared
    m.p = null; m.e = null; m.far = false;
    if (m.marker) { m.marker.remove(); m.marker = null; }
  }
  if (fresh) toast(`${m.name} 加入了隊伍`);
  renderMate(m); renderTeam(); renderTeamTrails(); teamCheck();
}

/* ---------- messages ----------
   The relay keeps one message per topic, so everybody publishes the list of their own latest messages, kept by the
   relay: whoever comes online later still gets them. team.chat: [{ id, n, t, s }] in order of time. */
const TEAM_CHAT_MINE = 20, TEAM_CHAT_KEEP = 100, TEAM_CHAT_LEN = 100;
function teamChatKeep() {
  team.chat.sort((a, b) => a.t - b.t);
  if (team.chat.length > TEAM_CHAT_KEEP) team.chat.splice(0, team.chat.length - TEAM_CHAT_KEEP);
  store.set('teamChat_' + team.code, { code: team.code, list: team.chat });
  renderChat();
}
async function teamChatPublish() {
  if (!team.on || !teamOnline()) return;
  const mine = team.chat.filter((c) => c.id === team.id).slice(-TEAM_CHAT_MINE).map((c) => [c.t, c.s]);
  if (mine.length) teamPublish('c', await teamSeal({ id: team.id, n: team.name, t: Date.now(), cs: mine }), true);
}
function teamChatSend(text) {
  const s = String(text || '').trim().slice(0, TEAM_CHAT_LEN);
  if (!s || !team.on) return false;
  team.chat.push({ id: team.id, n: team.name, t: Date.now(), s });
  teamChatKeep(); teamChatPublish();
  if (!teamOnline()) toast('目前沒有網路，恢復連線後會送出。', 5000);
  return true;
}
function teamChatReceive(id, msg) {
  if (!Array.isArray(msg.cs)) return;
  const name = typeof msg.n === 'string' && msg.n.trim() ? msg.n.trim().slice(0, 12) : '隊友';
  const now = Date.now();
  let fresh = null, added = false;
  for (const c of msg.cs.slice(-TEAM_CHAT_MINE)) {
    if (!Array.isArray(c) || typeof c[0] !== 'number' || typeof c[1] !== 'string' || !c[1].trim()) continue;
    if (team.chat.some((x) => x.id === id && x.t === c[0])) continue;
    const it = { id, n: name, t: c[0], s: c[1].trim().slice(0, TEAM_CHAT_LEN) };
    team.chat.push(it); added = true;
    if (now - it.t < 600000) fresh = it; // an old message met again is no news
  }
  if (!added) return;
  teamChatKeep();
  if (fresh) { teamDing(); toast(`${fresh.n}：${fresh.s}`, 8000); teamNotify(`${fresh.n}（${team.tname || '隊伍'}）`, fresh.s); }
}
// A notification of the phone itself, for when the screen is off or another app is in front. Only the Android app
// has it (LocalNotifications plugin), and only while the app is still running in the background.
const NATIVE_NOTE = !!(window.Capacitor && typeof Capacitor.nativePromise === 'function' &&
  (Capacitor.PluginHeaders || []).some((h) => h.name === 'LocalNotifications'));
let teamNoteId = Date.now() % 1000000;
function teamNotify(title, body) {
  if (!NATIVE_NOTE || document.visibilityState === 'visible') return;
  try {
    Capacitor.nativePromise('LocalNotifications', 'schedule', { notifications: [{ id: ++teamNoteId, title, body }] }).catch(() => {});
  } catch (e) { /* the toast and the sound remain */ }
}
function teamNotifyAsk() { // Android 13 and later ask the user once
  if (!NATIVE_NOTE) return;
  try { Capacitor.nativePromise('LocalNotifications', 'requestPermissions', {}).catch(() => {}); } catch (e) { /* ignore */ }
}
function teamDing() {
  if (navigator.vibrate) navigator.vibrate(150);
  if (!audioCtx) return;
  try {
    const o = audioCtx.createOscillator(), g = audioCtx.createGain();
    o.frequency.value = 660; g.gain.value = 0.2;
    o.connect(g); g.connect(audioCtx.destination);
    o.start(); o.stop(audioCtx.currentTime + 0.15);
  } catch (e) { /* ignore */ }
}
function renderChat() {
  const box = $('team-chat');
  box.textContent = '';
  const today = new Date().toDateString(), z = (v) => String(v).padStart(2, '0');
  for (const c of team.chat) {
    const d = new Date(c.t), p = document.createElement('p');
    if (c.id === team.id) p.className = 'mine';
    const tm = document.createElement('time');
    tm.textContent = (d.toDateString() === today ? '' : `${d.getMonth() + 1}/${d.getDate()} `) + `${z(d.getHours())}:${z(d.getMinutes())}`;
    const b = document.createElement('b');
    b.textContent = c.id === team.id ? '我' : c.n;
    p.append(tm, b, document.createTextNode(c.s));
    box.append(p);
  }
  box.hidden = !team.chat.length;
  box.scrollTop = box.scrollHeight;
}

/* ---------- reminders ---------- */
function teamCheck() {
  if (!team.on) return;
  const now = Date.now(), online = teamOnline();
  for (const m of team.members.values()) {
    const age = now - m.t;
    if (fix && m.p && age < TEAM_STALE && team.far > 0 && team.role !== 'watch') { // the contact at home is far from everybody
      const d = dist(fix.p, m.p);
      if (d > team.far && !m.far) {
        m.far = true; alarm();
        toast(`${m.name} 離你 ${fmtDist(d)}，超過提醒距離 ${fmtDist(team.far)}`, 8000);
      } else if (d < team.far * 0.8) m.far = false;
    }
    // only meaningful while we ourselves are connected: otherwise everybody looks silent
    if (online && !m.watch && age > TEAM_SILENT && age < TEAM_FORGET && !m.silent) {
      m.silent = true; alarm();
      toast(`${m.name} 已 ${Math.round(age / 60000)} 分鐘沒有回報位置（可能沒有訊號）`, 8000);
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
    el.addEventListener('click', (e) => { e.stopPropagation(); toast(teamLine(m), 5000); teamShowTrail(m); });
    m.marker = new maplibregl.Marker({ element: el, anchor: 'top', offset: [0, -11], opacityWhenCovered: '1' }).setLngLat(m.p).addTo(map);
  } else m.marker.setLngLat(m.p);
  const el = m.marker.getElement(), age = Date.now() - m.t, stale = age > TEAM_STALE;
  el.classList.toggle('stale', stale);
  el.classList.toggle('lead', m.id === team.leaderId);
  el.querySelector('.pin').style.background = stale ? '#8a8a8a' : m.color;
  el.querySelector('.pin').textContent = [...m.name][0] || '?';
  el.querySelector('.tag').textContent = m.name + (age > 90000 ? '・' + fmtAge(age) : '');
}
function teamLine(m) {
  const age = Date.now() - m.t;
  let s = `${m.name}：${m.watch ? '留守人，' + fmtAge(age) + '上線' : m.p ? fmtAge(age) + '回報' : team.track ? '尚未定位' : '未分享位置'}`;
  if (m.p && fix && team.role !== 'watch') {
    s += `，距離 ${fmtDist(dist(fix.p, m.p))}`;
    if (m.e != null && fix.alt != null) { const dh = Math.round(m.e - fix.alt); s += `，${dh >= 0 ? '高' : '低'} ${Math.abs(dh)} m`; }
  } else if (m.p && m.e != null) s += `，海拔 ${m.e} m`;
  return s;
}
// lon, lat, metres or null, time in ms or null
function teamTrailOf(m) { return m.base.concat(m.live.filter((q) => q[2] > m.baseT).map((q) => [q[0], q[1], q[3], q[2]])); }
// Only the leader and the contact at home see trails, and one at a time: that of the member last tapped. All of them together is a tangle.
function renderTeamTrails() {
  const src = map.getSource('team');
  if (!src) return;
  const features = [];
  const m = team.on && team.role !== 'mem' ? team.members.get(team.shown) : null;
  if (m) {
    const pts = teamTrailOf(m);
    if (pts.length > 1) features.push({ type: 'Feature', properties: { color: m.color }, geometry: { type: 'LineString', coordinates: pts.map((q) => [q[0], q[1]]) } });
  }
  src.setData({ type: 'FeatureCollection', features });
}
function teamShowTrail(m) {
  if (team.role === 'mem' || (m && m.watch)) return;
  team.shown = m ? m.id : '';
  renderTeamTrails();
  if (m && teamTrailOf(m).length < 2) {
    toast(teamKeeping() ? `還沒有收到 ${m.name} 的軌跡` : team.role === 'lead' ? '「追蹤隊員位置」與「記錄」都開始後，才會記下隊員的軌跡' : '隊長開始追蹤並按「記錄」後，才會記下隊員的軌跡', 6000);
  }
}
// With the leader's own recording, the members' trails go into the route list as well.
// A piece of a recording that is over, met on the relay by a contact at home who was not there when it ended.
function teamPastPiece(id, rs, k, msg, m) {
  if (!rs || Date.now() - rs > TEAM_KEEP + 2 * 86400000 || k >= TEAM_CHUNKS_MAX || k !== msg.k || msg.rs !== rs || !Array.isArray(msg.tr)) return;
  const key = rs + '|' + id;
  let d = team.past.get(key);
  if (!d) { d = { id, rs, name: '', chunks: new Map() }; team.past.set(key, d); }
  const nm = typeof msg.n === 'string' && msg.n.trim() ? msg.n.trim().slice(0, 12) : m ? m.name : '';
  if (nm) d.name = nm;
  const had = d.chunks.get(k);
  if (had && had.t >= msg.t) return;
  d.chunks.set(k, { t: msg.t, pts: msg.tr.filter((q) => Array.isArray(q) && isFinite(q[0]) && isFinite(q[1])).slice(0, TEAM_CHUNK)
    .map((q) => [+q[0], +q[1], q[2] != null && isFinite(q[2]) ? +q[2] : null, q[3] > 0 && isFinite(q[3]) ? q[3] * 1000 : null]) });
  clearTimeout(team.pastTimer); team.pastTimer = setTimeout(teamPastSave, 4000); // when the pieces have stopped coming
}
// They go into the route list, named after the day of the recording: once each, again only when more has arrived.
async function teamPastSave() {
  if (!team.on || team.role !== 'watch') return;
  const code = team.code, got = store.get('teamGot_' + code, {}), now = Date.now();
  let k = 0;
  for (const [key, d] of team.past) {
    const pts = [...d.chunks.keys()].sort((a, b) => a - b).flatMap((i) => d.chunks.get(i).pts);
    if (pts.length < 2 || (got[key] || 0) >= pts.length) continue;
    await addToLibrary({ name: `${d.id === team.leaderId ? '隊長' : '隊員'} ${d.name || '隊友'} ${teamStamp(d.rs)}`, pts, wpts: [] });
    got[key] = pts.length; k++;
  }
  for (const key of Object.keys(got)) if (now - parseInt(key, 10) > 3 * TEAM_KEEP) delete got[key];
  store.set('teamGot_' + code, got);
  if (k) toast(`收到 ${k} 條先前的軌跡，已存入「路線 → 我的路線」。`, 8000);
}
function teamTrailSig() { // changes whenever a trail has grown
  return team.on ? team.recId + ';' + [...team.members.values()].map((m) => m.id + ':' + teamTrailOf(m).length).join() : ''; // recId: two days can have trails of the same length
}
async function teamSaveTrails(stamp) {
  if (!team.on || team.role === 'mem') return 0;
  // the contact at home names the files after the recording, as for the trails met on the relay later (teamPastSave):
  // one file for one day, whichever way it came
  const got = team.role === 'watch' && team.recId ? store.get('teamGot_' + team.code, {}) : null;
  if (got) stamp = teamStamp(team.recId);
  let k = 0;
  for (const m of team.members.values()) {
    const pts = teamTrailOf(m);
    if (pts.length < 2) continue;
    await addToLibrary({ name: `${m.id === team.leaderId ? '隊長' : '隊員'} ${m.name} ${stamp}`, pts, wpts: [] });
    if (got) got[team.recId + '|' + m.id] = pts.length;
    k++;
  }
  if (got && k) store.set('teamGot_' + team.code, got);
  return k;
}
function teamUntilText() { // "1/3 18:30"
  const d = new Date(team.until), z = (v) => String(v).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${z(d.getHours())}:${z(d.getMinutes())} `;
}
// Before a team is entered the sheet has two pages: what a leader does (green) and what a member does (blue).
function teamPane(which, keep) {
  const lead = which === 'lead';
  $('team-pane-lead').hidden = !lead; $('team-pane-mem').hidden = lead;
  for (const b of $('team-seg').children) b.classList.toggle('on', (b.dataset.pane === 'lead') === lead);
  if (keep) store.set('teamPane', lead ? 'lead' : 'mem');
}
$('tab-team').addEventListener('click', () => { teamCheckList(); });
$('team-seg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) teamPane(b.dataset.pane, true); });
function renderTeam() {
  const n = team.members.size;
  const tab = $('tab-team');
  tab.textContent = team.on ? `隊伍 ${n + 1} 人` : '隊伍';
  tab.classList.toggle('team-on', team.on);
  $('team-off').hidden = team.on; $('team-on').hidden = !team.on;
  { // on the map, for everybody, as long as positions are being followed
    const lm = team.members.get(team.leaderId);
    const who = team.role === 'lead' ? team.name : (lm && lm.name) || team.leaderName;
    $('team-banner').hidden = !(team.on && team.track);
    $('team-banner').textContent = `${team.tname || '隊伍'} 隊長${who ? ' ' + who : ''} 定位中`;
  }
  renderTeamQr(); teamMyFlag();
  { // my teams, to go back into one: those I lead and those I joined, each in its own box
    const all = team.on ? [] : teamList();
    if (!team.on) teamPane(store.get('teamPane', '') || (all.length && all[0].role === 'lead' ? 'lead' : 'mem')); // first time: where the latest team is; most people are members
    for (const [boxId, listId, lead] of [['team-led', 'team-led-list', true], ['team-was', 'team-was-list', false]]) {
      // Teams I lead: one line for one name, only the latest of those with the same name (the list is newest first).
      // Teams I joined are all listed: two leaders may well have picked the same name.
      const seen = new Set(), box = $(listId);
      const part = all.filter((e) => (e.role === 'lead') === lead).filter((e) => { const k = (e.tname || '').trim(); if (!lead) return true; if (seen.has(k)) return false; seen.add(k); return true; });
      $(boxId).hidden = !part.length;
      box.textContent = '';
      for (const e of part) {
        const line = document.createElement('div'), b = document.createElement('button'), tx = document.createElement('span'), t1 = document.createElement('b'), t2 = document.createElement('small'), go = document.createElement('em');
        line.className = 'mline'; b.type = 'button'; b.className = 'mrow';
        t1.textContent = e.tname || '隊伍';
        t2.textContent = (e.role === 'watch' ? '留守人・' : '') + '代碼 ' + e.code;
        go.textContent = '回到隊伍';
        tx.append(t1, t2); b.append(tx, go); line.append(b); box.append(line);
        b.addEventListener('click', () => teamResume(e));
      }
    }
  }
  if (!team.on) return;
  const lead = team.role === 'lead';
  $('team-title').textContent = team.tname || '隊伍';
  const watch = team.role === 'watch';
  $('team-role').textContent = lead ? '隊長' : watch ? '留守' : '隊員';
  $('team-keep').hidden = !watch;
  $('team-track').hidden = !lead;
  $('team-track').textContent = team.track ? '停止追蹤' : '追蹤隊員位置';
  $('team-track').classList.toggle('primary', !team.track); $('team-track').classList.toggle('danger', team.track);
  $('team-hours-row').hidden = !lead || team.track;
  $('team-state').textContent = team.track ? (watch ? '隊長正在追蹤隊員位置' : lead ? '追蹤中：全隊互相看得到位置' : '追蹤中：你的位置正分享給隊友') + (team.until ? `（${teamUntilText()}自動停止）` : '') : (lead ? '尚未追蹤：隊員的位置還沒有分享' : team.leadAway ? '隊長暫離中，回來後才能開始追蹤' : '隊長尚未開始追蹤，沒有人的位置被分享');
  $('team-state').className = team.track ? 'ok' : '';
  $('team-code-show').textContent = team.code;
  $('team-invite').hidden = !lead;
  $('team-leave').textContent = lead ? '解散隊伍' : '離開隊伍';
  const net = $('team-net');
  net.textContent = teamOnline() ? '已連線' : '未連線，恢復網路後自動重連';
  net.className = teamOnline() ? 'ok' : 'bad';
  const list = $('team-list');
  list.textContent = '';
  const row = (color, title, sub, onClick, stale, m) => {
    const line = document.createElement('div');
    line.className = 'mline';
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'mrow' + (stale ? ' stale' : '');
    const dot = document.createElement('i'); dot.style.background = color;
    const tx = document.createElement('span');
    const t1 = document.createElement('b'); t1.textContent = title;
    const t2 = document.createElement('small'); t2.textContent = sub;
    tx.append(t1, t2); b.append(dot, tx);
    if (onClick) b.addEventListener('click', onClick);
    line.append(b);
    if (m && lead) {
      const k = document.createElement('button');
      k.type = 'button'; k.className = 'kick'; k.textContent = '移出';
      k.addEventListener('click', () => teamKick(m));
      line.append(k);
    }
    list.append(line);
  };
  row('#ff3d00', `${team.name}（我${lead ? '・隊長' : watch ? '・留守' : ''}）`, watch ? '留守中，不分享位置' : !team.track ? '未分享位置' : fix ? '正在分享位置' : '尚未定位', fix && !watch ? () => { openSheet(''); setRealView(false); setFollow(1); teamShowTrail(null); } : null, false, null);
  const now = Date.now();
  const ms = [...team.members.values()].sort((a, b) => (fix && a.p && b.p ? dist(fix.p, a.p) - dist(fix.p, b.p) : b.t - a.t));
  { // whom the leader can hand the team to: members who are there right now
    const can = lead ? ms.filter((m) => !m.watch && now - m.t < TEAM_STALE) : [], sel = $('team-heir'), sig = can.map((m) => m.id + m.name).join('|');
    $('team-heir-row').hidden = !can.length;
    if (sel.dataset.sig !== sig) { // not while it is open for no reason
      sel.dataset.sig = sig; sel.textContent = '';
      for (const [v, s] of [['', '選擇隊員']].concat(can.map((m) => [m.id, m.name]))) { const o = document.createElement('option'); o.value = v; o.textContent = s; sel.append(o); }
    }
  }
  { // who stays at home for this team, by name, for everybody to see
    const names = (watch ? [team.name + '（我）'] : []).concat(ms.filter((m) => m.watch).map((m) => m.name));
    $('team-watchers').hidden = !names.length;
    $('team-watchers').textContent = '留守人：' + names.join('、');
  }
  for (const m of ms) {
    const stale = now - m.t > TEAM_STALE;
    row(stale ? '#8a8a8a' : m.color, m.name + (m.id === team.leaderId ? '（隊長）' : m.watch ? '（留守）' : ''), teamLine(m).replace(m.name + '：', ''), m.p ? () => {
      openSheet(''); setRealView(false); setFollow(0); teamShowTrail(m);
      map.flyTo({ center: m.p, zoom: Math.max(map.getZoom(), 15), duration: 1200 });
    } : null, stale, m);
  }
}

/* ---------- invitations: the code, as text or as a QR code read inside the app. A link would open a web page, and
   there is no web version. ---------- */
const teamScripts = {};
function teamScript(src) { // the QR libraries are only fetched when somebody needs them
  return teamScripts[src] || (teamScripts[src] = new Promise((ok, no) => {
    const s = document.createElement('script');
    s.src = src; s.onload = ok; s.onerror = () => { delete teamScripts[src]; s.remove(); no(new Error('load')); };
    document.head.append(s);
  }));
}
async function renderTeamQr() {
  const box = $('team-qr'), want = team.on && team.role === 'lead';
  box.hidden = !want;
  if (!want) { box.textContent = ''; box.dataset.code = ''; return; }
  if (box.dataset.code === team.code) return;
  const code = box.dataset.code = team.code;
  try { await teamScript('vendor/qrcode.js'); } catch (e) { box.dataset.code = ''; return; }
  if (box.dataset.code !== code) return;
  const q = qrcode(0, 'M');
  q.addData('HK3D:' + code); q.make();
  box.innerHTML = q.createSvgTag({ cellSize: 6, margin: 12, scalable: true });
}
const scan = { stream: null, timer: 0 };
function scanStop() {
  clearInterval(scan.timer);
  if (scan.stream) scan.stream.getTracks().forEach((t) => t.stop());
  scan.stream = null; $('scan-video').srcObject = null; $('scan').hidden = true;
}
function scanRead(img) {
  const r = jsQR(img.data, img.width, img.height);
  const m = r ? /^HK3D:(\d{6})$/.exec(String(r.data).trim()) : null;
  return m ? m[1] : '';
}
async function scanStart() {
  try {
    await teamScript('vendor/jsQR.js');
    scan.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
  } catch (e) { toast('無法開啟相機，請改用輸入代碼', 5000); return; }
  const v = $('scan-video');
  v.srcObject = scan.stream; $('scan').hidden = false;
  try { await v.play(); } catch (e) { /* starts by itself */ }
  const cv = document.createElement('canvas'), cx = cv.getContext('2d', { willReadFrequently: true });
  clearInterval(scan.timer);
  scan.timer = setInterval(() => {
    if (!v.videoWidth) return;
    const k = Math.min(1, 640 / v.videoWidth);
    cv.width = Math.round(v.videoWidth * k); cv.height = Math.round(v.videoHeight * k);
    cx.drawImage(v, 0, 0, cv.width, cv.height);
    const code = scanRead(cx.getImageData(0, 0, cv.width, cv.height));
    if (code) { scanStop(); $('team-code').value = code; $('team-join').click(); }
  }, 250);
}
async function teamInvite() {
  const text = `「山友同行」隊伍「${team.tname}」邀請你加入。打開 App →「隊伍」→ 輸入代碼 ${team.code}`;
  if (navigator.share) { try { await navigator.share({ text }); return; } catch (e) { if (e.name === 'AbortError') return; } }
  let ok = false;
  try { await navigator.clipboard.writeText(text); ok = true; } catch (e) {
    const ta = document.createElement('textarea');
    ta.value = text; ta.style.cssText = 'position:fixed;left:0;top:0;opacity:0';
    document.body.appendChild(ta); ta.select();
    try { ok = document.execCommand('copy'); } catch (e2) { /* stays false */ }
    ta.remove();
  }
  toast(ok ? '邀請文字已複製，貼到 LINE 傳給山友。' : `請把代碼 ${team.code} 告訴山友。`, 6000);
}

/* ---------- wiring ---------- */
{
  $('set-name').value = team.name;
  $('team-far').value = String(team.far);
  // The nickname is set on the settings sheet only; the team sheet just uses it.
  const nick = () => {
    if (team.name) return team.name;
    toast('請先填寫暱稱'); openSheet('layers'); $('set-name').focus();
    return '';
  };
  const nickDone = () => {};
  $('set-name').addEventListener('change', () => {
    const n = $('set-name').value.trim().slice(0, 12);
    if (!n || n === team.name) { $('set-name').value = team.name; return; }
    if (team.on && [...team.members.values()].some((m) => m.name === n)) { toast(`隊伍裡已經有人叫「${n}」`); $('set-name').value = team.name; return; }
    team.name = n; $('set-name').value = n; store.set('teamName', n);
    if (team.on) { teamSave(); teamSend(true); renderTeam(); }
  });
  $('team-create').addEventListener('click', async () => {
    ensureAudio(); teamNotifyAsk();
    const tname = $('team-tname').value.trim();
    if (!tname) { toast('請先輸入隊名'); $('team-tname').focus(); return; }
    const same = teamList().find((e) => e.role === 'lead' && (e.tname || '').trim() === tname); // a second team under the same name is the same team
    if (same) { await teamResume(same); return; }
    const n = nick();
    if (n && await teamJoin(digitCode(), n, { role: 'lead', tname })) { nickDone(); toast('隊伍已建立，你是隊長。隊友加入後，按「追蹤隊員位置」才會開始分享位置。', 8000); }
  });
  $('team-join').addEventListener('click', async () => {
    ensureAudio(); teamNotifyAsk();
    if (!/^\d{6}$/.test($('team-code').value)) { toast('隊伍代碼是 6 個數字'); return; }
    const n = nick();
    if (n && await teamJoin($('team-code').value, n, { role: $('team-watch').checked ? 'watch' : 'mem', fresh: true })) { nickDone(); toast('正在加入隊伍…', 3000); }
  });
  $('team-code').addEventListener('input', () => { $('team-code').value = $('team-code').value.replace(/\D/g, '').slice(0, 6); });
  $('team-invite').addEventListener('click', teamInvite);
  $('team-track').addEventListener('click', () => {
    if (team.role !== 'lead') return;
    if (!team.track && !confirm('開始追蹤隊員位置？所有隊員會收到通知，之後彼此看得到位置，並開始記錄軌跡。') ) return;
    if (team.track && !confirm('停止追蹤？你和隊員的軌跡會存入「我的路線」，這一段記錄到此結束。')) return;
    if (team.track) { teamTrackEnd(false); return; }
    const hours = +$('team-hours').value || 0;
    team.track = true; team.until = hours ? Date.now() + hours * 3600000 : 0; teamSave();
    if (!rec.on) $('rec-toggle').click(); // following the team starts the recording, and with it everybody's trail
    team.lastSent = 0; teamSendInfo(false); teamSend(true);
    renderTeam(); renderTeamTrails();
    toast('已開始追蹤並記錄軌跡，隊員會收到通知。' + (team.until ? `${teamUntilText()}自動停止。` : ''), 7000);
  });
  $('team-say').addEventListener('submit', (e) => {
    e.preventDefault(); ensureAudio();
    if (teamChatSend($('team-msg').value)) $('team-msg').value = '';
  });
  $('team-keep').addEventListener('click', async () => {
    const d = new Date(), z = (v) => String(v).padStart(2, '0');
    const k = await teamSaveTrails(`${d.getFullYear()}-${z(d.getMonth() + 1)}-${z(d.getDate())} ${z(d.getHours())}:${z(d.getMinutes())}`);
    toast(k ? `已把 ${k} 人的軌跡存入「路線 → 我的路線」，可在那裡匯出。` : '還沒有收到隊員的軌跡。', 6000);
  });
  $('team-scan').addEventListener('click', () => { ensureAudio(); if (nick()) scanStart(); });
  $('scan-cancel').addEventListener('click', scanStop);
  $('team-leave').addEventListener('click', async () => {
    const lead = team.role === 'lead';
    if (!confirm(lead ? '解散隊伍？所有隊員都會被移出，軌跡會自動存入「我的路線」。' : '離開隊伍？隊友將不再看到你的位置。')) return;
    // the leader's own trail and the members' are kept before they go: after the team ends they cannot be fetched again
    const [own, k] = lead ? await saveTrails(true) : [0, 0];
    await teamLeave(own + k > 0, lead);
    if (own + k) toast(`隊伍已解散。${own + k} 條軌跡已存入「路線 → 我的路線」，可在那裡匯出 GPX。`, 8000);
  });
  $('team-away').addEventListener('click', async () => {
    if (team.track && team.role !== 'watch' && !confirm(team.role === 'lead' ? '暫離隊伍？追蹤會停止，隊員不再互相看到位置。隊伍會保留。' : '暫離隊伍？離開後隊長將看不到你的位置。')) return;
    await teamPause(false);
  });
  $('team-heir').addEventListener('change', () => {
    const m = team.members.get($('team-heir').value);
    $('team-heir').value = '';
    if (m) teamHandover(m);
  });
  $('team-far').addEventListener('change', () => { team.far = +$('team-far').value; store.set('teamFar', team.far); for (const m of team.members.values()) m.far = false; teamCheck(); });
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && team.on) { team.conns.forEach((c) => c.retry()); teamSend(true); }
  });
  window.addEventListener('online', () => team.conns.forEach((c) => c.retry()));

  const init = async () => {
    if (!map.getSource('team')) {
      map.addSource('team', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
      map.addLayer({ id: 'team-case', type: 'line', source: 'team', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': '#fff', 'line-width': 9, 'line-opacity': 0.85 } }); // as wide as my own recorded trail
      map.addLayer({ id: 'team', type: 'line', source: 'team', layout: { 'line-join': 'round', 'line-cap': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': 5.5, 'line-dasharray': [2, 1.5] } });
    }
    const saved = store.get('team', null);
    if (saved && validCode(saved.code) && saved.name) {
      // A team saved before v63 has no role: its phones stay members and the team runs out two weeks later, there
      // being no leader to renew it.
      const role = saved.role === 'lead' || saved.role === 'watch' ? saved.role : 'mem', seen = saved.leaderSeen || Date.now();
      if (Date.now() - seen > TEAM_EXPIRE) {
        // the leader's own phone too: not opened for two weeks, the team is over
        if (role === 'lead' && await teamJoin(saved.code, saved.name, { role, tname: saved.tname, created: saved.created, out: saved.out, recId: saved.recId, track: saved.track, until: saved.until, was: saved.was, watchIds: saved.watchIds })) {
          await new Promise((r) => setTimeout(r, 4000)); // time to connect, so the others are told
          await teamLeave(true, true);
        } else store.del('team');
        toast(role === 'lead' ? '隊伍超過三個月沒有使用，已自動解散。' : '隊長已超過三個月沒有開啟 App，隊伍自動解散。', 8000);
      } else await teamJoin(saved.code, saved.name, { role, tname: saved.tname, created: saved.created, leaderId: saved.leaderId, leaderSeen: seen, out: saved.out, recId: saved.recId, track: saved.track, until: saved.until, was: saved.was, watchIds: saved.watchIds });
    }
    renderTeam();
    window._teamReady = true;
  };
  if (map.getSource('route')) init(); else map.once('load', init);
}
