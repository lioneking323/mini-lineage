// Aetheria server — Petrit's code, safety-fixed.
// Original game/assets only. No real-money purchases: shop uses in-game gold.
const express = require('express');
const http = require('http');
const path = require('path');
const crypto = require('crypto');
const { Server } = require('socket.io');

let MongoClient = null;
try { ({ MongoClient } = require('mongodb')); } catch (e) { console.warn('mongodb module unavailable:', e.message); }

const app = express();
const server = http.createServer(app);
const io = new Server(server);
const PORT = process.env.PORT || 3000;

// Serve ONLY public/ (never __dirname: that would expose server.js)
app.use(express.static(path.join(__dirname, 'public')));
app.get('/health', (req, res) => res.json({ ok: true, players: Object.keys(players).length, db: db ? 'mongodb' : 'memory', time: gameTime, weather }));

// ---------- Database: MongoDB if MONGODB_URI set, else in-memory ----------
let db = null, usersCol = null;
const memoryUsers = new Map(); // name -> saved user doc (in-memory mode)
async function connectDB() {
  const uri = process.env.MONGODB_URI;
  if (!uri || !MongoClient) {
    console.warn('⚠️  MONGODB_URI not set — running in IN-MEMORY mode. Login/game work, but accounts are lost on restart. Set MONGODB_URI env var for permanent saving.');
    return;
  }
  try {
    const client = new MongoClient(uri, { serverSelectionTimeoutMS: 8000 });
    await client.connect();
    db = client.db('lineage');
    usersCol = db.collection('users');
    console.log('✅ MongoDB connected (db: lineage, collection: users)');
  } catch (e) {
    console.warn('⚠️  MongoDB connection failed, falling back to IN-MEMORY mode:', e.message);
    db = null; usersCol = null;
  }
}
async function findUser(name) {
  try {
    if (usersCol) return await usersCol.findOne({ name });
    return memoryUsers.get(name) || null;
  } catch (e) { console.error('findUser error:', e.message); return memoryUsers.get(name) || null; }
}
async function saveUser(doc) {
  try {
    if (usersCol) await usersCol.updateOne({ name: doc.name }, { $set: doc }, { upsert: true });
    else memoryUsers.set(doc.name, { ...doc });
  } catch (e) { console.error('saveUser error:', e.message); memoryUsers.set(doc.name, { ...doc }); }
}
async function topUsers(limit) {
  try {
    if (usersCol) return await usersCol.find({}).sort({ level: -1, gold: -1 }).limit(limit).toArray();
  } catch (e) { console.error('topUsers error:', e.message); }
  return [...memoryUsers.values()].sort((a, b) => (b.level - a.level) || (b.gold - a.gold)).slice(0, limit);
}
const hash = (pw) => crypto.createHash('sha256').update(String(pw)).digest('hex');

// ---------- Helpers / validation ----------
const CLASSES = ['Fighter', 'Mage', 'Archer'];
const RACES = { human:{dmg:0,hp:0,speed:1,heal:1}, elf:{dmg:0,hp:-20,speed:1.15,heal:1.3},
  darkelf:{dmg:6,hp:-10,speed:1.05,heal:1}, orc:{dmg:5,hp:60,speed:0.88,heal:0.9} };
const raceOf = r => RACES[r] ? r : 'human';
const COLORS = ['#ffd54f', '#4fc3f7', '#ef5350', '#81c784', '#ba68c8', '#ffb74d', '#ffffff', '#90a4ae'];
const clean = (s, max) => String(s == null ? '' : s).replace(/[<>"'`]/g, '').trim().slice(0, max);
const clamp = (v, a, b) => Math.max(a, Math.min(b, Number.isFinite(+v) ? +v : a));
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);

// ---------- Game state ----------
const players = {};            // socketId -> player
const guilds = {};             // name -> {name, leader, members:[]}
let gameTime = 12;             // hour 0-23
let weather = 'clear';         // clear | rain | storm
const castle = { x: 850, y: 110, hp: 5000, maxHp: 5000, owner: null, siege: false };
let parties = {}; // partyId -> [socketId,...]

// L2-style leveling: steeper XP curve, explicit xpNext per level.
function xpForLevel(level) { return Math.round(100 * Math.pow(Math.max(1, level), 1.5)); }
// Unity scripts (Petrit): maxMP 100 at Lv.1, +30/level, regen 5 MP/2s, skills cost MP server-side.
function maxMpFor(level) { return 100 + 30 * (Math.max(1, level) - 1); }
const SKILL_MP = { powerStrike: 20, battleHeal: 25 };
function scaledMobXp(p, m) {
  const diff = (m.level || 1) - (p.level || 1); // red higher = more, green lower = less
  const f = diff >= 5 ? 1.6 : diff >= 3 ? 1.4 : diff >= 1 ? 1.2 : diff === 0 ? 1
    : diff >= -2 ? 0.8 : diff >= -4 ? 0.55 : diff >= -6 ? 0.35 : 0.2;
  return Math.max(1, Math.round((m.xp || 0) * f));
}
function makeMonster(id, name, x, y, hp, dmg, xp, gold, level) {
  return { id, name, x, y, hp, maxHp: hp, dmg, xp, gold, level: level || 1, alive: true, tx: x, ty: y };
}
let monsters = [
  makeMonster('m1', 'Λύκος', 420, 140, 120, 8, 30, 18, 1),
  makeMonster('m2', 'Γκόμπλιν', 520, 220, 160, 10, 42, 25, 3),
  makeMonster('m3', 'Ορκ', 640, 160, 260, 14, 70, 45, 4),
  makeMonster('m4', 'Σκελετός', 700, 330, 220, 12, 60, 38, 4),
  makeMonster('m5', 'Αράχνη', 460, 380, 140, 9, 36, 22, 2),
  makeMonster('m6', 'Τρολ', 790, 400, 420, 18, 110, 80, 5),
];
let dungeonMonsters = [
  makeMonster('d1', 'Νυχτερίδα', 250, 160, 200, 13, 80, 50, 6),
  makeMonster('d2', 'Σκοτεινός Ιππότης', 520, 240, 380, 18, 140, 90, 9),
  makeMonster('d3', 'Φάντασμα', 720, 170, 300, 16, 120, 75, 8),
];
let drops = []; let dropSeq = 0; // ground drops {id,x,y,zone,kind,amount,name}
function spawnDrop(x, y, zone, kind, amount, name) {
  const d = { id: 'drop' + (++dropSeq), x, y, zone, kind, amount, name };
  drops.push(d); io.emit('dropSpawn', d);
  setTimeout(() => { drops = drops.filter(q => q.id !== d.id); io.emit('dropRemove', { id: d.id }); }, 120000);
  return d;
}
let boss = makeMonster('BOSS', 'Δράκος', 900, 300, 3000, 30, 600, 500, 10);
let dungeonBoss = makeMonster('DBOSS', 'Άρχοντας του Σκότους', 850, 250, 4000, 36, 900, 800, 15);

const SHOP = { potion: 30, sword: 100, pet: 300, mount: 400, armor1: 80, armor2: 200, armor3: 500, scroll: 150 };
const BASE_DMG = { Fighter: 20, Mage: 30, Archer: 18 };
const RANGE = { Fighter: 60, Mage: 150, Archer: 180 };

function publicPlayer(p) {
  return { id: p.id, name: p.name, class: p.class, race: raceOf(p.race), x: p.x, y: p.y, hp: p.hp, maxHp: p.maxHp,
    level: p.level, xp: p.xp, xpNext: xpForLevel(p.level), sp: p.sp || 0,
    mp: Math.round(p.mp ?? maxMpFor(p.level)), maxMp: maxMpFor(p.level), gold: p.gold, guild: p.guild, color: p.color,
    weapon: p.weapon, armor: p.armor, pet: p.pet, mount: p.mount, mounted: p.mounted,
    potions: p.potions, zone: p.zone, quest: p.quest, questKills: p.questKills,
    enchant: p.enchant || 0, scrolls: p.scrolls || 0, party: p.party || null,
    karma: p.karma || 0, pkCount: p.pkCount || 0,
    pvpFlag: Math.max(0, Math.ceil(((p.pvpFlagUntil || 0) - Date.now()) / 1000)) };
}
function broadcastPlayers() { io.emit('updatePlayers', Object.values(players).map(publicPlayer)); }
function broadcastMonsters() {
  io.emit('updateMonsters', monsters);
  io.emit('updateDungeon', dungeonMonsters);
  io.emit('bossUpdate', boss);
  io.emit('dungeonBossUpdate', dungeonBoss);
  io.emit('castleUpdate', castle);
}
function levelCheck(p) {
  while (p.xp >= xpForLevel(p.level)) {
    p.xp -= xpForLevel(p.level); p.level++; p.sp = (p.sp || 0) + 10;
    p.maxHp += 50; p.hp = p.maxHp; p.mp = maxMpFor(p.level); // Unity: +50 HP, +30 MP, full refill
    io.to(p.id).emit('levelUp', { level: p.level, sp: p.sp, xp: p.xp, xpNext: xpForLevel(p.level) });
    io.emit('chat', { name: 'Σύστημα', msg: '⭐ ' + p.name + ' έφτασε επίπεδο ' + p.level + '! (+10 SP)' });
  }
}
function giveXp(socket, p, amount) {
  if (p.party && parties[p.party] && parties[p.party].length > 1) {
    const members = parties[p.party].map(id => players[id])
      .filter(m => m && m.zone === p.zone && Math.hypot(m.x - p.x, m.y - p.y) < 600);
    if (members.length > 1) {
      const share = Math.floor(amount / members.length) + Math.floor(amount * 0.2);
      members.forEach(m => { m.xp += share; io.to(m.id).emit('xpGain', { amount: share }); levelCheck(m); });
      return share;
    }
  }
  p.xp += amount; io.to(p.id).emit('xpGain', { amount }); levelCheck(p);
  return amount;
}
function gainXp(p, m, socket) { // XP scaled by mob level vs player level; gold stays solo
  const amount = scaledMobXp(p, m);
  const got = giveXp(socket, p, amount);
  p.gold += m.gold;
  return got;
}
function partyMembers(partyId) {
  return (parties[partyId] || []).map(id => players[id]).filter(Boolean)
    .map(m => ({ id: m.id, name: m.name, level: m.level, hp: Math.max(0, Math.round(m.hp)), maxHp: m.maxHp, class: m.class, race: raceOf(m.race) }));
}
function emitPartyUpdate(partyId) {
  if (!partyId || !parties[partyId]) return;
  const members = partyMembers(partyId);
  for (const id of parties[partyId]) io.to(id).emit('partyUpdate', { partyId, members });
}
async function savePlayer(p) {
  try {
    const user = await findUser(p.name) || { name: p.name };
    Object.assign(user, { class: p.class, race: raceOf(p.race), level: p.level, xp: p.xp, gold: p.gold, hp: p.hp,
      maxHp: p.maxHp, mp: Math.round(p.mp ?? maxMpFor(p.level)), weapon: p.weapon, armor: p.armor, pet: p.pet,
      mount: p.mount, enchant: p.enchant || 0, scrolls: p.scrolls || 0, sp: p.sp || 0,
      karma: p.karma || 0, pkCount: p.pkCount || 0,
      potions: p.potions, guild: p.guild, quest: p.quest, questKills: p.questKills,
      x: p.x, y: p.y, color: p.color });
    await saveUser(user);
  } catch (e) { console.error('savePlayer error:', e.message); }
}
function hurtPlayer(p, dmg) {
  const reduced = Math.max(1, Math.round(dmg * (1 - Math.min(0.6, (p.armor || 0) * 0.08))));
  p.hp -= reduced;
  if (p.hp <= 0) { // death -> respawn in safe city
    p.hp = p.maxHp; p.x = 150; p.y = 250; p.zone = 'world'; p.gold = Math.max(0, p.gold - 10);
    io.to(p.id).emit('chat', { name: 'Σύστημα', msg: 'Πέθανες! Ξαναγεννήθηκες στην πόλη (-10 χρυσά).' });
    return true; // died (for PvP PK check)
  }
  return false;
}
const isWhiteName = (q) => !(q.karma > 0) && !((q.pvpFlagUntil || 0) > Date.now());

// ---------- Socket ----------
io.on('connection', (socket) => {
  socket.emit('init', { monsters, dungeonMonsters, boss, dungeonBoss, castle, gameTime, weather, drops,
    players: Object.values(players).map(publicPlayer) });

  socket.on('join', async (data) => {
    try {
      data = data || {};
      const name = clean(data.name, 16);
      const password = String(data.password || '').slice(0, 64);
      const cls = CLASSES.includes(data.class) ? data.class : 'Fighter';
      const race = raceOf(data.race);
      const color = COLORS.includes(data.color) ? data.color : COLORS[0];
      if (!name || name.length < 2) return socket.emit('loginError', 'Βάλε όνομα (τουλάχιστον 2 γράμματα).');
      if (!password || password.length < 3) return socket.emit('loginError', 'Βάλε κωδικό (τουλάχιστον 3 χαρακτήρες).');
      if (Object.values(players).some(p => p.name.toLowerCase() === name.toLowerCase()))
        return socket.emit('loginError', 'Αυτός ο παίκτης είναι ήδη online.');

      let user = await findUser(name);
      if (user) {
        if (user.password !== hash(password)) return socket.emit('loginError', 'Λάθος κωδικός.');
      } else {
        const startHp = 200 + RACES[race].hp;
        user = { name, password: hash(password), class: cls, race, level: 1, xp: 0, sp: 0, gold: 100,
          hp: startHp, maxHp: startHp, mp: 100, weapon: 0, armor: 0, pet: false, mount: false, enchant: 0, scrolls: 1, potions: 3,
          guild: null, quest: 0, questKills: 0, x: 150, y: 250, color, karma: 0, pkCount: 0 };
        await saveUser(user);
      }
      const p = { id: socket.id, name: user.name, class: user.class || cls, race: raceOf(user.race || race), color: user.color || color,
        x: clamp(user.x ?? 150, 20, 980), y: clamp(user.y ?? 250, 20, 480),
        hp: user.hp > 0 ? user.hp : (user.maxHp || 200), maxHp: user.maxHp || 200,
        mp: clamp(user.mp ?? maxMpFor(user.level || 1), 0, maxMpFor(user.level || 1)),
        level: user.level || 1, xp: user.xp || 0, sp: user.sp || 0, gold: user.gold ?? 100,
        weapon: user.weapon || 0, armor: user.armor || 0, pet: !!user.pet, mount: !!user.mount,
        mounted: false, potions: user.potions ?? 3, guild: user.guild || null,
        quest: user.quest || 0, questKills: user.questKills || 0, zone: 'world',
        enchant: user.enchant || 0, scrolls: user.scrolls ?? 0, party: null, lastMove: Date.now(),
        karma: user.karma || 0, pkCount: user.pkCount || 0, pvpFlagUntil: 0,
        nextPowerStrike: 0, nextBattleHeal: 0 };
      players[socket.id] = p;
      socket.emit('loginOk', publicPlayer(p));
      socket.broadcast.emit('newPlayer', publicPlayer(p));
      broadcastPlayers(); broadcastMonsters();
      io.emit('chat', { name: 'Σύστημα', msg: p.name + ' μπήκε στο παιχνίδι!' });
    } catch (e) { console.error('join error:', e); socket.emit('loginError', 'Σφάλμα server. Δοκίμασε ξανά.'); }
  });

  socket.on('move', (data) => {
    const p = players[socket.id]; if (!p || !data) return;
    const nx = clamp(data.x, 20, 980), ny = clamp(data.y, 20, 480);
    // Server-authoritative speed limit (anti-teleport hack)
    const now = Date.now(), dt = Math.max(16, now - p.lastMove) / 1000;
    const maxStep = (p.mounted ? 380 : 200) * RACES[raceOf(p.race)].speed * dt + 12;
    const d = Math.hypot(nx - p.x, ny - p.y);
    if (d > maxStep && d > 0) { p.x += (nx - p.x) / d * maxStep; p.y += (ny - p.y) / d * maxStep; }
    else { p.x = nx; p.y = ny; }
    p.lastMove = now;
    socket.broadcast.emit('playerMoved', { id: p.id, x: p.x, y: p.y, zone: p.zone });
  });

  socket.on('chat', (data) => {
    const p = players[socket.id]; if (!p) return;
    let msg = clean(typeof data === 'string' ? data : (data && data.msg), 200);
    if (!msg) return;
    if (msg.startsWith('/g ')) {
      if (!p.guild) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν είσαι σε guild.' });
      const text = msg.slice(3).trim(); if (!text) return;
      for (const q of Object.values(players)) if (q.guild === p.guild)
        io.to(q.id).emit('chat', { name: '[Guild] ' + p.name, msg: text });
      return;
    }
    io.emit('chat', { name: p.name, msg });
  });

  socket.on('createGuild', (data) => {
    const p = players[socket.id]; if (!p) return;
    const gname = clean(typeof data === 'string' ? data : (data && data.name), 20);
    if (!gname) return socket.emit('chat', { name: 'Σύστημα', msg: 'Βάλε όνομα guild.' });
    if (guilds[gname]) return socket.emit('chat', { name: 'Σύστημα', msg: 'Υπάρχει ήδη αυτό το guild.' });
    if (p.gold < 200) return socket.emit('chat', { name: 'Σύστημα', msg: 'Χρειάζεσαι 200 χρυσά για guild.' });
    p.gold -= 200; p.guild = gname;
    guilds[gname] = { name: gname, leader: p.name, members: [p.name] };
    io.emit('chat', { name: 'Σύστημα', msg: 'Νέο guild: ' + gname + ' (αρχηγός ' + p.name + ')' });
    broadcastPlayers();
  });
  socket.on('joinGuild', (data) => {
    const p = players[socket.id]; if (!p) return;
    const gname = clean(typeof data === 'string' ? data : (data && data.name), 20);
    if (!guilds[gname]) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν υπάρχει αυτό το guild.' });
    p.guild = gname;
    if (!guilds[gname].members.includes(p.name)) guilds[gname].members.push(p.name);
    broadcastPlayers();
  });
  socket.on('leaveGuild', () => {
    const p = players[socket.id]; if (!p) return;
    if (p.guild && guilds[p.guild]) guilds[p.guild].members = guilds[p.guild].members.filter(m => m !== p.name);
    p.guild = null; broadcastPlayers();
  });

  socket.on('getRanking', async () => {
    const top = await topUsers(10);
    const online = Object.values(players).map(p => ({ name: p.name, level: p.level, gold: p.gold, class: p.class }));
    const merged = [...top.map(u => ({ name: u.name, level: u.level, gold: u.gold, class: u.class })), ...online]
      .filter((v, i, a) => a.findIndex(x => x.name === v.name) === i)
      .sort((a, b) => (b.level - a.level) || (b.gold - a.gold)).slice(0, 10);
    socket.emit('ranking', merged);
  });

  socket.on('changePassword', async (data) => {
    const p = players[socket.id]; if (!p) return;
    const np = String((data && (data.newPassword || data.password)) || '').slice(0, 64);
    if (np.length < 3) return socket.emit('chat', { name: 'Σύστημα', msg: 'Νέος κωδικός: τουλάχιστον 3 χαρακτήρες.' });
    const user = await findUser(p.name); if (!user) return;
    user.password = hash(np); await saveUser(user);
    socket.emit('passwordChanged', true);
  });

  // Damage is computed/clamped SERVER-side; client dmg is never trusted.
  function serverDmg(p, skill) {
    let dmg = (BASE_DMG[p.class] || 20) + RACES[raceOf(p.race)].dmg + (p.weapon || 0) * 5 + (p.enchant || 0) * 5 + p.level * 2;
    if (skill === 2) dmg = dmg * 2 + 15; // Power Strike (Unity F1): ~2.5x
    return clamp(Math.round(dmg * (0.9 + Math.random() * 0.2)), 1, 500);
  }

  // Server-authoritative MP: returns true if the skill may fire.
  function spendMp(p, cost, cdKey, cdMs, label) {
    const now = Date.now();
    if (now < (p[cdKey] || 0)) return false;
    if ((p.mp ?? maxMpFor(p.level)) < cost) {
      socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν έχεις αρκετό MP για ' + label + ' (' + cost + ' MP)!' });
      broadcastPlayers(); return false;
    }
    p.mp -= cost; p[cdKey] = now + cdMs; return true;
  }

  socket.on('attackPlayer', (data) => {
    const p = players[socket.id]; if (!p || !data) return;
    const target = Object.values(players).find(q => q.id === data.targetId || q.name === clean(data.targetName, 16));
    if (!target || target.id === p.id) return;
    if (p.party && p.party === target.party)
      return socket.emit('chat', { name: 'SYSTEM', msg: 'Party mate!' });
    if (p.zone === 'world' && (p.x < 300 || target.x < 300))
      return socket.emit('chat', { name: 'Σύστημα', msg: 'Ασφαλής ζώνη πόλης: όχι PvP εδώ!' });
    if (dist(p, target) > (RANGE[p.class] || 60) + 20) return;
    if (data.skill === 2 && !spendMp(p, SKILL_MP.powerStrike, 'nextPowerStrike', 3000, 'Power Strike')) return;
    // PvP/PK (Unity final): hit a white-name player -> purple flag 30s;
    // kill an innocent -> PK +1, Karma +120, red name.
    const victimWhite = isWhiteName(target);
    if (victimWhite) p.pvpFlagUntil = Date.now() + 30000;
    const died = hurtPlayer(target, serverDmg(p, data.skill));
    if (died && victimWhite) {
      p.pkCount = (p.pkCount || 0) + 1;
      p.karma = (p.karma || 0) + 120;
      p.pvpFlagUntil = 0;
      io.emit('chat', { name: 'Σύστημα', msg: '🔴 PK! ' + p.name + ' σκότωσε τον/την ' + target.name + ' (PK ' + p.pkCount + ', Karma ' + p.karma + ')' });
    } else if (died) {
      io.emit('chat', { name: 'Σύστημα', msg: '⚔️ ' + p.name + ' νίκησε τον/την ' + target.name + ' σε PvP!' });
    }
    savePlayer(p); savePlayer(target);
    broadcastPlayers();
  });

  socket.on('attackMonster', (data) => {
    const p = players[socket.id]; if (!p || !data) return;
    const id = String(data.id || data.monsterId || '');
    let m = null, kind = 'normal';
    if (id === 'DBOSS') { m = dungeonBoss; kind = 'dboss'; }
    else if (id === 'BOSS') { m = boss; kind = 'boss'; }
    else if (id === 'CASTLE') { kind = 'castle'; }
    else { m = dungeonMonsters.find(x => x.id === id) || monsters.find(x => x.id === id); if (m && dungeonMonsters.includes(m)) kind = 'dungeon'; }
    const dmg = serverDmg(p, data.skill);
    if (kind === 'castle') {
      if (dist(p, castle) > 220) return;
      if (data.skill === 2 && !spendMp(p, SKILL_MP.powerStrike, 'nextPowerStrike', 3000, 'Power Strike')) return;
      castle.siege = true; castle.hp = Math.max(0, castle.hp - dmg);
      if (castle.hp <= 0) { castle.owner = p.guild || p.name; castle.hp = castle.maxHp; castle.siege = false;
        io.emit('chat', { name: 'Σύστημα', msg: '🏰 Το κάστρο κατακτήθηκε από: ' + castle.owner }); }
      io.emit('castleUpdate', castle); return;
    }
    if (!m || !m.alive) return;
    if (dist(p, m) > (RANGE[p.class] || 60) + 30) return;
    if (data.skill === 2 && !spendMp(p, SKILL_MP.powerStrike, 'nextPowerStrike', 3000, 'Power Strike')) return;
    m.hp -= dmg;
    if (m.hp <= 0) {
      m.alive = false; const xpGot = gainXp(p, m, socket);
      if ((p.karma || 0) > 0) { p.karma = Math.max(0, p.karma - 30); // monster kills burn Karma
        socket.emit('chat', { name: 'Σύστημα', msg: '🕊️ Karma -30 (τώρα ' + p.karma + ')' }); }
      p.questKills++;
      if (p.questKills >= 5) { p.quest++; p.questKills = 0; p.gold += 100;
        socket.emit('chat', { name: 'Σύστημα', msg: '✅ Αποστολή ολοκληρώθηκε! +100 χρυσά.' }); }
      io.emit('chat', { name: 'Σύστημα', msg: p.name + ' σκότωσε: ' + m.name + ' Lv.' + (m.level || 1) + ' (+' + xpGot + ' XP, +' + m.gold + ' χρυσά)' });
      if (kind === 'boss' || kind === 'dboss') {
        spawnDrop(m.x, m.y, p.zone, 'weapon', 1, '🗡️ Dragon Slayer (+1 όπλο)');
        io.emit('chat', { name: 'Σύστημα', msg: '🎁 Έπεσε Dragon Slayer! Πήγαινε πάνω του να το πάρεις!' });
      } else if (Math.random() < 0.18) {
        if (Math.random() < 0.5) spawnDrop(m.x, m.y, p.zone, 'potion', 1, '🧪 Φίλτρο HP');
        else spawnDrop(m.x, m.y, p.zone, 'gold', 50 + Math.floor(Math.random() * 100), '💰 Χρυσά');
      }
      if (kind === 'boss') io.emit('bossDead', { killer: p.name });
      const respawnMs = (kind === 'boss' || kind === 'dboss') ? 120000 : 5000; // Unity respawn 5s (boss slower)
      setTimeout(() => { m.hp = m.maxHp; m.alive = true; if (kind === 'boss') io.emit('bossSpawn', boss); broadcastMonsters(); }, respawnMs);
    }
    broadcastMonsters(); broadcastPlayers();
  });

  socket.on('pickupDrop', (data) => {
    const p = players[socket.id]; if (!p || !data) return;
    const d = drops.find(q => q.id === String(data.id || ''));
    if (!d || d.zone !== p.zone || dist(p, d) > 70) return;
    drops = drops.filter(q => q.id !== d.id);
    io.emit('dropRemove', { id: d.id });
    if (d.kind === 'weapon') { p.weapon = (p.weapon || 0) + d.amount; }
    else if (d.kind === 'potion') { p.potions += d.amount; }
    else if (d.kind === 'gold') { p.gold += d.amount; }
    socket.emit('chat', { name: 'Σύστημα', msg: '🎁 Πήρες: ' + d.name + (d.kind === 'gold' ? ' +' + d.amount : '') });
    savePlayer(p); broadcastPlayers();
  });

  socket.on('heal', () => { // Battle Heal (Unity F2): 25 MP, +80 HP
    const p = players[socket.id]; if (!p) return;
    if (p.hp >= p.maxHp) return socket.emit('chat', { name: 'Σύστημα', msg: 'Η ζωή σου είναι γεμάτη!' });
    if (!spendMp(p, SKILL_MP.battleHeal, 'nextBattleHeal', 4000, 'Battle Heal')) return;
    p.hp = Math.min(p.maxHp, p.hp + Math.round(80 * RACES[raceOf(p.race)].heal));
    socket.emit('chat', { name: 'Σύστημα', msg: '💚 Battle Heal! +80 HP (-25 MP)' });
    broadcastPlayers();
  });
  socket.on('usePotion', () => {
    const p = players[socket.id]; if (!p) return;
    if (p.potions <= 0) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν έχεις φίλτρα! Αγόρασε από το μαγαζί (E).' });
    p.potions--; p.hp = Math.min(p.maxHp, p.hp + 100); broadcastPlayers();
  });
  socket.on('toggleMount', () => {
    const p = players[socket.id]; if (!p) return;
    if (!p.mount) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν έχεις άλογο. Αγόρασέ το 400 χρυσά.' });
    p.mounted = !p.mounted; broadcastPlayers();
  });
  socket.on('teleport', (data) => {
    const p = players[socket.id]; if (!p) return;
    const where = typeof data === 'string' ? data : (data && data.where);
    if (where === 'boss') { p.zone = 'world'; p.x = 820; p.y = 300; }
    else { p.zone = 'world'; p.x = 150; p.y = 250; }
    broadcastPlayers();
  });
  socket.on('enterDungeon', () => {
    const p = players[socket.id]; if (!p) return;
    if (p.zone === 'dungeon') { p.zone = 'world'; p.x = 500; p.y = 420; }
    else {
      if (Math.hypot(p.x - 500, p.y - 450) > 90)
        return socket.emit('chat', { name: 'Σύστημα', msg: 'Πήγαινε στην πόρτα του dungeon (κάτω στη μέση) και πάτα F.' });
      if (p.level < 3) return socket.emit('chat', { name: 'Σύστημα', msg: 'Dungeon: χρειάζεσαι επίπεδο 3+.' });
      p.zone = 'dungeon'; p.x = 120; p.y = 250;
    }
    broadcastPlayers();
  });
  socket.on('buy', (data) => {
    const p = players[socket.id]; if (!p) return;
    const item = String((data && (data.item || data)) || '');
    const price = SHOP[item];
    if (!price) return;
    if (p.gold < price) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν έχεις αρκετά χρυσά (' + price + ').' });
    p.gold -= price;
    if (item === 'scroll') p.scrolls = (p.scrolls || 0) + 1;
    else if (item === 'potion') p.potions++;
    else if (item === 'sword') p.weapon++;
    else if (item === 'pet') p.pet = true;
    else if (item === 'mount') p.mount = true;
    else if (item.startsWith('armor')) p.armor = Math.max(p.armor, +item.slice(5));
    socket.emit('chat', { name: 'Μαγαζί', msg: 'Αγόρασες: ' + item + ' (-' + price + ' χρυσά)' });
    broadcastPlayers();
  });

  // ---------- Party system ----------
  socket.on('partyInvite', (data) => {
    const p = players[socket.id]; if (!p) return;
    const targetName = clean(typeof data === 'string' ? data : (data && (data.targetName || data.name)), 16);
    const target = Object.values(players).find(q => q.name.toLowerCase() === targetName.toLowerCase());
    if (!target) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν βρέθηκε online παίκτης: ' + targetName });
    if (target.id === p.id) return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν μπορείς να καλέσεις τον εαυτό σου!' });
    if (p.party && p.party === target.party)
      return socket.emit('chat', { name: 'Σύστημα', msg: target.name + ' είναι ήδη στο party σου.' });
    if (!p.party) { p.party = socket.id; parties[p.party] = [socket.id]; }
    if (!parties[p.party]) parties[p.party] = [socket.id];
    io.to(target.id).emit('partyInvited', { from: p.name, partyId: p.party });
    socket.emit('chat', { name: 'Σύστημα', msg: '📩 Έστειλες πρόσκληση party στον/στην ' + target.name + '.' });
    emitPartyUpdate(p.party); broadcastPlayers();
  });
  socket.on('partyAccept', (data) => {
    const p = players[socket.id]; if (!p) return;
    const partyId = String((data && (data.partyId || data)) || '');
    if (!parties[partyId] || !parties[partyId].length)
      return socket.emit('chat', { name: 'Σύστημα', msg: 'Το party δεν υπάρχει πια.' });
    if (p.party && parties[p.party]) { // leave old party first
      const old = p.party;
      parties[old] = parties[old].filter(id => id !== socket.id);
      if (!parties[old].length) delete parties[old]; else emitPartyUpdate(old);
    }
    p.party = partyId;
    if (!parties[partyId].includes(socket.id)) parties[partyId].push(socket.id);
    for (const id of parties[partyId]) io.to(id).emit('chat', { name: 'Σύστημα', msg: '👥 ' + p.name + ' μπήκε στο party!' });
    emitPartyUpdate(partyId); broadcastPlayers();
  });
  socket.on('partyLeave', () => {
    const p = players[socket.id]; if (!p || !p.party) return;
    const partyId = p.party; p.party = null;
    if (parties[partyId]) {
      parties[partyId] = parties[partyId].filter(id => id !== socket.id);
      for (const id of parties[partyId]) io.to(id).emit('chat', { name: 'Σύστημα', msg: '👥 ' + p.name + ' έφυγε από το party.' });
      if (!parties[partyId].length) delete parties[partyId]; else emitPartyUpdate(partyId);
    }
    socket.emit('partyUpdate', { partyId: null, members: [] });
    socket.emit('chat', { name: 'Σύστημα', msg: 'Έφυγες από το party.' });
    broadcastPlayers();
  });
  // ---------- Enchant weapon ----------
  socket.on('enchant', async () => {
    const p = players[socket.id]; if (!p) return;
    if ((p.scrolls || 0) <= 0)
      return socket.emit('chat', { name: 'Σύστημα', msg: 'Δεν έχεις Enchant Scroll! Αγόρασέ το 150 χρυσά από το μαγαζί.' });
    if ((p.enchant || 0) >= 15)
      return socket.emit('chat', { name: 'Σύστημα', msg: 'Το όπλο είναι ήδη +15 (μέγιστο)!' });
    p.scrolls--;
    const cur = p.enchant || 0;
    const chance = cur < 4 ? 1 : ({ 4: 0.8, 5: 0.7, 6: 0.6, 7: 0.5, 8: 0.4, 9: 0.3 }[cur] ?? 0.2);
    const success = Math.random() < chance;
    if (success) p.enchant = cur + 1;
    else p.enchant = Math.max(0, cur - 1); // fail: -1, weapon never breaks
    socket.emit('enchantResult', { success, enchant: p.enchant, scrolls: p.scrolls });
    socket.emit('chat', { name: 'Enchant', msg: success
      ? '✨ Επιτυχία! Το όπλο έγινε +' + p.enchant
      : '💥 Απέτυχε… Το όπλο έπεσε στο +' + p.enchant });
    if (success && p.enchant >= 7)
      io.emit('chat', { name: 'Σύστημα', msg: '🔥 ' + p.name + ' έκανε το όπλο του +' + p.enchant + '!' });
    await savePlayer(p);
    broadcastPlayers();
  });

  socket.on('disconnect', async () => {
    const p = players[socket.id]; if (!p) return;
    if (p.party && parties[p.party]) {
      const partyId = p.party;
      parties[partyId] = parties[partyId].filter(id => id !== socket.id);
      if (!parties[partyId].length) delete parties[partyId]; else emitPartyUpdate(partyId);
    }
    delete players[socket.id];
    await savePlayer(p);
    io.emit('playerLeft', socket.id);
    broadcastPlayers();
  });
});

// ---------- World tick: time, weather, monster AI, combat ----------
setInterval(() => {
  gameTime = (gameTime + 1) % 24;
  if (Math.random() < 0.25) weather = ['clear', 'clear', 'rain', 'storm'][Math.floor(Math.random() * 4)];
  io.emit('timeUpdate', { gameTime, weather });
}, 60000);

setInterval(() => { // 1s combat tick
  const all = Object.values(players);
  for (const p of all) p.mp = Math.min(maxMpFor(p.level), (p.mp ?? maxMpFor(p.level)) + 2.5); // MP regen 5/2s
  const fight = (m, zone) => {
    if (!m.alive) return;
    let nearest = null, nd = 1e9;
    for (const p of all) { if (p.zone !== zone) continue; const d = dist(p, m); if (d < nd) { nd = d; nearest = p; } }
    if (nearest && nd < 260) { // chase
      const sp = nd > 46 ? 26 : 0;
      if (sp) { m.x += (nearest.x - m.x) / nd * sp; m.y += (nearest.y - m.y) / nd * sp; }
      m.x = clamp(m.x, 20, 980); m.y = clamp(m.y, 20, 480);
      if (nd <= 52) hurtPlayer(nearest, m.dmg);
      if (nearest.pet && nd < 120) m.hp -= 6; // pet wolf helps
      if (m.hp <= 0 && m.alive) { m.alive = false; const ms = (m.id === 'BOSS' || m.id === 'DBOSS') ? 120000 : 5000; setTimeout(() => { m.hp = m.maxHp; m.alive = true; broadcastMonsters(); }, ms); }
    } else { // wander home
      m.x += (m.tx - m.x) * 0.05; m.y += (m.ty - m.y) * 0.05;
    }
  };
  monsters.forEach(m => fight(m, 'world'));
  dungeonMonsters.forEach(m => fight(m, 'dungeon'));
  fight(boss, 'world'); fight(dungeonBoss, 'dungeon');
  if (all.length) { broadcastMonsters(); broadcastPlayers(); for (const pid of Object.keys(parties)) emitPartyUpdate(pid); }
}, 1000);

connectDB().then(() => {
  server.listen(PORT, () => console.log('🎮 Aetheria server: http://localhost:' + PORT + (db ? ' (MongoDB)' : ' (in-memory)')));
});
