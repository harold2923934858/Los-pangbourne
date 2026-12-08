// Los Pangbourne multiplayer server. No packages needed: plain Node.js (18 or newer).
// Run:  node server.js        then open http://localhost:3000
// It serves the game page and runs the shared world over a WebSocket at /ws.
// The server keeps the official copy of everyone's position, health, money, kills, deaths,
// robberies and wanted level, and checks what clients tell it so nobody can simply cheat.
'use strict';
const http = require('http'), crypto = require('crypto'), fs = require('fs'), path = require('path');
const PORT = +process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const MAX_PLAYERS = +process.env.MAX_PLAYERS || 32;
// everyone types this to get in (set GAME_PASSWORD on your host to change it; set it to an empty string for no password)
const PASSWORD = process.env.GAME_PASSWORD !== undefined ? process.env.GAME_PASSWORD : 'FROSTY';
const PUBLIC = path.join(__dirname, 'public');
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------- saved profiles ----------------
const PROFILE_FILE = path.join(DATA_DIR, 'players.json');
let profiles = {};
let RACE = null, RACEN = 0;
const LINKS = new Map(); // link code -> { key, exp }: lets a second device take over a player for 10 minutes
try { profiles = JSON.parse(fs.readFileSync(PROFILE_FILE, 'utf8')); } catch (_) { profiles = {}; }
let dirty = false;
function saveProfiles() { if (!dirty) return; dirty = false; const tmp = PROFILE_FILE + '.tmp'; fs.writeFile(tmp, JSON.stringify(profiles), err => { if (!err) fs.rename(tmp, PROFILE_FILE, () => {}); }); }
setInterval(saveProfiles, 15000);
// ---------------- cloud saves (free Upstash Redis) ----------------
// With UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN set (Render > Environment), profiles are also kept in the cloud,
// so money and stats survive the free server going to sleep, restarting or being updated.
const CLOUD = { url: (process.env.UPSTASH_REDIS_REST_URL || '').replace(/\/$/, ''), token: process.env.UPSTASH_REDIS_REST_TOKEN || '', key: process.env.SAVE_KEY || 'lospangbourne:profiles', ready: false, last: '' };
async function cloudCmd(cmd) { const r = await fetch(CLOUD.url, { method: 'POST', headers: { Authorization: 'Bearer ' + CLOUD.token, 'content-type': 'application/json' }, body: JSON.stringify(cmd) }); if (!r.ok) throw new Error('cloud ' + r.status); return (await r.json()).result; }
async function cloudLoad() {
  if (!CLOUD.url || !CLOUD.token) { CLOUD.ready = true; console.log('cloud saves: off (no UPSTASH_REDIS_REST_URL / TOKEN set), using local files only'); return; }
  for (let i = 0; i < 5; i++) { try { const v = await cloudCmd(['GET', CLOUD.key]); if (v) { const saved = JSON.parse(v); for (const k in saved) if (!profiles[k] || (saved[k].seen || 0) > (profiles[k].seen || 0)) profiles[k] = saved[k]; CLOUD.last = v; }
      CLOUD.ready = true; console.log('cloud saves: on,', Object.keys(profiles).length, 'players loaded'); return; } catch (e) { console.log('cloud load failed, retrying:', e.message); await new Promise(r => setTimeout(r, 2000)); } }
  CLOUD.ready = true; console.log('cloud saves: could not reach the database, playing on local files');
}
async function cloudSave() { if (!CLOUD.url || !CLOUD.token || !CLOUD.ready) return; const v = JSON.stringify(profiles); if (v === CLOUD.last) return; try { await cloudCmd(['SET', CLOUD.key, v]); CLOUD.last = v; } catch (e) { console.log('cloud save failed:', e.message); } }
cloudLoad();
setInterval(cloudSave, 20000);
function newProfile(name, token) {
  return { name, token, money: 200, bank: 250, str: 15, sta: 15, kills: 0, deaths: 0, robs: 0, maxWanted: 0, look: null, wardrobe: [], ownCar: null, car: null, inv: {}, pos: null, created: Date.now(), seen: Date.now() };
}

// ---------------- the shared clock: one game day is 8 real minutes ----------------
const T0 = Date.now(), DAY0 = 0.35;
const gameDay = () => DAY0 + (Date.now() - T0) / 480000;
const netTime = () => (Date.now() - T0) / 1000;

// ---------------- rules the server checks ----------------
// weapon: damage per shot, range in metres, shortest gap between shots in ms
const WEAPONS = { fist: { dmg: 14, range: 2.6, gap: 400 }, pistol: { dmg: 28, range: 110, gap: 250 }, smg: { dmg: 15, range: 80, gap: 65 },
  shotgun: { dmg: 60, range: 45, gap: 800 }, rifle: { dmg: 36, range: 180, gap: 105 }, launcher: { dmg: 90, range: 60, gap: 950 } };
// the most money one action of each kind can bring in
const EARN_CAP = { rob: 16000, heist: 60000, mission: 6000, job: 2500, win: 20, loot: 120, pickup: 600, sell: 2000, kill: 0, start: 0 };
const EARN_PER_MIN = 80000;
const SHOP_COOL_DAYS = 3;
const shopCool = {}; // shop id -> game day when it can be robbed again (shared by everyone)
// a short list of words the profanity filter blanks out on clients that turn it on
const BAD = ['fuck', 'shit', 'cunt', 'bitch', 'wanker', 'twat', 'bastard', 'dick', 'prick', 'bollocks', 'arse', 'piss', 'slag', 'whore'];

// ---------------- players online ----------------
const players = new Map(); let nextId = 1;
const COLORS = ['#FF8A3D', '#5BE3A8', '#8FB7FF', '#F2C230', '#E8484F', '#C77DFF', '#2BB3A6', '#F28AB0', '#9FD3FF', '#D9A441', '#7BD88F', '#FF6B6B', '#4DABF7', '#FFD15C', '#B197FC', '#63E6BE'];
function pub(P) { return { id: P.id, name: P.name, look: P.look, col: P.col }; }
function send(P, o) { if (P.ws && P.ws.open) P.ws.send(JSON.stringify(o)); }
function broadcast(o, except) { const s = JSON.stringify(o); for (const P of players.values()) if (P !== except && P.ws.open && P.ready) P.ws.send(s); }
function sys(text, extra) { broadcast(Object.assign({ t: 'chat', sys: true, text }, extra || {})); }
function persist(P) { const pr = profiles[P.key]; if (!pr) return; Object.assign(pr, { money: P.money, bank: P.bank, str: P.str, sta: P.sta, kills: P.kills, deaths: P.deaths, robs: P.robs, maxWanted: P.maxWanted, look: P.look, wardrobe: P.wardrobe, ownCar: P.ownCar, car: P.car, inv: P.inv, pos: P.pos, seen: Date.now() }); dirty = true; }
function clean(s, n) { return String(s == null ? '' : s).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n); }
function num(v, d) { v = +v; return isFinite(v) ? v : d; }

function onMessage(P, m) {
  const now = Date.now();
  if (!P.ready && m.t !== 'hello') return;
  switch (m.t) {
    case 'hello': {
      if (P.ready) return;
      const name = clean(m.name, 18).replace(/\s+/g, ' ');
      if (name.length < 2) return send(P, { t: 'deny', why: 'Pick a username of at least 2 letters.' });
      if (PASSWORD && String(m.pass || '').trim().toUpperCase() !== PASSWORD.trim().toUpperCase()) return send(P, { t: 'deny', why: 'Wrong password. Ask whoever runs the game for it.' });
      if ([...players.values()].filter(q => q.ready).length >= MAX_PLAYERS) return send(P, { t: 'deny', why: `The server is full (${MAX_PLAYERS} players).` });
      if (!CLOUD.ready) return send(P, { t: 'deny', why: 'The server is just waking up. Try again in a few seconds.' });
      const key = name.toLowerCase(); let pr = profiles[key];
      const token = clean(m.token, 64);
      // a link code from the player's other device lets a new phone or laptop take over the same player
      const link = clean(m.link, 12).toUpperCase().replace(/[^A-Z0-9]/g, '');
      let linked = false;
      if (pr && pr.token !== token && link) { const L = LINKS.get(link); if (L && L.key === key && L.exp > now) { LINKS.delete(link); linked = true; } else return send(P, { t: 'deny', why: 'That link code is wrong or has run out. Get a new one from your other device (pause menu > Link another device).' }); }
      if (pr && pr.token !== token && !linked) return send(P, { t: 'deny', why: `"${name}" is already taken on this server. If it's yours, open the game on your other device, pause, press "Link another device" and type the code here.` });
      if (!pr) { pr = profiles[key] = newProfile(name, crypto.randomBytes(16).toString('hex')); dirty = true; }
      // one copy of each player: a second connection replaces the first
      for (const q of players.values()) if (q !== P && q.key === key) { send(q, { t: 'deny', why: 'You joined from somewhere else.' }); drop(q, true); }
      Object.assign(P, { key, name: pr.name, token: pr.token, ready: true, money: pr.money, bank: pr.bank, str: pr.str, sta: pr.sta, kills: pr.kills, deaths: pr.deaths, robs: pr.robs, maxWanted: pr.maxWanted,
        look: m.look && typeof m.look === 'object' ? m.look : pr.look, wardrobe: pr.wardrobe || [], ownCar: pr.ownCar, car: pr.car, inv: pr.inv || {}, pos: pr.pos,
        hp: 100, alive: true, wanted: 0, x: 0, y: 0, z: 0, h: 0, mode: 'foot', col: COLORS[(P.id - 1) % COLORS.length], earned: [], lastShot: {}, lastHurt: 0, lastFight: 0 });
      send(P, { t: 'welcome', id: P.id, token: pr.token, prof: { money: P.money, bank: P.bank, str: P.str, sta: P.sta, kills: P.kills, deaths: P.deaths, robs: P.robs, maxWanted: P.maxWanted, look: P.look, wardrobe: P.wardrobe, ownCar: P.ownCar, car: P.car, inv: P.inv, pos: P.pos },
        day: gameDay(), nt: netTime(), cool: shopCool, roster: [...players.values()].filter(q => q.ready && q !== P).map(pub), max: MAX_PLAYERS, bad: BAD });
      broadcast({ t: 'join', p: pub(P) }, P); sys(`${P.name} joined the game`);
      console.log(`+ ${P.name} (${players.size} connected)`);
      persist(P); return;
    }
    case 'st': { // position and what you're doing, about 15 times a second
      const x = num(m.x, P.x), z = num(m.z, P.z), y = num(m.y, P.y), dt = Math.max(0.02, (now - (P.stT || now - 66)) / 1000);
      const sp = Math.hypot(x - P.x, z - P.z) / dt, max = m.m === 'car' ? 95 : m.m === 'train' || m.m === 'bus' ? 60 : 16;
      if (P.stT && sp > max * 1.6 && !(P.warpOk > now) && Math.hypot(x - P.x, z - P.z) > 12) { P.bad = (P.bad || 0) + 1; send(P, { t: 'setpos', x: P.x, y: P.y, z: P.z }); return; }
      Object.assign(P, { x, y, z, h: num(m.h, 0), vx: num(m.vx, 0), vz: num(m.vz, 0), mode: clean(m.m, 6) || 'foot', car: m.c ? { type: clean(m.c, 10), col: num(m.cc, 0) } : null, int: m.i || 0, anim: m.a | 0, weapon: clean(m.w, 10), stT: now,
        cops: Array.isArray(m.cops) ? m.cops.slice(0, 6).map(c => [num(c[0], 0), num(c[1], 0), num(c[2], 0), num(c[3], 0)]) : [] });
      // health: clients can report getting hurt by the world, but can't heal faster than food allows
      if (m.hp !== undefined) { const hp = Math.max(0, Math.min(100, num(m.hp, P.hp))); if (hp < P.hp) P.hp = hp; else if (hp > P.hp) { P.healBank = Math.min(100, (P.healBank || 0) + dt * 6); const add = Math.min(hp - P.hp, P.healBank); P.hp += add; P.healBank -= add; } }
      P.pos = { x: +x.toFixed(1), z: +z.toFixed(1), h: +P.h.toFixed(2) };
      return;
    }
    case 'fire': case 'punch': { // shooting or hitting another player
      const w = WEAPONS[m.w] || WEAPONS.fist, T = players.get(m.v);
      if (!T || !T.ready || T === P || !T.alive || !P.alive) return;
      if (now - (P.lastShot[m.w] || 0) < w.gap * 0.85) return; P.lastShot[m.w] = now;
      if ((T.int || 0) !== (P.int || 0)) return;
      const d = Math.hypot(T.x - P.x, T.z - P.z, (T.y - P.y) * 0.5);
      if (d > w.range + 3) return;
      let dmg = w.dmg * (m.t === 'punch' ? 1 + Math.min(100, P.str || 0) / 80 : 1) * (d > w.range * 0.6 ? 0.7 : 1) * (T.mode === 'car' ? 0.5 : 1);
      dmg = Math.round(dmg); T.hp = Math.max(0, T.hp - dmg); T.lastFight = P.lastFight = now;
      send(T, { t: 'hit', by: P.id, dmg, hp: T.hp, w: m.w });
      if (T.hp <= 0) kill(T, P, m.w);
      else if (P.wanted < 1) setWanted(P, 1);
      return;
    }
    case 'died': { // killed by the world: police, a crash, a fall, drowning
      if (!P.alive) return; P.alive = false; P.hp = 0; P.deaths++; P.wanted = 0;
      const cause = clean(m.cause, 12) || 'died';
      broadcast({ t: 'feed', k: null, v: P.name, vc: P.col, w: cause }); sys(`${P.name} ${({ police: 'was taken down by the police', crash: 'died in a crash', fall: 'fell to their death', drown: 'drowned', explosion: 'was blown up', npc: 'was shot', brawl: 'lost a pub brawl', busted: 'was busted' })[cause] || 'died'}`);
      persist(P); return;
    }
    case 'respawn': P.alive = true; P.hp = 100; P.warpOk = now + 4000; return;
    case 'warp': if (now - (P.lastWarp || 0) < 1200) return; P.lastWarp = now; P.warpOk = now + 4000; return; // fast travel, taxis skipping, getting off a train: a big jump is expected
    case 'wanted': { const lv = Math.max(0, Math.min(5, m.lv | 0)); if (lv >= P.wanted) setWanted(P, lv); else if (now - (P.wantedT || 0) > 4000) setWanted(P, lv); return; }
    case 'money': { // the official balance lives here. Spending is fine; earning has to fit a reason and a cap.
      const cash = num(m.cash, P.money), bank = num(m.bank, P.bank), why = clean(m.why, 10);
      const dc = cash - P.money, db = bank - P.bank, total = dc + db;
      let ok = true;
      if (why === 'atm') ok = Math.abs(total) < 0.02 || total < 0;
      else if (total > 0.01) {
        const cap = why === 'rob' ? Math.min(EARN_CAP.rob, P.robAllow && P.robAllow.until > now ? P.robAllow.cap : 0) : (EARN_CAP[why] || 0);
        P.earned = P.earned.filter(e => now - e[0] < 60000); const lastMin = P.earned.reduce((a, e) => a + e[1], 0);
        ok = total <= cap + 0.01 && lastMin + total <= EARN_PER_MIN;
        if (ok) { P.earned.push([now, total]); if (why === 'rob') P.robAllow = null; }
      }
      if (ok && (cash < -0.01 || bank < -0.01)) ok = false;
      if (ok) { P.money = Math.round(cash * 100) / 100; P.bank = Math.round(bank * 100) / 100; persist(P); }
      else send(P, { t: 'money', cash: P.money, bank: P.bank, why: 'denied' });
      return;
    }
    case 'rob': { // asking to rob a shop: everyone shares the cool-down
      const id = clean(m.shop, 12), day = gameDay();
      if (shopCool[id] && shopCool[id] > day) return send(P, { t: 'robNo', shop: id, until: shopCool[id] });
      shopCool[id] = day + SHOP_COOL_DAYS; P.robAllow = { cap: Math.min(EARN_CAP.rob, Math.max(200, num(m.cap, 1500))), until: now + 90000 };
      send(P, { t: 'robOk', shop: id }); broadcast({ t: 'cool', shop: id, until: shopCool[id] }, P); return;
    }
    case 'robbed': { P.robs++; sys(`${P.name} robbed ${clean(m.name, 40)}!`, { big: true }); persist(P); return; }
    case 'event': { if (now - (P.evT || 0) < 5000) return; P.evT = now; sys(`${P.name} ${clean(m.text, 90)}`, { big: true }); return; }
    case 'chat': {
      const text = clean(m.text, 200); if (!text) return;
      P.chatT = (P.chatT || []).filter(t => now - t < 10000); if (P.chatT.length >= 6) return send(P, { t: 'chat', sys: true, text: 'Slow down: too many messages.' });
      P.chatT.push(now);
      const o = { t: 'chat', from: P.name, col: P.col, id: P.id, text };
      if (m.wp && isFinite(m.wp.x) && isFinite(m.wp.z)) o.wp = { x: +m.wp.x, z: +m.wp.z, label: clean(m.wp.label, 40) };
      broadcast(o); return;
    }
    case 'linkreq': { // make a one-off code to sign in on another device
      if (!P.ready) return; for (const [c, L] of LINKS) if (L.exp < now || L.key === P.key) LINKS.delete(c);
      const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; let code = ''; for (let i = 0; i < 6; i++) code += abc[crypto.randomInt(abc.length)];
      LINKS.set(code, { key: P.key, exp: now + 10 * 60 * 1000 }); return send(P, { t: 'linkcode', code, mins: 10 });
    }
    case 'dm': { // a private phone message to one player
      const text = clean(m.text, 200), to = clean(m.to, 24).toLowerCase(); if (!text || !to) return;
      P.chatT = (P.chatT || []).filter(t => now - t < 10000); if (P.chatT.length >= 6) return send(P, { t: 'dmfail', why: 'Slow down: too many messages.' }); P.chatT.push(now);
      const Q = [...players.values()].find(q => q.ready && q.name && q.name.toLowerCase() === to);
      if (!Q) return send(P, { t: 'dmfail', why: `${clean(m.to, 24)} isn't online right now.` });
      send(Q, { t: 'dm', from: P.name, text }); send(P, { t: 'dm', echo: true, to: Q.name, text }); return;
    }
    case 'prof': { // stats, outfit, cars and bag: things only you can change, kept between sessions
      if (isFinite(m.str)) P.str = Math.max(0, Math.min(100, Math.min(+m.str, (P.str || 0) + 10)));
      if (isFinite(m.sta)) P.sta = Math.max(0, Math.min(100, Math.min(+m.sta, (P.sta || 0) + 10)));
      if (m.look && typeof m.look === 'object' && JSON.stringify(m.look).length < 2000) { const changed = JSON.stringify(m.look) !== JSON.stringify(P.look); P.look = m.look; if (changed) broadcast({ t: 'look', id: P.id, look: P.look }, P); }
      if (Array.isArray(m.wardrobe)) P.wardrobe = m.wardrobe.slice(0, 300).map(s => clean(s, 40));
      if (m.ownCar !== undefined) P.ownCar = m.ownCar && typeof m.ownCar === 'object' ? { type: clean(m.ownCar.type, 10), col: num(m.ownCar.col, 0), name: clean(m.ownCar.name, 40) } : null;
      if (m.car !== undefined) P.car = m.car && typeof m.car === 'object' ? { type: clean(m.car.type, 10), col: m.car.col == null ? null : num(m.car.col, 0), x: num(m.car.x, 0), z: num(m.car.z, 0), h: num(m.car.h, 0) } : null;
      if (m.inv && typeof m.inv === 'object' && JSON.stringify(m.inv).length < 3000) P.inv = m.inv;
      persist(P); return;
    }
    case 'board': return send(P, { t: 'board', b: allTime() });
    // ---- races between friends: anyone starts one to a place, others join during the countdown, first there wins ----
    case 'racestart': {
      if (!P.ready) return; if (RACE && now < RACE.end) return send(P, { t: 'chat', sys: true, text: 'A race is already on.' });
      const d = m.dest || {}; if (!isFinite(d.x) || !isFinite(d.z)) return;
      RACE = { id: (RACEN = (RACEN || 0) + 1), host: P.name, dest: { x: +d.x, z: +d.z, label: clean(d.label, 40) || 'the finish' }, go: now + 15000, end: now + 15000 + 6 * 60000, riders: new Map([[P.id, P.name]]), done: [] };
      broadcast({ t: 'race', id: RACE.id, host: P.name, dest: RACE.dest, go: RACE.go - now }); return;
    }
    case 'racejoin': { if (!RACE || RACE.id !== m.id || now > RACE.go) return; RACE.riders.set(P.id, P.name); broadcast({ t: 'racejoined', id: RACE.id, name: P.name, n: RACE.riders.size }); return; }
    case 'racefin': {
      if (!RACE || RACE.id !== m.id || !RACE.riders.has(P.id) || now < RACE.go + 5000 || RACE.done.some(d => d.id === P.id)) return;
      if (Math.hypot((P.x || 0) - RACE.dest.x, (P.z || 0) - RACE.dest.z) > 40) return; // you have to actually be there
      const t = (now - RACE.go) / 1000; RACE.done.push({ id: P.id, name: P.name, t });
      const pr = profiles[P.key]; if (pr) { pr.races = (pr.races || 0) + 1; if (RACE.done.length === 1) pr.raceWins = (pr.raceWins || 0) + 1; if (!pr.bestRace || t < pr.bestRace) pr.bestRace = t; dirty = true; }
      broadcast({ t: 'raceres', id: RACE.id, done: RACE.done.map(d => [d.name, +d.t.toFixed(1)]), n: RACE.riders.size });
      if (RACE.done.length >= RACE.riders.size) RACE.end = now; return;
    }
    // ---- robbing the casino together: whoever cracks the vault shares it with the crew in the same building ----
    case 'crew': {
      if (!P.ready) return; const amt = Math.max(0, Math.min(20000, Math.round(num(m.amt, 0)))); if (!amt) return;
      let n = 0; for (const T of players.values()) if (T !== P && T.ready && (T.int || 0) === (P.int || 0) && (P.int || 0) !== 0) { send(T, { t: 'crewcut', from: P.name, amt }); n++; }
      if (n) sys(`${P.name}'s crew robbed the Royal Flush!`); return;
    }
    case 'pong': P.ping = Math.max(0, Math.min(9999, now - num(m.s, now))); return;
  }
}
function setWanted(P, lv) { P.wanted = lv; P.wantedT = Date.now(); if (lv > P.maxWanted) { P.maxWanted = lv; persist(P); } send(P, { t: 'wanted', lv }); }
function kill(T, P, w) {
  T.alive = false; T.deaths++; P.kills++; T.wanted = 0;
  send(T, { t: 'killed', by: P.id, name: P.name, w });
  broadcast({ t: 'feed', k: P.name, kc: P.col, v: T.name, vc: T.col, w });
  sys(`${P.name} killed ${T.name}`);
  setWanted(P, Math.min(5, Math.max(P.wanted + 1, 2)));
  persist(T); persist(P);
}
function allTime() {
  const all = Object.values(profiles), top = (f, n) => all.slice().sort((a, b) => f(b) - f(a)).slice(0, n || 10).map(p => [p.name, Math.round(f(p))]);
  return { kills: top(p => p.kills || 0), money: top(p => (p.money || 0) + (p.bank || 0)), robs: top(p => p.robs || 0), str: top(p => p.str || 0), races: top(p => p.raceWins || 0) };
}
function drop(P, quiet) {
  if (!players.has(P.id)) return; players.delete(P.id);
  if (P.ready) { persist(P); broadcast({ t: 'leave', id: P.id }); if (!quiet) sys(`${P.name} left the game`); console.log(`- ${P.name} (${players.size} connected)`); }
  try { P.ws.close(); } catch (_) {}
}
// world snapshots go out 15 times a second; scores and pings once a second
setInterval(() => {
  const list = [...players.values()].filter(P => P.ready && P.stT);
  const snap = { t: 'snap', nt: netTime(), day: gameDay(), p: list.map(P => [P.id, +P.x.toFixed(2), +P.y.toFixed(2), +P.z.toFixed(2), +P.h.toFixed(3), +(P.vx || 0).toFixed(2), +(P.vz || 0).toFixed(2), P.mode, P.car ? P.car.type : 0, P.car ? P.car.col : 0, P.int || 0, P.anim || 0, P.weapon || 'fist', Math.round(P.hp), P.wanted, P.alive ? 1 : 0, P.cops || []]) };
  const s = JSON.stringify(snap); for (const P of players.values()) if (P.ready && P.ws.open) P.ws.send(s);
}, 66);
setInterval(() => {
  const now = Date.now();
  const sc = { t: 'score', s: [...players.values()].filter(P => P.ready).map(P => [P.id, P.kills, P.deaths, Math.round(P.money + P.bank), P.robs, P.maxWanted, P.ping || 0, P.wanted]) };
  for (const P of players.values()) { if (P.ready) { send(P, sc); send(P, { t: 'ping', s: now }); } if (now - P.lastMsg > 30000) drop(P); }
}, 1000);

// ---------------- a small WebSocket server (RFC 6455), so there's nothing to install ----------------
function wsAccept(req, socket) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return null; }
  const acc = crypto.createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acc + '\r\n\r\n');
  socket.setNoDelay(true);
  const ws = { open: true, onmessage: null, onclose: null,
    send(str) { if (!ws.open) return; const data = Buffer.from(str), n = data.length; let head;
      if (n < 126) head = Buffer.from([0x81, n]); else if (n < 65536) { head = Buffer.alloc(4); head[0] = 0x81; head[1] = 126; head.writeUInt16BE(n, 2); } else { head = Buffer.alloc(10); head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
      socket.write(Buffer.concat([head, data])); },
    close() { if (!ws.open) return; ws.open = false; try { socket.write(Buffer.from([0x88, 0])); socket.end(); } catch (_) {} if (ws.onclose) ws.onclose(); } };
  let buf = Buffer.alloc(0), frag = [];
  socket.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f, masked = buf[1] & 0x80; let len = buf[1] & 0x7f, off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; } else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); off = 10; }
      if (len > 1 << 20) { ws.close(); return; }
      const mOff = off; if (masked) off += 4; if (buf.length < off + len) return;
      const payload = Buffer.from(buf.subarray(off, off + len)); if (masked) for (let i = 0; i < len; i++) payload[i] ^= buf[mOff + (i & 3)];
      buf = buf.subarray(off + len);
      if (op === 8) { ws.close(); return; }
      if (op === 9) { const h = Buffer.from([0x8a, payload.length]); socket.write(Buffer.concat([h, payload.subarray(0, 125)])); continue; }
      if (op === 10) continue;
      if (op === 1 || op === 2 || op === 0) { frag.push(payload); if (fin) { const msg = Buffer.concat(frag).toString('utf8'); frag = []; if (ws.onmessage) ws.onmessage(msg); } }
    }
  });
  socket.on('close', () => { if (ws.open) { ws.open = false; if (ws.onclose) ws.onclose(); } });
  socket.on('error', () => { if (ws.open) { ws.open = false; if (ws.onclose) ws.onclose(); } });
  return ws;
}

// ---------------- the web page ----------------
let page = null;
function loadPage() { try { const f = [path.join(PUBLIC, 'index.html'), path.join(__dirname, 'index.html')].find(p => fs.existsSync(p)); const html = fs.readFileSync(f, 'utf8'); page = html.replace('<script', '<script>window.LP_SERVER=true;</script><script'); } catch (e) { page = null; } }
loadPage();
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/api/leaderboard') { res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(allTime())); return; }
  if (url === '/leaderboard') { const b = allTime(), esc = t => String(t).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    const tbl = (title, rows, unit) => `<section><h2>${title}</h2><ol>${rows.map(r => `<li><span>${esc(r[0])}</span><b>${unit === '£' ? '£' + r[1].toLocaleString('en-GB') : r[1].toLocaleString('en-GB') + (unit || '')}</b></li>`).join('') || '<li><span>Nobody yet</span></li>'}</ol></section>`;
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Los Pangbourne leaderboard</title>
<link href="https://fonts.googleapis.com/css2?family=Anton&family=Barlow+Condensed:wght@500;700&display=swap" rel="stylesheet"><style>body{margin:0;background:#1b1430;color:#FFE7C2;font-family:"Barlow Condensed",Arial,sans-serif;padding:24px max(16px,4vw)}
h1{font-family:Anton,Impact,sans-serif;font-weight:400;font-size:clamp(40px,8vw,84px);margin:0;text-shadow:0 4px 0 #FF8A3D,0 8px 0 #000}p{opacity:.8}main{display:grid;grid-template-columns:repeat(auto-fill,minmax(260px,1fr));gap:16px;margin-top:20px}
section{background:rgba(255,255,255,.06);border:1px solid rgba(255,209,92,.3);border-radius:14px;padding:12px 16px}h2{margin:0 0 8px;color:#FFD15C;font-size:22px;letter-spacing:1px}ol{margin:0;padding-left:22px}li{display:flex;justify-content:space-between;gap:10px;padding:4px 0;border-bottom:1px solid rgba(255,255,255,.07);font-size:19px}li::marker{color:#FF8A3D}
a{color:#FFD15C}</style></head><body><h1>LOS PANGBOURNE</h1><p>All-time leaderboard · <a href="/">play the game</a> · updates as people play</p><main>
${tbl('Richest', b.money, '£')}${tbl('Most takedowns', b.kills)}${tbl('Race wins', b.races)}${tbl('Shops robbed', b.robs)}${tbl('Strongest', b.str)}</main></body></html>`); return; }
  if (url === '/healthz') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('ok ' + players.size); }
  if (url === '/' || url === '/index.html') {
    if (!page) loadPage();
    if (!page) { res.writeHead(500, { 'content-type': 'text/plain' }); return res.end('index.html is missing: upload it next to server.js or into a public folder'); }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-cache' }); return res.end(page);
  }
  const f = path.join(PUBLIC, path.normalize(url).replace(/^([/\\])+/, ''));
  if (f.startsWith(PUBLIC) && fs.existsSync(f) && fs.statSync(f).isFile()) { res.writeHead(200); return fs.createReadStream(f).pipe(res); }
  res.writeHead(404); res.end('Not found');
});
server.on('upgrade', (req, socket) => {
  if (req.url.split('?')[0] !== '/ws') { socket.destroy(); return; }
  const ws = wsAccept(req, socket); if (!ws) return;
  const P = { id: nextId++, ws, ready: false, lastMsg: Date.now() }; players.set(P.id, P);
  ws.onmessage = s => { P.lastMsg = Date.now(); let m; try { m = JSON.parse(s); } catch (_) { return; } if (m && typeof m.t === 'string') { try { onMessage(P, m); } catch (e) { console.error('message error', e); } } };
  ws.onclose = () => drop(P);
});
server.listen(PORT, () => console.log(`Los Pangbourne server on http://localhost:${PORT}  (data in ${DATA_DIR})`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, async () => { for (const P of players.values()) if (P.ready) persist(P); try { fs.writeFileSync(PROFILE_FILE, JSON.stringify(profiles)); } catch (_) {} await Promise.race([cloudSave(), new Promise(r => setTimeout(r, 4000))]); process.exit(0); });
