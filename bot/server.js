'use strict';

function safeInventoryItems(bot) {
  try { return bot && bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []; }
  catch { return []; }
}

/*
  Zexzo Bot — panel web multi-user untuk bot Minecraft (mineflayer)
  Jalankan:  node server.js   lalu buka http://localhost:20586
  Data:      ./data/db.json
*/
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { spawnSync } = require('child_process');

// ================= CONFIG =================
const CONFIG = {
  port: 20853,
  host: 'alwination.id',          // server Minecraft tujuan (tanpa port)
  maxBotsPerUser: 3,              // admin tidak dibatasi
  maxRunning: 30,                 // batas bot yang jalan bersamaan
  openRegister: true,             // false = tutup pendaftaran (user pertama tetap jadi admin)
  loginDelayMs: 3000,             // jeda setelah masuk sebelum /login
  commandGapMs: 2500,             // jeda antar perintah
  defaultCommands: ['/move tycoon'],
  survivalCommand: '', // kosong: jangan kirim command world yang mungkin tidak tersedia
  survivalSwitchDelayMs: 7000,       // tunggu pindah dunia sebelum autopilot mulai
};
// ==========================================

const PORT = Number(process.env.PORT) || Number(process.env.SERVER_PORT) || CONFIG.port;
const sleep = ms => new Promise(r => setTimeout(r, ms));

if (__dirname.startsWith('/storage')) {
  console.log('[!] Jalankan dari folder home Termux (misal ~/botmc), bukan dari /storage. npm tidak bisa install di sana.');
}

/* ---------- mineflayer (dipasang otomatis kalau belum ada) ---------- */
function depsOk() {
  try { require('mineflayer'); require('mineflayer-pathfinder'); require('vec3'); return true; } catch { return false; }
}
function loadMineflayer() {
  if (!depsOk() && !process.env.ZEX_SKIP_INSTALL) {
    console.log('[*] Memasang mineflayer dan pathfinder, tunggu sebentar...');
    const pj = path.join(__dirname, 'package.json');
    if (!fs.existsSync(pj)) fs.writeFileSync(pj, JSON.stringify({ name: 'zexzo-bot', private: true }, null, 2));
    spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
      ['install', 'mineflayer', 'mineflayer-pathfinder', 'vec3', '--no-audit', '--no-fund', '--loglevel=error', '--prefix', __dirname],
      { cwd: __dirname, stdio: 'inherit', env: { ...process.env, npm_config_cache: path.join(__dirname, '.npm-cache'), TMPDIR: path.join(__dirname, '.tmp') } });
  }
  try { return require('mineflayer'); } catch {
    console.log('[!] mineflayer gagal dipasang. Jalankan manual: npm install mineflayer mineflayer-pathfinder vec3');
    return null;
  }
}
const mineflayer = loadMineflayer();
let pf = null, createSurvival = null;
const { createAutoEat } = require('./autoeat');
const { createHuman } = require('./human');
try { pf = require('mineflayer-pathfinder'); createSurvival = require('./survival').createSurvival; }
catch (e) { console.log('[!] Fitur survival tidak aktif:', e.message); }

/* ---------- database JSON ---------- */
const DATA_DIR = path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
fs.mkdirSync(DATA_DIR, { recursive: true });

let db = { users: {}, bots: {} };
try { db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8')); } catch {}
db.users = db.users || {};
db.bots = db.bots || {};

let saveTimer = null;
function saveNow() {
  clearTimeout(saveTimer);
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 150);
}

/* ---------- user, sesi, pembatas percobaan ---------- */
const ukey = u => u.name.toLowerCase();
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 64).toString('hex');

function newUser(name, pw, role) {
  const salt = crypto.randomBytes(16).toString('hex');
  return { name, salt, hash: hashPw(pw, salt), role, created: Date.now() };
}
function checkPw(user, pw) {
  const a = Buffer.from(hashPw(pw, user.salt), 'hex');
  const b = Buffer.from(user.hash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

const sessions = new Map(); // sid -> { user, exp }
function createSession(key) {
  const sid = crypto.randomBytes(24).toString('hex');
  sessions.set(sid, { user: key, exp: Date.now() + 7 * 864e5 });
  return sid;
}
function getSession(req) {
  const m = /(?:^|;\s*)sid=([a-f0-9]{48})/.exec(req.headers.cookie || '');
  if (!m) return null;
  const s = sessions.get(m[1]);
  if (!s || s.exp < Date.now()) { sessions.delete(m[1]); return null; }
  const user = db.users[s.user];
  return user ? { sid: m[1], user } : null;
}
function killSessions(key) {
  for (const [sid, s] of sessions) if (s.user === key) sessions.delete(sid);
}
const cookie = sid => `sid=${sid}; HttpOnly; SameSite=Strict; Path=/; Max-Age=604800`;

function limiter(max, windowMs) {
  const m = new Map();
  return {
    blocked(k) { const a = m.get(k); return !!a && Date.now() - a.t < windowMs && a.n >= max; },
    hit(k) { const a = m.get(k); if (!a || Date.now() - a.t >= windowMs) m.set(k, { n: 1, t: Date.now() }); else a.n++; },
    reset(k) { m.delete(k); },
  };
}
const loginLimit = limiter(8, 10 * 60 * 1000);
const regLimit = limiter(5, 60 * 60 * 1000);

/* ---------- manajer bot ---------- */
const runtime = new Map(); // id -> state yang tidak disimpan ke disk
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew', 'chorus_fruit']);

function getRt(id) {
  let rt = runtime.get(id);
  if (!rt) {
    rt = { status: 'offline', log: [], seq: 0, retries: 0, seqToken: 0, bot: null, aiBusy: false, aiLastAt: 0, aiScanTimer: null, aiInvScanTimer: null, aiScanCount: 0, aiInvScanCount: 0 };
    runtime.set(id, rt);
  }
  return rt;
}
function addLog(rt, kind, text, actions = []) {
  rt.seq++;
  rt.log.push({ i: rt.seq, t: Date.now(), k: kind, m: String(text).slice(0, 400), a: Array.isArray(actions) ? actions.slice(0, 6) : [] });
  if (rt.log.length > 200) rt.log.shift();
}
function runningCount() {
  let n = 0;
  for (const rt of runtime.values()) if (rt.status === 'online' || rt.status === 'connecting' || rt.status === 'reconnecting') n++;
  return n;
}
const maskCmd = s => s.replace(/^(\/(?:login|log|l|register|reg)\s+).*/i, '$1••••••');

function flat(x) {
  if (x == null) return '';
  if (typeof x === 'string') {
    try { return flat(JSON.parse(x)); } catch { return x.replace(/§./g, ''); }
  }
  if (Array.isArray(x)) return x.map(flat).join('');
  if (typeof x === 'object') {
    let s = typeof x.text === 'string' ? x.text : '';
    if (!s && typeof x.translate === 'string') s = x.translate;
    for (const e of x.extra || []) s += flat(e);
    s = s.replace(/§./g, '');
    return s || JSON.stringify(x).slice(0, 200);
  }
  return String(x);
}

function stopTimers(rt) {
  if (rt.ae) { try { rt.ae.destroy(); } catch {} rt.ae = null; }
  clearInterval(rt.eatTimer);
  clearTimeout(rt.afkTimer);
  clearTimeout(rt.connTimer);
  clearInterval(rt.playTimer);
  clearTimeout(rt.aiTimer);
  clearTimeout(rt.aiScanTimer);
  clearTimeout(rt.aiInvScanTimer);
  clearTimeout(rt.aiCycleTimer);
  clearTimeout(rt.aiRestTimer);
}

// total waktu main: dihitung dari lamanya bot online lewat panel ini
function accrue(id) {
  const acc = db.bots[id], rt = runtime.get(id);
  if (!acc || !rt || !rt.lastTick) return;
  const now = Date.now();
  if (rt.status === 'online') acc.playMs = (acc.playMs || 0) + (now - rt.lastTick);
  rt.lastTick = now;
}

function scheduleRetry(id) {
  const rt = getRt(id);
  rt.retries++;
  const wait = Math.min(60000, 5000 * 2 ** Math.min(rt.retries - 1, 4));
  addLog(rt, 'sys', `Mencoba lagi dalam ${Math.round(wait / 1000)} detik`);
  clearTimeout(rt.retryTimer);
  rt.retryTimer = setTimeout(() => connect(id), wait);
}

async function runSequence(id, withLogin) {
  const acc = db.bots[id], rt = getRt(id), bot = rt.bot;
  if (!acc || !bot) return;
  const token = ++rt.seqToken;
  const list = [];
  if (withLogin) list.push({ text: `/login ${acc.mcPass}`, show: '/login ••••••' });
  for (const c of acc.commands) list.push({ text: c, show: c });
  if (withLogin) await sleep(CONFIG.loginDelayMs);
  for (const item of list) {
    if (rt.bot !== bot || rt.seqToken !== token) return;
    try { bot.chat(item.text); addLog(rt, 'cmd', '> ' + item.show); }
    catch (e) { addLog(rt, 'err', e.message); }
    await sleep(CONFIG.commandGapMs);
  }
}

// Auto eat sekarang ditangani autoeat.js (dibuat saat bot spawn, lihat connect()).
// Makan berulang sampai penuh setiap kali bar lapar berkurang, dengan timeout agar tidak macet.

// Ringkasan inventory akurat: stack digabung per item + tangan, armor, offhand, slot kosong.
function inventorySummary(bot) {
  const merged = new Map();
  for (const i of safeInventoryItems(bot)) merged.set(i.name, (merged.get(i.name) || 0) + i.count);
  const slots = (bot && bot.inventory && bot.inventory.slots) || [];
  const nm = i => (i ? i.name : '-');
  const used = slots.slice(9, 45).filter(Boolean).length;
  return {
    merged,
    list: [...merged.entries()].sort((a, b) => b[1] - a[1]).map(([n, c]) => `${n} x${c}`).join(', ') || 'kosong',
    held: bot && bot.heldItem ? bot.heldItem.name : '-',
    armor: [5, 6, 7, 8].map(n => nm(slots[n])).join('/'),
    offhand: nm(slots[45]),
    free: 36 - used,
  };
}

// Scan blok sekitar: jumlah SEBENARNYA (sampai 200) + blok terdekat (jarak, arah mata angin, selisih tinggi).
function scanNearbyBlocks(bot) {
  const logs = (bot.registry.blocksArray || []).filter(b => /_log$/.test(b.name) && !b.name.startsWith('stripped_')).map(b => b.name);
  const labels = {
    Kayu: logs,
    Batu: ['stone', 'cobblestone', 'deepslate'],
    'Batu bara': ['coal_ore', 'deepslate_coal_ore'],
    Besi: ['iron_ore', 'deepslate_iron_ore'],
    Berlian: ['diamond_ore', 'deepslate_diamond_ore'],
    Lava: ['lava'],
  };
  const me = bot.entity && bot.entity.position;
  const compass = (dx, dz) => { const a = Math.atan2(dz, dx) * 180 / Math.PI; return ['T', 'TG', 'S', 'BD', 'B', 'BL', 'U', 'TL'][Math.round(((a + 360) % 360) / 45) % 8]; };
  const blocks = {}, detail = {};
  for (const [label, names] of Object.entries(labels)) {
    const ids = names.map(n => bot.registry.blocksByName[n]).filter(Boolean).map(b => b.id);
    if (!ids.length || !me) continue;
    const found = bot.findBlocks({ matching: ids, maxDistance: 24, count: 200 });
    if (!found.length) continue;
    let best = found[0], bd = Infinity;
    for (const f of found) { const d = f.distanceTo(me); if (d < bd) { bd = d; best = f; } }
    const dy = Math.round(best.y - me.y);
    blocks[label] = found.length;
    detail[label] = `${found.length}${found.length >= 200 ? '+' : ''} (terdekat ${Math.round(bd)}m ${compass(best.x - me.x, best.z - me.z)}${dy ? ', y' + (dy > 0 ? '+' : '') + dy : ''})`;
  }
  const mobs = {};
  for (const e of Object.values(bot.entities || {})) {
    if (!e || e === bot.entity || !e.position || !me) continue;
    if (e.position.distanceTo(me) > 24) continue;
    const name = String(e.name || '').toLowerCase();
    if (/cow|pig|sheep|chicken|rabbit|zombie|skeleton|creeper|spider|witch|pillager|drowned|husk/.test(name)) mobs[name] = (mobs[name] || 0) + 1;
  }
  return { blocks, detail, mobs };
}

function aiObservation(bot, rt) {
  const pos = bot.entity && bot.entity.position;
  const allItems = safeInventoryItems(bot);
  const inv = allItems.map(i => `${i.name} x${i.count}`).join(', ') || 'kosong';
  const best = suffix => {
    const tiers = ['netherite','diamond','iron','stone','golden','wooden'];
    const found = allItems.filter(i => i.name.endsWith(suffix));
    found.sort((a,b) => { const ra = tiers.findIndex(t => a.name.startsWith(t+'_')); const rb = tiers.findIndex(t => b.name.startsWith(t+'_')); return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb); });
    return found[0] ? `${found[0].name} x${found[0].count}` : 'tidak ada';
  };
  const nearInfo = (() => { try { return scanNearbyBlocks(bot); } catch { return { blocks: {}, detail: {}, mobs: {} }; } })();
  const near = { kayu: nearInfo.detail.Kayu || 0, batu: nearInfo.detail.Batu || 0, batu_bara: nearInfo.detail['Batu bara'] || 0, besi: nearInfo.detail.Besi || 0, berlian: nearInfo.detail.Berlian || 0 };
  const isum = inventorySummary(bot);
  const hasT = list => allItems.some(i => list.includes(i.name));
  const progress = {
    alat_kayu: hasT(['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']),
    alat_batu: hasT(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']),
    alat_besi: hasT(['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']),
  };
  return {
    hp: Math.round(bot.health || 0), food: Math.round(bot.food || 0),
    position: pos ? [Math.round(pos.x), Math.round(pos.y), Math.round(pos.z)] : null,
    task: rt.sv && rt.sv.state ? rt.sv.state.task : 'idle',
    inventory: isum.list.slice(0, 1500), inventoryCount: isum.merged.size, held: isum.held, armor: isum.armor, progress, tools: { pickaxe: best('_pickaxe'), axe: best('_axe'), sword: best('_sword'), shovel: best('_shovel') }, nearby: near,
    hostileNearby: Object.values(bot.entities || {}).filter(e => e && bot.entity && e !== bot.entity && e.position && e.position.distanceTo(bot.entity.position) < 12 && /zombie|skeleton|creeper|spider|witch|pillager/i.test(e.name || '')).length
  };
}

// Token/kuota AI habis (atau API key ditolak) -> hentikan survival, matikan AI, lalu kirim command home.
function aiOutOfTokens(status, detail) {
  const d = String(detail || '').toLowerCase();
  if (status === 401 || status === 402 || status === 403) return true;
  return status === 429 && /per day|tpd|rpd|daily|quota|billing|exceeded your current/.test(d);
}
async function aiGoHome(id, why) {
  const acc = db.bots[id], rt = getRt(id), bot = rt.bot;
  if (!acc || rt.aiHoming) return;
  rt.aiHoming = true;
  try {
    addLog(rt, 'ai', `Token/kuota AI habis (${why}). Survival dihentikan, bot kembali ke home.`);
    clearTimeout(rt.aiTimer); clearTimeout(rt.aiScanTimer); clearTimeout(rt.aiInvScanTimer); clearTimeout(rt.aiCycleTimer); clearTimeout(rt.aiRestTimer);
    rt.aiResting = false; rt.aiRateFails = 0;
    acc.aiEnabled = false; save();
    if (rt.sv && rt.sv.state.running) rt.sv.stop('token AI habis');
    if (!bot || rt.status !== 'online') return;
    const cmd = String(acc.aiHomeCmd || '').trim();
    if (!/^\/home(\s+\S+)?$/i.test(cmd)) { addLog(rt, 'ai', 'Command home belum diatur di pengaturan AI (contoh: /home rumah). Bot berhenti di tempat.'); return; }
    await sleep(1500);
    const from = bot.entity ? bot.entity.position.clone() : null;
    for (let i = 1; i <= 3 && rt.bot === bot && rt.status === 'online'; i++) {
      try { bot.chat(cmd); addLog(rt, 'cmd', '> ' + cmd); } catch (e) { addLog(rt, 'ai', 'Gagal kirim command home: ' + e.message); return; }
      await sleep(9000); // beri waktu teleport/warmup server
      if (from && bot.entity && bot.entity.position.distanceTo(from) > 5) { addLog(rt, 'ai', 'Bot sudah sampai di home. Nyalakan AI lagi kalau token sudah tersedia.'); return; }
      addLog(rt, 'ai', `Belum berpindah ke home (percobaan ${i}/3).`);
    }
  } finally { rt.aiHoming = false; }
}

// Parser jawaban AI yang tahan banting: buang <think>, ambil JSON, atau selamatkan "action" dari JSON yang terpotong.
function parseAiReply(raw) {
  const t = String(raw || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').replace(/```(?:json)?/gi, '').trim();
  const m = t.match(/\{[\s\S]*\}/);
  if (m) { try { const o = JSON.parse(m[0]); if (o && typeof o === 'object') return o; } catch { /* lanjut */ } }
  const a = t.match(/"action"\s*:\s*"([a-z_]+)"/i);
  if (a) { const r = t.match(/"reason"\s*:\s*"([^"]*)/i); return { action: a[1].toLowerCase(), reason: r ? r[1] : '' }; }
  const w = t.match(/\b(continue|gather_wood|gather_stone|gather_iron|explore|eat|defend)\b/i);
  return w ? { action: w[1].toLowerCase(), reason: '' } : null;
}

// Rencana cadangan kalau Groq membalas kosong / tidak terbaca, supaya bot tetap punya arah.
function localAiPlan(o) {
  if (o.hostileNearby > 0) return { action: 'defend', reason: 'ada musuh dekat' };
  if (o.food <= 8 && /cooked_|bread|apple|carrot|potato/.test(o.inventory)) return { action: 'eat', reason: 'lapar' };
  if (!o.progress.alat_kayu) return { action: 'gather_wood', reason: 'belum punya alat kayu' };
  if (!o.progress.alat_batu) return { action: 'gather_stone', reason: 'belum punya alat batu' };
  if (!o.progress.alat_besi) return { action: 'gather_iron', reason: 'belum punya alat besi' };
  return { action: 'explore', reason: 'alat sudah lengkap, jelajah' };
}

// Parameter agar model "berpikir" tidak menghabiskan token sebelum menjawab JSON.
function aiReasoningParams(model, rt) {
  if (rt.aiNoReasoning) return {};
  if (/qwen3/i.test(model || '')) return { reasoning_effort: 'none' };
  if (/gpt-oss/i.test(model || '')) return { reasoning_effort: 'low' };
  return {};
}

// ---------- tes AI & pencarian model ----------
// Model audio/pengaman tidak bisa dipakai untuk chat (mis. whisper-large-v3).
const NON_CHAT = /whisper|tts|playai|orpheus|guard|safeguard|embed|transcri|moderation/i;
const AI_TEST_MSGS = [
  { role: 'system', content: 'Kamu pengendali bot Minecraft. Balas JSON saja tanpa teks lain.' },
  { role: 'user', content: 'Balas persis dengan JSON ini: {"actions":[{"a":"wait","ms":500}],"note":"tes"}' },
];
function aiJsonOk(text) {
  const t = String(text || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').replace(/```(?:json)?/gi, '');
  const m = t.match(/\{[\s\S]*\}/);
  if (!m) return false;
  try { const o = JSON.parse(m[0]); return !!o && Array.isArray(o.actions); } catch { return false; }
}
function aiErrText(r) {
  if (r.ok) return '';
  if (r.status === 401) return 'API key ditolak (salah / kedaluwarsa)';
  if (r.status === 403) return 'akses ditolak untuk model ini';
  if (r.status === 404) return 'model tidak ditemukan';
  if (r.status === 429) return 'rate limit / jatah habis';
  if (/does not support chat/i.test(r.detail || '')) return 'bukan model chat';
  return String(r.detail || ('HTTP ' + r.status)).replace(/\s+/g, ' ').slice(0, 120);
}
async function groqCall(key, model, messages, opts = {}) {
  const t0 = Date.now(), controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs || 20000);
  try {
    const params = opts.reasoning === false ? {} : aiReasoningParams(model, {});
    const r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { 'Authorization': `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature: 0.2, max_completion_tokens: opts.maxTokens || 120, stream: false, ...params }),
    });
    if (!r.ok) {
      const detail = (await r.text().catch(() => '')).slice(0, 300);
      if (r.status === 400 && /reasoning/i.test(detail) && Object.keys(params).length) return groqCall(key, model, messages, { ...opts, reasoning: false });
      return { ok: false, status: r.status, ms: Date.now() - t0, detail };
    }
    const data = await r.json();
    const text = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
    return { ok: true, status: 200, ms: Date.now() - t0, text };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, detail: e.name === 'AbortError' ? 'timeout' : e.message };
  } finally { clearTimeout(timer); }
}
async function aiListModels(key) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    const r = await fetch('https://api.groq.com/openai/v1/models', { headers: { 'Authorization': `Bearer ${key}` }, signal: controller.signal });
    if (!r.ok) throw new Error(`Groq models API ${r.status}: ${(await r.text().catch(() => '')).slice(0, 160)}`);
    const data = await r.json();
    return (Array.isArray(data.data) ? data.data : []).filter(m => m && m.id && m.active !== false)
      .map(m => ({ id: String(m.id), owned_by: String(m.owned_by || ''), chat: !NON_CHAT.test(String(m.id)) }))
      .sort((a, b) => a.id.localeCompare(b.id));
  } finally { clearTimeout(timer); }
}
// Tes semua model chat (3 sekaligus). Urut: JSON valid & tercepat dulu.
async function aiScanModels(key) {
  const all = await aiListModels(key);
  const ids = all.filter(m => m.chat).map(m => m.id).slice(0, 18);
  const results = [];
  for (let i = 0; i < ids.length; i += 3) {
    await Promise.all(ids.slice(i, i + 3).map(async id => {
      const r = await groqCall(key, id, AI_TEST_MSGS, { timeoutMs: 15000, maxTokens: 90 });
      results.push({ id, ok: r.ok, json: r.ok && aiJsonOk(r.text), ms: r.ms, error: aiErrText(r) });
    }));
  }
  const rank = x => (x.ok && x.json ? 0 : x.ok ? 1 : 2);
  results.sort((a, b) => rank(a) - rank(b) || a.ms - b.ms);
  const best = results.find(x => x.ok && x.json) || results.find(x => x.ok) || null;
  return { results, recommended: best ? best.id : null, total: all.length, hidden: all.length - all.filter(m => m.chat).length };
}
// Model yang tersimpan ternyata tidak bisa dipakai chat: cari penggantinya otomatis (maks 1x per 5 menit).
async function aiFixModel(id) {
  const acc = db.bots[id], rt = getRt(id);
  if (!acc || !acc.aiKey || rt.aiFixing || Date.now() - (rt.aiFixAt || 0) < 300000) return;
  rt.aiFixing = true; rt.aiFixAt = Date.now();
  try {
    addLog(rt, 'ai', `Model "${acc.aiModel}" tidak bisa dipakai untuk chat. Mencari model pengganti...`);
    const sc = await aiScanModels(acc.aiKey);
    if (!sc.recommended) { addLog(rt, 'ai', 'Tidak ada model chat yang berfungsi. Cek API key / jatah Groq di pengaturan AI (tombol Tes AI).'); return; }
    const pick = sc.results.find(x => x.id === sc.recommended);
    acc.aiModel = sc.recommended; save(); rt.aiNoReasoning = false;
    addLog(rt, 'ai', `Model diganti otomatis ke ${sc.recommended} (${pick.ms} ms${pick.json ? ', JSON valid' : ''}).`);
  } catch (e) { addLog(rt, 'ai', `Pencarian model gagal: ${e.message}`); }
  finally { rt.aiFixing = false; }
}
const BAD_MODEL = /does not support chat|model_not_found|does not exist|decommission|not found/i;

// Panggilan chat Groq untuk AI pilot: mengembalikan teks balasan, atau melempar error ber-kode:
// TOKENS (token habis -> bot pulang), RATE (rate limit), HTTP, NOKEY.
async function aiChat(id, messages) {
  const acc = db.bots[id], rt = getRt(id);
  if (!acc || !acc.aiKey) throw Object.assign(new Error('API key Groq belum diisi'), { code: 'NOKEY' });
  const model = acc.aiModel || 'qwen/qwen3.8-27b';
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  let r;
  try {
    r = await fetch('https://api.groq.com/openai/v1/chat/completions', {
      method: 'POST', signal: controller.signal,
      headers: { 'Authorization': `Bearer ${acc.aiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model, messages, temperature: 0.2, max_completion_tokens: 350, top_p: 0.9, stream: false, ...aiReasoningParams(model, rt) }),
    });
  } catch (e) {
    throw Object.assign(new Error(e.name === 'AbortError' ? 'waktu habis menunggu AI' : e.message), { code: 'HTTP' });
  } finally { clearTimeout(timer); }
  if (!r.ok) {
    const detail = await r.text().catch(() => '');
    if (r.status === 429) rt.aiRateFails = (rt.aiRateFails || 0) + 1; else rt.aiRateFails = 0;
    if (r.status === 400 && /reasoning/i.test(detail) && !rt.aiNoReasoning) { rt.aiNoReasoning = true; throw Object.assign(new Error('parameter reasoning ditolak model, mencoba lagi tanpa itu'), { code: 'HTTP' }); }
    if (r.status === 400 && BAD_MODEL.test(detail)) { aiFixModel(id); throw Object.assign(new Error('model AI tidak valid untuk chat, mencari penggantinya...'), { code: 'HTTP' }); }
    if (aiOutOfTokens(r.status, detail) || rt.aiRateFails >= 6) { aiGoHome(id, `Groq ${r.status}`); throw Object.assign(new Error('token AI habis'), { code: 'TOKENS' }); }
    throw Object.assign(new Error(r.status === 429 ? 'rate limit Groq, menunggu' : `Groq ${r.status}: ${detail.slice(0, 120)}`), { code: r.status === 429 ? 'RATE' : 'HTTP' });
  }
  rt.aiRateFails = 0;
  const data = await r.json();
  return (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
}

async function groqDecision(id) {
  const acc = db.bots[id], rt = getRt(id), bot = rt.bot;
  if (!acc || !acc.aiEnabled || !acc.aiKey || !bot || rt.status !== 'online' || !rt.sv || !rt.sv.state.running || rt.aiResting || rt.aiBusy) return;
  if ((acc.aiMode || 'rescue') === 'full') return; // mode full: AI pilot sudah mengendalikan bot
  if (Date.now() - (rt.aiLastAt || 0) < 55000) return;
  rt.aiBusy = true; rt.aiLastAt = Date.now();
  try {
    const observation = aiObservation(bot, rt);
    addLog(rt, 'ai', `Groq diminta memutuskan | kayu ${observation.nearby.kayu} | batu ${observation.nearby.batu} | besi ${observation.nearby.besi} | alat: kayu ${observation.progress.alat_kayu ? 'ya' : 'belum'}, batu ${observation.progress.alat_batu ? 'ya' : 'belum'}, besi ${observation.progress.alat_besi ? 'ya' : 'belum'}`);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    let response;
    try {
      response = await fetch('https://api.groq.com/openai/v1/chat/completions', {
        method: 'POST', signal: controller.signal,
        headers: { 'Authorization': `Bearer ${acc.aiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: acc.aiModel || 'qwen/qwen3.8-27b',
          messages: [
            { role: 'system', content: 'Kamu adalah planner strategi Minecraft survival untuk bot Mineflayer. Pilih SATU aksi aman yang realistis berdasarkan observasi dan seluruh inventory. Periksa tools yang sudah dimiliki; jangan menyarankan progres alat kayu jika alat batu/besi/diamond sudah ada. Jangan pernah memakai atau membuat golden_shovel. Jangan mengarang item/target. Utamakan keselamatan: jika musuh dekat atau HP rendah pilih defend/eat. Balas JSON saja: {"action":"continue|gather_wood|gather_stone|gather_iron|explore|eat|defend","reason":"maksimal 10 kata"}. Jangan mengeluarkan command chat, kode, atau aksi lain.' },
            { role: 'user', content: JSON.stringify(observation) }
          ], temperature: 0.15, max_completion_tokens: 400, top_p: 0.8, stream: false, ...aiReasoningParams(acc.aiModel || 'qwen/qwen3.8-27b', rt)
        })
      });
    } finally { clearTimeout(timeout); }
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      if (response.status === 429) rt.aiRateFails = (rt.aiRateFails || 0) + 1; else rt.aiRateFails = 0;
      if (response.status === 400 && /reasoning/i.test(detail) && !rt.aiNoReasoning) { rt.aiNoReasoning = true; rt.aiLastAt = 0; addLog(rt, 'ai', 'Model tidak mendukung reasoning_effort; mencoba lagi tanpa parameter itu.'); setTimeout(() => groqDecision(id), 1500); return; }
      if (response.status === 400 && BAD_MODEL.test(detail)) { aiFixModel(id); return; }
      if (aiOutOfTokens(response.status, detail) || rt.aiRateFails >= 4) { aiGoHome(id, `Groq ${response.status}`); return; }
      if (response.status === 429) addLog(rt, 'ai', 'Groq terkena rate limit; AI mencoba lagi nanti.');
      else addLog(rt, 'ai', `Groq API ${response.status}: ${detail.slice(0, 160)}`);
      return;
    }
    rt.aiRateFails = 0;
    const data = await response.json();
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content || '';
    const allowed = ['continue','gather_wood','gather_stone','gather_iron','explore','eat','defend'];
    let parsed = parseAiReply(raw);
    let source = 'AI Groq';
    if (!parsed || !allowed.includes(String(parsed.action))) {
      parsed = localAiPlan(observation);
      source = 'AI cadangan';
      addLog(rt, 'ai', `Groq membalas ${raw.trim() ? 'tidak terbaca' : 'kosong'} (cek model / token). Memakai rencana cadangan.`);
    }
    if (rt.bot === bot && acc.aiEnabled && rt.sv && rt.sv.state.running && !rt.aiResting) {
      rt.sv.setAiPlan(parsed.action);
      addLog(rt, 'ai', `${source}: ${parsed.action.replace(/_/g, ' ')}${parsed.reason ? ' — ' + String(parsed.reason).slice(0, 80) : ''}`);
    }
  } catch (e) {
    addLog(rt, 'ai', `AI Groq: ${e.name === 'AbortError' ? 'waktu habis' : e.message}`);
  } finally { rt.aiBusy = false; }
}

function scheduleAiLoop(id) {
  const rt = getRt(id);
  clearTimeout(rt.aiTimer);
  if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || rt.aiResting) return;
  rt.aiTimer = setTimeout(async () => {
    await groqDecision(id);
    scheduleAiLoop(id);
  }, 60000);
}

function scheduleAiBlockScan(id) {
  const rt = getRt(id);
  clearTimeout(rt.aiScanTimer);
  if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || !rt.bot || !rt.sv?.state.running || rt.aiResting) return;
  rt.aiScanTimer = setTimeout(() => {
    try {
      if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || !rt.bot || !rt.sv?.state.running || rt.aiResting) return;
      const r = scanNearbyBlocks(rt.bot);
      rt.aiScanCount = (rt.aiScanCount || 0) + 1;
      const fmt = o => Object.entries(o).map(([k, v]) => `${k}: ${v}`).join(', ') || 'tidak ada';
      // Hanya dicatat kalau hasilnya berubah (atau tiap 60 detik) supaya log tidak penuh spam.
      const sig = JSON.stringify(r.blocks) + JSON.stringify(r.mobs);
      if (sig !== rt.aiScanSig || Date.now() - (rt.aiScanLogAt || 0) > 60000) {
        rt.aiScanSig = sig; rt.aiScanLogAt = Date.now();
        addLog(rt, 'ai', `Scan BLOK #${rt.aiScanCount} (radius 24) | ${fmt(r.detail)} | Mob: ${fmt(r.mobs)}`);
      }
    } catch (e) { addLog(rt, 'ai', `Scan blok gagal: ${e.message}`); }
    scheduleAiBlockScan(id);
  }, 10000);
}

function scheduleAiInventoryScan(id) {
  const rt = getRt(id);
  clearTimeout(rt.aiInvScanTimer);
  if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || !rt.bot || !rt.sv?.state.running || rt.aiResting) return;
  rt.aiInvScanTimer = setTimeout(() => {
    try {
      if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || !rt.bot || !rt.sv?.state.running || rt.aiResting) return;
      const b = rt.bot, v = inventorySummary(b);
      rt.aiInvScanCount = (rt.aiInvScanCount || 0) + 1;
      // Dicatat kalau isi/lapar berubah, atau tiap 3 menit.
      const sig = v.list + '|' + v.held + '|' + v.armor + '|' + v.offhand;
      if (sig !== rt.aiInvSig || Date.now() - (rt.aiInvLogAt || 0) > 180000) {
        rt.aiInvSig = sig; rt.aiInvLogAt = Date.now();
        addLog(rt, 'ai', `Scan INVENTORY #${rt.aiInvScanCount} | HP ${Math.round(b.health || 0)}/20 | Lapar ${Math.round(b.food || 0)}/20 | Tangan: ${v.held} | Armor (kepala/dada/kaki/sepatu): ${v.armor} | Offhand: ${v.offhand} | Slot kosong: ${v.free} | ${v.list.slice(0, 700)}`);
      }
    } catch (e) { addLog(rt, 'ai', `Scan inventory gagal: ${e.message}`); }
    scheduleAiInventoryScan(id);
  }, 20000);
}

function scheduleAiScan(id) {
  scheduleAiBlockScan(id);
  scheduleAiInventoryScan(id);
}

function startAiCycle(id) {
  const rt = getRt(id), acc = db.bots[id];
  clearTimeout(rt.aiCycleTimer); clearTimeout(rt.aiRestTimer);
  if (!acc?.aiEnabled || rt.status !== 'online' || !rt.sv?.state.running) return;
  rt.aiResting = false;
  rt.aiCycleTimer = setTimeout(() => {
    if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || rt.aiResting) return;
    rt.aiResting = true;
    clearTimeout(rt.aiTimer);
    if (rt.sv) rt.sv.stop();
    try { rt.bot.clearControlStates(); if (rt.bot.pathfinder) rt.bot.pathfinder.setGoal(null); } catch {}
    addLog(rt, 'sys', 'Jadwal AI: waktu bermain 5 jam selesai. Bot istirahat 1 jam.');
    rt.aiRestTimer = setTimeout(() => {
      if (!db.bots[id]?.aiEnabled || rt.status !== 'online' || !rt.sv) return;
      rt.aiResting = false;
      rt.sv.start(0);
      addLog(rt, 'sys', 'Istirahat selesai. Survival dilanjutkan.');
      scheduleAiLoop(id);
      scheduleAiScan(id);
      startAiCycle(id);
    }, 60 * 60 * 1000);
  }, 5 * 60 * 60 * 1000);
}

function maybeAutoAcceptTpa(id, text) {
  const rt = getRt(id), acc = db.bots[id];
  if (!rt.bot || rt.status !== 'online' || acc?.autoTpaAccept === false) return;
  const msg = String(text || '').toLowerCase();
  const looksLikeRequest = /(requested|request|wants|asked|sent).{0,70}(teleport|tpa)|(?:teleport|tpa).{0,70}(request|requested|wants|asked)|permintaan.{0,50}(teleport|tpa)|(?:meminta|minta|ingin).{0,50}(teleport|tpa)|(?:teleport|tpa).{0,50}(dari|oleh)/i.test(msg);
  if (!looksLikeRequest || Date.now() - (rt.lastTpaAccept || 0) < 8000) return;
  rt.lastTpaAccept = Date.now();
  try { rt.bot.chat('/tpaccept'); addLog(rt, 'sys', 'Permintaan TPA terdeteksi — /tpaccept dikirim otomatis.'); }
  catch (e) { addLog(rt, 'err', 'Auto TPA: ' + e.message); }
}

function scheduleAfk(id) {
  const rt = getRt(id);
  clearTimeout(rt.afkTimer);
  rt.afkTimer = setTimeout(() => { afkMove(id); scheduleAfk(id); }, 15000 + Math.random() * 25000);
}
function afkMove(id) {
  const acc = db.bots[id], rt = getRt(id), bot = rt.bot;
  if (!acc || !bot || !acc.antiAfk || rt.aiResting || rt.status !== 'online') return;
  if (Date.now() < (rt.manualUntil || 0)) return;
  if (rt.sv && rt.sv.state.running) return;
  const ctl = (name, ms) => {
    try { bot.setControlState(name, true); } catch { return; }
    setTimeout(() => { try { bot.setControlState(name, false); } catch {} }, ms);
  };
  try {
    const r = Math.random();
    if (r < 0.4) { const hu = createHuman(bot, () => rt.bot === bot && rt.status === 'online'); hu.glance().catch(() => {}); }
    else if (r < 0.65) bot.swingArm('right');
    else if (r < 0.85) ctl('jump', 250);
    else ctl('sneak', 600);
  } catch {}
}

function connect(id) {
  const acc = db.bots[id], rt = getRt(id);
  if (!acc || !acc.desired || !mineflayer) return;
  if (rt.bot) return;
  clearTimeout(rt.retryTimer);
  rt.status = 'connecting';
  rt.ran = false;
  addLog(rt, 'sys', `Menyambung ke ${CONFIG.host} sebagai ${acc.mcUser}`);

  let bot;
  try {
    bot = mineflayer.createBot({ host: CONFIG.host, username: acc.mcUser, auth: 'offline', hideErrors: true, checkTimeoutInterval: 90000 });
  } catch (e) {
    addLog(rt, 'err', e.message);
    rt.status = 'reconnecting';
    scheduleRetry(id);
    return;
  }
  rt.bot = bot;
  rt.sv = null;
  if (pf) { try { bot.loadPlugin(pf.pathfinder); } catch (e) { addLog(rt, 'err', 'Pathfinder: ' + e.message); } }
  let ended = false;

  const onEnd = why => {
    if (rt.bot !== bot || ended) return;
    ended = true;
    if (rt.sv) { rt.sv.stop(); rt.sv = null; }
    accrue(id);
    rt.lastTick = null;
    stopTimers(rt);
    rt.seqToken++;
    rt.bot = null;
    const keep = !!(db.bots[id] && db.bots[id].desired);
    rt.status = keep ? 'reconnecting' : 'offline';
    addLog(rt, 'sys', 'Terputus' + (why ? ': ' + why : ''));
    if (keep) scheduleRetry(id);
  };

  rt.connTimer = setTimeout(() => {
    if (rt.bot === bot && rt.status === 'connecting') {
      try { bot.end(); } catch {}
      onEnd('waktu habis');
    }
  }, 45000);

  bot.on('spawn', () => {
    if (rt.bot !== bot) return;
    clearTimeout(rt.connTimer);
    if (rt.status !== 'online') {
      rt.status = 'online';
      rt.retries = 0;
      rt.since = Date.now();
      rt.lastTick = rt.since;
      addLog(rt, 'sys', 'Masuk ke server');
    }
    if (!rt.ran) {
      rt.ran = true;
      rt.ae = createAutoEat(bot, {
        say: (k, t) => addLog(rt, 'ai', t),
        enabled: () => !!(db.bots[id] && db.bots[id].autoEat) && !rt.aiResting && rt.status === 'online',
        hold: on => { if (rt.sv && rt.sv.hold) rt.sv.hold(on); },
        isDanger: () => !!(rt.sv && rt.sv.isDanger && rt.sv.state.running && rt.sv.isDanger()),
      });
      if (createSurvival && pf) {
        try { rt.sv = createSurvival(bot, (k, t) => addLog(rt, 'ai', (k === 'err' ? '⚠ ' : '') + t), {
          autoEat: rt.ae,
          pilot: {
            mode: () => {
              const a = db.bots[id];
              if (!a || !a.aiEnabled || !a.aiKey || rt.aiResting || rt.aiHoming) return 'off';
              const m = a.aiMode || 'rescue';
              return m === 'planner' ? 'off' : m;
            },
            llm: msgs => aiChat(id, msgs),
          },
        }); }
        catch (e) { addLog(rt, 'err', 'Survival tidak aktif: ' + e.message); }
      }
      runSequence(id, true);
      rt.playTimer = setInterval(() => { accrue(id); save(); }, 30000);
      scheduleAfk(id);
      if (acc.aiEnabled) { if (rt.sv && !rt.sv.state.running) activateSurvival(id, true); scheduleAiLoop(id); scheduleAiScan(id); if (rt.sv && rt.sv.state.running) startAiCycle(id); }
    }
  });
  const structuredChatSeen = new Set();
  bot.on('message', (message, pos) => {
    if (rt.bot !== bot || pos === 'game_info' || !message) return;
    let root; try { root = typeof message.toJSON === 'function' ? message.toJSON() : message; } catch { root = null; }
    const actions = [];
    const walk = node => {
      if (!node || typeof node !== 'object') return;
      const ce = node.clickEvent || node.click_event;
      if (ce && ['run_command','suggest_command'].includes(ce.action) && typeof ce.value === 'string') {
        const value = ce.value.slice(0, 256);
        if (!actions.some(a => a.value === value && a.action === ce.action)) actions.push({ label: value.length > 34 ? value.slice(0,31)+'…' : value, value, action: ce.action });
      }
      if (Array.isArray(node)) node.forEach(walk); else Object.values(node).forEach(v => { if (v && typeof v === 'object') walk(v); });
    };
    walk(root);
    const plain = typeof message.toString === 'function' ? message.toString() : flat(message);
    const pw = db.bots[id] && db.bots[id].mcPass;
    const safe = pw ? plain.split(pw).join('••••••') : plain;
    maybeAutoAcceptTpa(id, safe);
    // Deteksi pesan penolakan proteksi/claim dari plugin server. Hanya pola penolakan
    // yang eksplisit, supaya chat pemain lain tidak sembarang menandai lokasi bot.
    if (rt.sv && rt.sv.isClaimMessage && rt.sv.isClaimMessage(safe) && bot.entity) {
      rt.sv.markClaimed(bot.entity.position, safe.slice(0, 120));
    }
    if (db.bots[id]?.autoTpaAccept !== false && actions.some(a => a.action === 'run_command' && /^\/tpaccept(?:\s|$)/i.test(a.value))) maybeAutoAcceptTpa(id, 'teleport request received');
    const key = safe + '|' + Date.now().toString().slice(0,-3);
    if (structuredChatSeen.has(key)) return;
    structuredChatSeen.add(key); if (structuredChatSeen.size > 100) structuredChatSeen.clear();
    if (safe && safe.trim()) addLog(rt, 'chat', safe, actions);
  });
  bot.on('messagestr', (msg, pos) => {
    if (rt.bot !== bot || pos === 'game_info' || !msg || !msg.trim()) return;
    const pw = db.bots[id] && db.bots[id].mcPass;
    const safe = pw ? msg.split(pw).join('••••••') : msg;
    maybeAutoAcceptTpa(id, safe);
    if (rt.sv && rt.sv.isClaimMessage && rt.sv.isClaimMessage(safe) && bot.entity) {
      rt.sv.markClaimed(bot.entity.position, safe.slice(0, 120));
    }
    // Fallback untuk versi Mineflayer yang tidak mengirim event 'message'.
    if (!rt.log.some(x => x.k === 'chat' && x.m === safe && Date.now()-x.t < 250)) addLog(rt, 'chat', safe);
  });
  bot.on('death', () => { if (rt.bot === bot) addLog(rt, 'err', 'Bot mati dan kembali ke spawn. Tekan Survival lagi kalau mau lanjut.'); });
  bot.on('kicked', reason => { if (rt.bot === bot) addLog(rt, 'err', 'Dikeluarkan: ' + flat(reason)); });
  bot.on('error', e => { if (rt.bot === bot) addLog(rt, 'err', e && e.message ? e.message : String(e)); });
  bot.on('end', reason => onEnd(reason ? String(reason) : ''));
}

function startBot(id) {
  const acc = db.bots[id], rt = getRt(id);
  if (!acc) return { error: 'Akun tidak ditemukan' };
  if (!mineflayer) return { error: 'mineflayer belum terpasang di server. Jalankan: npm install mineflayer' };
  if (rt.status === 'connecting' || rt.status === 'online' || rt.status === 'reconnecting') {
    acc.desired = true; save();
    return {};
  }
  if (runningCount() >= CONFIG.maxRunning) return { error: 'Server sedang penuh, coba lagi nanti' };
  acc.desired = true;
  save();
  rt.retries = 0;
  connect(id);
  return {};
}

function stopBot(id) {
  const acc = db.bots[id], rt = getRt(id);
  if (acc) { acc.desired = false; save(); }
  if (rt.sv) { rt.sv.stop(); rt.sv = null; }
  rt.aiResting = false;
  accrue(id);
  rt.lastTick = null;
  clearTimeout(rt.retryTimer);
  stopTimers(rt);
  rt.seqToken++;
  const bot = rt.bot;
  rt.bot = null;
  rt.status = 'offline';
  if (bot) { try { bot.quit(); } catch { try { bot.end(); } catch {} } }
  addLog(rt, 'sys', 'Dihentikan');
}

function removeBot(id) {
  stopBot(id);
  runtime.delete(id);
  delete db.bots[id];
  save();
}

function viewBot(acc, withPass) {
  const rt = runtime.get(acc.id);
  const status = rt ? rt.status : 'offline';
  const v = {
    id: acc.id,
    mcUser: acc.mcUser,
    commands: acc.commands,
    autoEat: !!acc.autoEat,
    antiAfk: !!acc.antiAfk,
    desired: !!acc.desired,
    status,
    up: rt && status === 'online' && rt.since ? Math.floor((Date.now() - rt.since) / 1000) : null,
    owner: (db.users[acc.owner] || {}).name || acc.owner,
  };
  let play = acc.playMs || 0;
  if (rt && status === 'online' && rt.lastTick) play += Date.now() - rt.lastTick;
  v.play = Math.floor(play / 1000);
  if (status === 'online' && rt.bot) {
    const b = rt.bot;
    const n = x => (typeof x === 'number' && isFinite(x) ? Math.round(x * 10) / 10 : null);
    v.hp = n(b.health);
    v.food = n(b.food);
    const ex = b.experience || {};
    v.lvl = n(ex.level);
    v.xp = n(ex.progress);
    const p = b.entity && b.entity.position;
    if (p) v.pos = [Math.round(p.x), Math.round(p.y), Math.round(p.z)];
  }
  v.aiEnabled = !!acc.aiEnabled;
  v.aiHasKey = !!acc.aiKey;
  v.aiModel = acc.aiModel || 'qwen/qwen3.8-27b';
  v.aiHomeCmd = acc.aiHomeCmd || '';
  v.aiMode = acc.aiMode || 'rescue';
  v.autoTpaAccept = acc.autoTpaAccept !== false;
  v.aiResting = !!(rt && rt.aiResting);
  v.aiTask = rt && rt.sv && rt.sv.state ? rt.sv.state.task : 'Siaga';
  v.aiInventory = rt && rt.bot ? safeInventoryItems(rt.bot).map(i => ({ name: i.name, count: i.count })) : [];
  v.survivalCmd = svCmd(acc);
  v.svOk = !!(createSurvival && pf);
  if (status === 'online' && rt.sv) { try { v.sv = rt.sv.summary(); } catch { /* bot baru putus */ } }
  if (withPass) v.mcPass = acc.mcPass;
  return v;
}

function parseCommands(arr) {
  if (!Array.isArray(arr)) return null;
  const out = [];
  for (let c of arr) {
    c = String(c).trim().replace(/\s+/g, ' ');
    if (!c) continue;
    if (!c.startsWith('/')) c = '/' + c;
    if (c.length > 100) return null;
    if (/^\/(login|log|l)(\s|$)/i.test(c)) continue; // /login sudah otomatis
    if (!out.includes(c)) out.push(c);
  }
  return out.length <= 10 ? out : null;
}
const svCmd = acc => (acc.survivalCmd === undefined ? CONFIG.survivalCommand : acc.survivalCmd);
function activateSurvival(id, automatic = false) {
  const acc = db.bots[id], rt = getRt(id);
  if (!acc || rt.status !== 'online' || !rt.bot || !rt.sv || rt.sv.state.running || rt.aiResting) return false;
  for (const d of MOVES) { try { rt.bot.setControlState(d, false); } catch {} }
  let delay = 0;
  const cmd = svCmd(acc);
  if (cmd && cmd.toLowerCase() !== '/move survival') {
    try { rt.bot.chat(cmd); addLog(rt, 'cmd', '> ' + cmd); delay = CONFIG.survivalSwitchDelayMs; }
    catch (e) { addLog(rt, 'err', 'Gagal mengaktifkan mode survival: ' + e.message); }
  }
  rt.sv.start(delay);
  addLog(rt, automatic ? 'ai' : 'sys', automatic ? 'AI ON: Survival otomatis dinyalakan.' : 'Survival dinyalakan.');
  if (acc.aiEnabled) { scheduleAiLoop(id); scheduleAiScan(id); startAiCycle(id); }
  return true;
}
const MOVES = ['forward', 'back', 'left', 'right', 'jump', 'sneak'];
const goodMcPass = p => typeof p === 'string' && p.length > 0 && p.length <= 64 && !/\s/.test(p);

/* ---------- HTTP ---------- */
function send(res, code, obj, headers = {}) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > 20000) { reject(new Error('too big')); req.destroy(); } else chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {}); }
      catch { reject(new Error('bad json')); }
    });
    req.on('error', reject);
  });
}
let indexCache = { mtime: 0, raw: null, gz: null };
function serveIndex(req, res) {
  const file = path.join(__dirname, 'index.html');
  try {
    const m = fs.statSync(file).mtimeMs;
    if (m !== indexCache.mtime) {
      const raw = fs.readFileSync(file);
      indexCache = { mtime: m, raw, gz: zlib.gzipSync(raw, { level: 9 }) };
    }
  } catch {
    res.writeHead(500);
    return res.end('index.html tidak ditemukan di folder yang sama dengan server.js');
  }
  const gz = /\bgzip\b/.test(req.headers['accept-encoding'] || '');
  const headers = {
    'Content-Type': 'text/html; charset=utf-8',
    'Cache-Control': 'no-cache',
    'Vary': 'Accept-Encoding',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src https://fonts.gstatic.com data:; script-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: https:; frame-ancestors 'none'",
  };
  if (gz) headers['Content-Encoding'] = 'gzip';
  res.writeHead(200, headers);
  res.end(gz ? indexCache.gz : indexCache.raw);
}
const pubUser = u => ({ name: u.name, role: u.role });

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  const M = req.method;
  if (M === 'GET' && (p === '/' || p === '/index.html')) return serveIndex(req, res);
  if (!p.startsWith('/api/')) { res.writeHead(404); return res.end('Not found'); }
  if (M !== 'GET' && req.headers['x-requested-with'] !== 'zexbot') return send(res, 403, { error: 'Permintaan ditolak' });

  const parts = p.split('/').filter(Boolean).slice(1);
  const body = M === 'GET' ? {} : await readBody(req).catch(() => null);
  if (body === null) return send(res, 400, { error: 'Data tidak valid' });
  const ip = req.socket.remoteAddress || '?';

  /* --- publik --- */
  if (M === 'GET' && parts[0] === 'stats') {
    return send(res, 200, {
      host: CONFIG.host,
      running: runningCount(),
      canRegister: CONFIG.openRegister || Object.keys(db.users).length === 0,
      firstUser: Object.keys(db.users).length === 0,
      defaultCommands: CONFIG.defaultCommands,
    });
  }

  if (M === 'POST' && parts[0] === 'register') {
    if (regLimit.blocked(ip)) return send(res, 429, { error: 'Terlalu banyak pendaftaran, coba lagi nanti' });
    const name = String(body.username || '').trim();
    const pw = String(body.password || '');
    const first = Object.keys(db.users).length === 0;
    if (!first && !CONFIG.openRegister) return send(res, 403, { error: 'Pendaftaran sedang ditutup' });
    if (!/^[A-Za-z0-9_.-]{3,20}$/.test(name)) return send(res, 400, { error: 'Username 3-20 karakter: huruf, angka, _ . -' });
    if (pw.length < 6 || pw.length > 100) return send(res, 400, { error: 'Password minimal 6 karakter' });
    const key = name.toLowerCase();
    if (db.users[key]) return send(res, 409, { error: 'Username sudah dipakai' });
    regLimit.hit(ip);
    db.users[key] = newUser(name, pw, first ? 'admin' : 'user');
    saveNow();
    return send(res, 200, { user: pubUser(db.users[key]) }, { 'Set-Cookie': cookie(createSession(key)) });
  }

  if (M === 'POST' && parts[0] === 'login') {
    if (loginLimit.blocked(ip)) return send(res, 429, { error: 'Terlalu banyak percobaan, tunggu beberapa menit' });
    const key = String(body.username || '').trim().toLowerCase();
    const pw = String(body.password || '');
    const u = db.users[key];
    if (!u) hashPw(pw, '00'); // samakan waktu respons
    if (!u || !checkPw(u, pw)) { loginLimit.hit(ip); return send(res, 401, { error: 'Username atau password salah' }); }
    loginLimit.reset(ip);
    return send(res, 200, { user: pubUser(u) }, { 'Set-Cookie': cookie(createSession(key)) });
  }

  /* --- wajib login --- */
  const sess = getSession(req);
  if (!sess) return send(res, 401, { error: 'Sesi habis, masuk lagi' });
  const user = sess.user;
  const me = ukey(user);

  if (M === 'POST' && parts[0] === 'logout') {
    sessions.delete(sess.sid);
    return send(res, 200, { ok: true }, { 'Set-Cookie': 'sid=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0' });
  }
  if (M === 'GET' && parts[0] === 'me') return send(res, 200, pubUser(user));

  if (M === 'POST' && parts[0] === 'me' && parts[1] === 'password') {
    const oldPw = String(body.oldPassword || ''), newPw = String(body.newPassword || '');
    if (!checkPw(user, oldPw)) return send(res, 400, { error: 'Password sekarang salah' });
    if (newPw.length < 6 || newPw.length > 100) return send(res, 400, { error: 'Password baru minimal 6 karakter' });
    Object.assign(user, newUser(user.name, newPw, user.role), { created: user.created });
    killSessions(me);
    saveNow();
    return send(res, 200, { ok: true }, { 'Set-Cookie': cookie(createSession(me)) });
  }

  /* --- bot --- */
  if (parts[0] === 'bots' && !parts[1]) {
    if (M === 'GET') {
      const list = Object.values(db.bots).filter(b => b.owner === me).sort((a, b) => a.created - b.created);
      return send(res, 200, { bots: list.map(b => viewBot(b)) });
    }
    if (M === 'POST') {
      const mcUser = String(body.mcUser || '').trim();
      const mcPass = body.mcPass;
      if (!/^[A-Za-z0-9_]{3,16}$/.test(mcUser)) return send(res, 400, { error: 'Username Minecraft 3-16 karakter: huruf, angka, _' });
      if (!goodMcPass(mcPass)) return send(res, 400, { error: 'Password wajib diisi (maksimal 64 karakter, tanpa spasi)' });
      if (Object.values(db.bots).some(b => b.mcUser.toLowerCase() === mcUser.toLowerCase())) return send(res, 409, { error: 'Akun Minecraft ini sudah terdaftar di panel' });
      const mine = Object.values(db.bots).filter(b => b.owner === me).length;
      if (user.role !== 'admin' && mine >= CONFIG.maxBotsPerUser) return send(res, 403, { error: `Maksimal ${CONFIG.maxBotsPerUser} akun per pengguna` });
      const cmds = body.commands === undefined ? [...CONFIG.defaultCommands] : parseCommands(body.commands);
      if (!cmds) return send(res, 400, { error: 'Perintah tidak valid (maksimal 10, tiap perintah maksimal 100 karakter)' });
      const id = crypto.randomBytes(6).toString('hex');
      const acc = { id, owner: me, mcUser, mcPass, commands: cmds, autoEat: body.autoEat !== false, antiAfk: body.antiAfk !== false, autoTpaAccept: true, desired: false, survivalCmd: CONFIG.survivalCommand, created: Date.now() };
      db.bots[id] = acc;
      saveNow();
      if (body.start) {
        const r = startBot(id);
        if (r.error) return send(res, 200, { bot: viewBot(acc), warning: r.error });
      }
      return send(res, 200, { bot: viewBot(acc) });
    }
  }

  if (parts[0] === 'bots' && parts[1]) {
    const id = parts[1];
    const acc = db.bots[id];
    if (!acc || (acc.owner !== me && user.role !== 'admin')) return send(res, 404, { error: 'Akun tidak ditemukan' });
    const act = parts[2];
    const rt = getRt(id);

    if (!act && M === 'PUT') {
      if (body.mcPass !== undefined) {
        if (!goodMcPass(body.mcPass)) return send(res, 400, { error: 'Password wajib diisi (maksimal 64 karakter, tanpa spasi)' });
        acc.mcPass = body.mcPass;
      }
      if (body.commands !== undefined) {
        const cmds = parseCommands(body.commands);
        if (!cmds) return send(res, 400, { error: 'Perintah tidak valid (maksimal 10, tiap perintah maksimal 100 karakter)' });
        acc.commands = cmds;
      }
      if (body.survivalCmd !== undefined) {
        const c = String(body.survivalCmd).trim().replace(/\s+/g, ' ');
        if (c && (!c.startsWith('/') || c.length > 100 || /^\/(login|log|l)(\s|$)/i.test(c))) return send(res, 400, { error: 'Perintah survival harus diawali / (maksimal 100 karakter), atau kosongkan' });
        acc.survivalCmd = c;
      }
      if (body.autoEat !== undefined) acc.autoEat = !!body.autoEat;
      if (body.antiAfk !== undefined) acc.antiAfk = !!body.antiAfk;
      save();
      return send(res, 200, { bot: viewBot(acc) });
    }
    if (!act && M === 'DELETE') { removeBot(id); return send(res, 200, { ok: true }); }
    if (act === 'start' && M === 'POST') {
      const r = startBot(id);
      if (r.error) return send(res, 429, { error: r.error });
      return send(res, 200, { bot: viewBot(acc) });
    }
    if (act === 'stop' && M === 'POST') { stopBot(id); return send(res, 200, { bot: viewBot(acc) }); }
    if (act === 'commands' && M === 'POST') {
      if (rt.status !== 'online') return send(res, 409, { error: 'Bot belum online' });
      runSequence(id, false);
      return send(res, 200, { ok: true });
    }
    if (act === 'ai-models' && M === 'GET') {
      if (!acc.aiKey) return send(res, 400, { error: 'Simpan API key Groq dulu untuk memuat daftar model.' });
      try { return send(res, 200, { models: await aiListModels(acc.aiKey), defaultModel: 'qwen/qwen3.8-27b' }); }
      catch (e) { return send(res, 502, { error: e.name === 'AbortError' ? 'Permintaan daftar model Groq timeout.' : e.message }); }
    }
    if (act === 'ai-test' && M === 'POST') {
      const key = String(body.key || '').trim() || acc.aiKey;
      if (!key) return send(res, 400, { error: 'Isi API key Groq dulu.' });
      const model = String(body.model || acc.aiModel || 'qwen/qwen3.8-27b').trim();
      if (NON_CHAT.test(model)) return send(res, 200, { ok: false, model, ms: 0, json: false, error: 'bukan model chat (audio/pengaman). Pilih model lain atau klik "Cari model terbaik".' });
      const r = await groqCall(key, model, AI_TEST_MSGS, { timeoutMs: 20000, maxTokens: 120 });
      return send(res, 200, { ok: r.ok, model, ms: r.ms, json: r.ok && aiJsonOk(r.text), text: r.ok ? String(r.text).replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').trim().slice(0, 140) : '', error: aiErrText(r) });
    }
    if (act === 'ai-scan' && M === 'POST') {
      const key = String(body.key || '').trim() || acc.aiKey;
      if (!key) return send(res, 400, { error: 'Isi API key Groq dulu.' });
      try { return send(res, 200, await aiScanModels(key)); }
      catch (e) { return send(res, 502, { error: e.name === 'AbortError' ? 'Groq timeout.' : e.message }); }
    }
    if (act === 'ai' && M === 'POST') {
      if (body.removeKey) { delete acc.aiKey; acc.aiEnabled = false; clearTimeout(rt.aiTimer); clearTimeout(rt.aiScanTimer); clearTimeout(rt.aiInvScanTimer); clearTimeout(rt.aiCycleTimer); clearTimeout(rt.aiRestTimer); rt.aiResting = false; save(); return send(res, 200, { bot: viewBot(acc) }); }
      if (body.key !== undefined) {
        const key = String(body.key || '').trim();
        if (key && (key.length < 20 || key.length > 300)) return send(res, 400, { error: 'Format API key tidak valid' });
        if (key) acc.aiKey = key;
      }
      if (body.model !== undefined) {
        const model = String(body.model).trim();
        if (!/^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/.test(model) && !/^[A-Za-z0-9._-]+$/.test(model)) return send(res, 400, { error: 'ID model tidak valid' });
        if (model.length > 120) return send(res, 400, { error: 'ID model terlalu panjang' });
        acc.aiModel = model;
      }
      if (body.autoTpaAccept !== undefined) acc.autoTpaAccept = !!body.autoTpaAccept;
      if (body.aiMode !== undefined) {
        if (!['planner', 'rescue', 'full'].includes(body.aiMode)) return send(res, 400, { error: 'Mode AI tidak valid' });
        acc.aiMode = body.aiMode;
      }
      if (body.homeCmd !== undefined) {
        const c = String(body.homeCmd).trim();
        if (c && !/^\/home(\s+[A-Za-z0-9_.-]{1,32})?$/i.test(c)) return send(res, 400, { error: 'Format harus /home namahome, contoh: /home rumah' });
        acc.aiHomeCmd = c;
      }
      if (body.enabled !== undefined) {
        if (body.enabled && !acc.aiKey) return send(res, 400, { error: 'Simpan API key Groq dulu' });
        acc.aiEnabled = !!body.enabled;
      }
      save();
      if (acc.aiEnabled && rt.status === 'online') {
        if (rt.aiResting) { clearTimeout(rt.aiRestTimer); rt.aiResting = false; }
        if (rt.sv && !rt.sv.state.running) activateSurvival(id, true);
        scheduleAiLoop(id);
        scheduleAiScan(id);
        if (rt.sv && rt.sv.state.running) startAiCycle(id);
        addLog(rt, 'ai', 'AI aktif: scan blok tiap 10 detik, scan inventory tiap 20 detik, keputusan Groq sekitar tiap 60 detik (mode pilot sesuai pengaturan AI).');
      } else {
        clearTimeout(rt.aiTimer); clearTimeout(rt.aiScanTimer); clearTimeout(rt.aiInvScanTimer); clearTimeout(rt.aiCycleTimer); clearTimeout(rt.aiRestTimer); rt.aiResting = false;
        addLog(rt, 'ai', 'AI dinonaktifkan. Survival manual tidak dihentikan.');
      }
      return send(res, 200, { bot: viewBot(acc) });
    }
    if (act === 'chat' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      const msg = String(body.msg || '').trim().slice(0, 256);
      if (!msg) return send(res, 400, { error: 'Pesan kosong' });
      if (Date.now() - (rt.lastChat || 0) < 800) return send(res, 429, { error: 'Terlalu cepat' });
      rt.lastChat = Date.now();
      try { rt.bot.chat(msg); addLog(rt, 'cmd', '> ' + maskCmd(msg)); }
      catch (e) { return send(res, 500, { error: e.message }); }
      return send(res, 200, { ok: true });
    }
    if (act === 'chat-click' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      const value = String(body.value || '').trim().slice(0, 256);
      const action = String(body.action || 'run_command');
      if (!value || !['run_command','suggest_command'].includes(action)) return send(res, 400, { error: 'Tombol chat tidak valid' });
      if (action === 'suggest_command') return send(res, 200, { ok: true, suggested: value });
      if (Date.now() - (rt.lastChat || 0) < 800) return send(res, 429, { error: 'Terlalu cepat' });
      rt.lastChat = Date.now();
      try { rt.bot.chat(value); addLog(rt, 'cmd', '› ' + maskCmd(value)); }
      catch (e) { return send(res, 500, { error: e.message }); }
      return send(res, 200, { ok: true });
    }
    // Inventory dan container aktif Mineflayer. Slot dibiarkan bernomor asli
    // agar klik pada client cocok dengan slot window yang sedang terbuka.
    if (act === 'inventory' && M === 'GET') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      const bot = rt.bot;
      const win = bot.currentWindow || null;
      const fmt = item => {
        if (!item) return null;
        const nbt = (item.nbt && item.nbt.value) || {};
        const nbtv = k => (nbt[k] && nbt[k].value !== undefined ? nbt[k].value : undefined);
        let lore = [];
        try {
          const rawLore = item.nbt?.value?.display?.value?.Lore?.value?.value;
          if (Array.isArray(rawLore)) lore = rawLore.map(v => flat(v));
        } catch {}
        // Durability akurat: terpakai dari item / NBT Damage / komponen (1.20.5+); maksimum dari item atau registry.
        const reg = bot.registry && bot.registry.itemsByName && bot.registry.itemsByName[item.name];
        const maxD = Number.isFinite(item.maxDurability) && item.maxDurability > 0 ? item.maxDurability : (reg && reg.maxDurability > 0 ? reg.maxDurability : null);
        let used = Number.isFinite(item.durabilityUsed) ? item.durabilityUsed : null;
        if (used === null && typeof nbtv('Damage') === 'number') used = nbtv('Damage');
        if (used === null) { try { const c = item.componentMap && item.componentMap.get && item.componentMap.get('damage'); if (c && Number.isFinite(c.data)) used = c.data; } catch {} }
        if (maxD && used === null) used = 0;
        const unbreakable = !!(nbtv('Unbreakable') || (item.componentMap && item.componentMap.has && item.componentMap.has('unbreakable')));
        const remaining = maxD ? Math.max(0, maxD - used) : null;
        const durability = maxD ? `${remaining}/${maxD}` : null;
        const food = (bot.registry && bot.registry.foods && bot.registry.foods[item.type]) || null;
        const enchants = Array.isArray(item.enchants) ? item.enchants.map(e => ({ name: e.name || String(e.id), level: e.lvl ?? e.level ?? 1 })) : [];
        let stored = [];
        try {
          const se = nbt.StoredEnchantments && nbt.StoredEnchantments.value && nbt.StoredEnchantments.value.value;
          if (Array.isArray(se)) stored = se.map(e => ({ name: String((e.id && e.id.value) || '').replace(/^minecraft:/, ''), level: (e.lvl && e.lvl.value) || 1 }));
        } catch {}
        return {
          name: item.name, displayName: item.displayName || item.name,
          count: item.count, slot: item.slot, type: item.type,
          metadata: item.metadata ?? 0, stackSize: item.stackSize ?? 64,
          durability, durabilityUsed: used, maxDurability: maxD, durabilityLeft: remaining, unbreakable,
          repairCost: typeof nbtv('RepairCost') === 'number' ? nbtv('RepairCost') : null,
          food: food ? { points: food.foodPoints, saturation: Math.round((food.saturation ?? 0) * 10) / 10 } : null,
          enchants, stored,
          lore, customName: item.customName || (item.nbt?.value?.display?.value?.Name?.value ? flat(item.nbt.value.display.value.Name.value) : null)
        };
      };
      return send(res, 200, {
        window: win ? {
          title: flat(win.title) || 'Container', type: win.type,
          inventoryStart: Number.isInteger(win.inventoryStart) ? win.inventoryStart : null,
          containerSlots: Number.isInteger(win.inventoryStart) ? win.inventoryStart : Math.max(0, win.slots.length - (bot.inventory?.slots?.length || 0)),
          slots: win.slots.map(fmt)
        } : null,
        inventory: (bot.inventory?.slots || []).map(fmt),
        heldItem: fmt(bot.heldItem),
        position: bot.entity && bot.entity.position ? { x: bot.entity.position.x, y: bot.entity.position.y, z: bot.entity.position.z } : null
      });
    }
    if (act === 'inventory-use' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (rt.sv && rt.sv.state.running) return send(res, 409, { error: 'Hentikan Survival sementara untuk memakai item' });
      const bot = rt.bot;
      const slot = Number(body.slot);
      const win = bot.currentWindow || null;
      const activeSlots = win ? win.slots : (bot.inventory?.slots || []);
      if (!Number.isInteger(slot) || slot < 0 || slot >= activeSlots.length)
        return send(res, 400, { error: 'Slot tidak valid' });
      if (win) {
        const firstPlayerSlot = Number.isInteger(win.inventoryStart)
          ? win.inventoryStart
          : Math.max(0, win.slots.length - (bot.inventory?.slots?.length || 0));
        if (slot < firstPlayerSlot)
          return send(res, 400, { error: 'Item di dalam peti/menu tidak bisa dipakai sebagai item tangan. Pindahkan ke inventory pemain dahulu.' });
      }
      const selected = activeSlots[slot];
      if (!selected) return send(res, 400, { error: 'Slot kosong' });
      if (bot.currentWindow) return send(res, 409, { error: 'Tutup menu/container yang sedang terbuka sebelum memakai item.' });

      // Tunggu event windowOpen dari server. Banyak server membuka GUI chest
      // beberapa tick setelah menerima paket use-item; jangan hanya cek sesaat.
      let openedWindow = null;
      let onWindowOpen;
      const opened = new Promise(resolve => {
        onWindowOpen = window => { openedWindow = window; resolve(window); };
        bot.once('windowOpen', onWindowOpen);
      });
      try {
        // Item custom server harus berada di tangan utama saat paket use-item dikirim.
        await bot.equip(selected, 'hand');
        await sleep(450);
        bot.activateItem(false); // paket use-item tangan utama (right click)
        // GUI plugin kadang baru dikirim beberapa tick setelah interaksi.
        const window = await Promise.race([
          opened,
          sleep(8000).then(() => null)
        ]);
        if (typeof bot.removeListener === 'function' && onWindowOpen)
          bot.removeListener('windowOpen', onWindowOpen);
        const activeWindow = window || openedWindow || bot.currentWindow || null;
        return send(res, 200, {
          ok: true,
          used: { name: selected.name, displayName: selected.displayName || selected.name },
          windowOpened: !!activeWindow,
          window: activeWindow ? {
            title: flat(activeWindow.title) || 'Container/Menu',
            type: activeWindow.type,
            slots: Array.isArray(activeWindow.slots) ? activeWindow.slots.length : 0
          } : null,
          message: activeWindow ? 'Menu dari server berhasil dibuka.' : 'Paket right-click sudah dikirim dan ditunggu 8 detik, tetapi server belum mengirim GUI chest/container. Pastikan item tersebut memang membuka GUI untuk bot dan bukan hanya untuk pemain asli.'
        });
      } catch (e) {
        if (typeof bot.removeListener === 'function' && onWindowOpen)
          bot.removeListener('windowOpen', onWindowOpen);
        return send(res, 400, { error: e.message || 'Gagal menggunakan item' });
      }
    }
    if (act === 'inventory-click' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (rt.sv && rt.sv.state.running) return send(res, 409, { error: 'Hentikan Survival sementara untuk memindahkan item' });
      const slot = Number(body.slot), button = Number(body.button ?? 0), mode = Number(body.mode ?? 0);
      const active = rt.bot.currentWindow || rt.bot.inventory;
      if (!active) return send(res, 409, { error: 'Inventory bot belum siap, coba lagi sebentar.' });
      const slots = active && Array.isArray(active.slots) ? active.slots : [];
      if (!Number.isInteger(slot) || slot < 0 || slot >= slots.length) return send(res, 400, { error: 'Slot tidak valid' });
      if (![0, 1].includes(button) || ![0, 1, 4].includes(mode)) return send(res, 400, { error: 'Operasi slot tidak didukung' });
      try {
        const item = slots[slot];
        if (mode === 4 && !rt.bot.currentWindow) {
          if (!item) return send(res, 400, { error: 'Slot kosong' });
          const amount = button === 1 ? item.count : 1;
          await rt.bot.toss(item.type, item.metadata ?? null, amount);
        } else {
          if (typeof rt.bot.clickWindow !== 'function') return send(res, 400, { error: 'Klik inventory tidak didukung versi Mineflayer ini' });
          await rt.bot.clickWindow(slot, button, mode);
        }
        return send(res, 200, { ok: true });
      } catch (e) { return send(res, 400, { error: e.message || 'Gagal klik slot' }); }
    }
    if (act === 'inventory-transfer' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (rt.sv && rt.sv.state.running) return send(res, 409, { error: 'Hentikan Survival sementara untuk memindahkan item' });
      const from = Number(body.from), to = Number(body.to);
      const active = rt.bot.currentWindow || rt.bot.inventory;
      if (!active) return send(res, 409, { error: 'Inventory bot belum siap, coba lagi sebentar.' });
      const slots = active && Array.isArray(active.slots) ? active.slots : [];
      if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || to < 0 || from >= slots.length || to >= slots.length || from === to)
        return send(res, 400, { error: 'Slot asal/tujuan tidak valid' });
      if (!slots[from]) return send(res, 400, { error: 'Slot asal kosong' });
      try {
        await rt.bot.clickWindow(from, 0, 0);
        await sleep(180);
        await rt.bot.clickWindow(to, 0, 0);
        await sleep(220);
        return send(res, 200, { ok: true });
      } catch (e) { try { if (rt.bot.currentWindow && rt.bot.currentWindow.selectedItem) await rt.bot.clickWindow(from,0,0); } catch {} return send(res, 400, { error: e.message || 'Gagal memindahkan item' }); }
    }
    if (act === 'inventory-close' && M === 'POST') {
      if (!rt.bot) return send(res, 409, { error: 'Bot offline' });
      try { if (rt.bot.currentWindow) rt.bot.closeWindow(rt.bot.currentWindow); return send(res, 200, { ok: true }); }
      catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (act === 'map' && M === 'GET') {
      if (rt.status !== 'online' || !rt.bot || !rt.bot.entity) return send(res, 409, { error: 'Bot belum online' });
      const bot = rt.bot, Vec3 = require('vec3').Vec3;
      const radius = 9, cx = Math.floor(bot.entity.position.x), cz = Math.floor(bot.entity.position.z), cy = Math.floor(bot.entity.position.y);
      const rows = [];
      const classify = name => {
        if (!name || name === 'air') return 'unknown';
        if (/lava/.test(name)) return 'lava';
        if (/water|ice/.test(name)) return 'water';
        if (/leaves|azalea/.test(name)) return 'leaves';
        if (/log|wood|stem|hyphae/.test(name)) return 'wood';
        if (/sand|gravel/.test(name)) return 'sand';
        if (/snow|ice/.test(name)) return 'snow';
        if (/stone|deepslate|ore|cobble|andesite|diorite|granite/.test(name)) return 'stone';
        if (/grass|dirt|podzol|mycelium|moss|mud/.test(name)) return 'grass';
        return 'other';
      };
      for (let z = cz - radius; z <= cz + radius; z++) {
        const row = [];
        for (let x = cx - radius; x <= cx + radius; x++) {
          let kind = 'unknown', topY = null;
          for (let y = Math.min(cy + 4, 319); y >= Math.max(cy - 7, -64); y--) {
            const block = bot.blockAt(new Vec3(x, y, z), false);
            if (!block || block.name === 'air' || block.boundingBox === 'empty') continue;
            kind = classify(block.name); topY = y; break;
          }
          row.push({ kind, y: topY });
        }
        rows.push(row);
      }
      const pos = bot.entity.position;
      return send(res, 200, { center: { x: cx, y: cy, z: cz }, position: { x: pos.x, y: pos.y, z: pos.z, yaw: bot.entity.yaw }, radius, rows });
    }
    if (act === 'goto' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (!pf || !rt.bot.pathfinder) return send(res, 409, { error: 'Pathfinder belum tersedia' });
      if (rt.sv && rt.sv.state.running) return send(res, 409, { error: 'Hentikan Survival dahulu sebelum menggunakan GPS' });
      const x = Number(body.x), z = Number(body.z);
      if (!Number.isFinite(x) || !Number.isFinite(z) || Math.abs(x) > 30000000 || Math.abs(z) > 30000000) return send(res, 400, { error: 'Koordinat tujuan tidak valid' });
      try {
        const y = Math.floor(rt.bot.entity.position.y);
        rt.bot.pathfinder.setGoal(new pf.goals.GoalNear(Math.floor(x), y, Math.floor(z), 1));
        rt.gpsActive = true;
        return send(res, 200, { ok: true, destination: { x: Math.floor(x), y, z: Math.floor(z) } });
      } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (act === 'goto-stop' && M === 'POST') {
      if (!rt.bot || !rt.bot.pathfinder) return send(res, 409, { error: 'Bot offline' });
      try { rt.bot.pathfinder.setGoal(null); rt.gpsActive = false; return send(res, 200, { ok: true }); }
      catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (act === 'eat' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (!rt.ae) return send(res, 409, { error: 'Modul auto eat belum siap' });
      if (typeof rt.bot.food === 'number' && rt.bot.food >= 20) return send(res, 409, { error: 'Hunger sudah penuh; Minecraft tidak mengizinkan makan.' });
      if (rt.ae.state.eating) return send(res, 409, { error: 'Bot sedang makan.' });
      try {
        const r = await rt.ae.eatNow();
        if (!r.ok) return send(res, 409, { error: r.reason === 'tidak ada makanan' ? 'Tidak ada makanan aman di inventory.' : `Gagal makan (${r.reason || 'tidak diketahui'}). Cek log.` });
        return send(res, 200, { ok: true, food: rt.bot.food, eaten: r.eaten });
      } catch (e) { addLog(rt, 'err', `Makan manual gagal: ${e.message}`); return send(res, 500, { error: `Gagal makan: ${e.message}` }); }
    }
    if (act === 'survival' && M === 'POST') {
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (rt.aiResting) return send(res, 409, { error: 'Bot sedang menjalani jadwal istirahat 1 jam' });
      if (!rt.sv) return send(res, 409, { error: 'Survival belum aktif di server (mineflayer-pathfinder belum terpasang)' });
      if (body.on === false) { rt.sv.stop('dihentikan'); clearTimeout(rt.aiTimer); clearTimeout(rt.aiCycleTimer); clearTimeout(rt.aiRestTimer); rt.aiResting = false; return send(res, 200, { bot: viewBot(acc) }); }
      if (!rt.sv.state.running) {
        for (const d of MOVES) { try { rt.bot.setControlState(d, false); } catch { /* abaikan */ } }
        let delay = 0;
        const cmd = svCmd(acc);
        if (cmd && cmd.toLowerCase() !== '/move survival') {
          try { rt.bot.chat(cmd); addLog(rt, 'cmd', '> ' + cmd); } catch (e) { return send(res, 500, { error: e.message }); }
          delay = CONFIG.survivalSwitchDelayMs;
        }
        rt.sv.start(delay);
        if (acc.aiEnabled) { scheduleAiLoop(id); scheduleAiScan(id); startAiCycle(id); }
      }
      return send(res, 200, { bot: viewBot(acc) });
    }
    if (act === 'scan' && M === 'GET') {
      if (rt.status !== 'online' || !rt.sv) return send(res, 409, { error: 'Bot belum online atau survival belum aktif' });
      try { return send(res, 200, rt.sv.scan()); } catch (e) { return send(res, 500, { error: e.message }); }
    }
    if (act === 'move' && M === 'POST') {
      const dir = String(body.dir || '');
      if (!MOVES.includes(dir)) return send(res, 400, { error: 'Arah tidak valid' });
      if (rt.status !== 'online' || !rt.bot) return send(res, 409, { error: 'Bot belum online' });
      if (rt.sv && rt.sv.state.running) return send(res, 409, { error: 'Hentikan survival dulu untuk kontrol manual' });
      const now = Date.now();
      if (now - (rt.mvWin || 0) > 1000) { rt.mvWin = now; rt.mvN = 0; }
      if (++rt.mvN > 40) return send(res, 429, { error: 'Terlalu cepat' });
      rt.manualUntil = now + 10000;
      rt.moveTimers = rt.moveTimers || {};
      clearTimeout(rt.moveTimers[dir]);
      const on = !!body.on;
      try {
        rt.bot.setControlState(dir, on);
        // pengaman: tombol yang tertahan dilepas otomatis setelah 4 detik (jongkok tetap)
        if (on && dir !== 'sneak') {
          rt.moveTimers[dir] = setTimeout(() => { try { if (rt.bot) rt.bot.setControlState(dir, false); } catch {} }, 4000);
        }
      } catch (e) { return send(res, 500, { error: e.message }); }
      return send(res, 200, { ok: true });
    }
    if (act === 'log' && M === 'GET') {
      const after = Number(url.searchParams.get('after')) || 0;
      return send(res, 200, { lines: rt.log.filter(l => l.i > after), last: rt.seq });
    }
  }

  /* --- admin --- */
  if (parts[0] === 'admin') {
    if (user.role !== 'admin') return send(res, 403, { error: 'Khusus admin' });

    if (M === 'GET' && parts[1] === 'users') {
      const users = Object.entries(db.users).map(([key, u]) => ({
        key, name: u.name, role: u.role, created: u.created,
        bots: Object.values(db.bots).filter(b => b.owner === key).length,
      })).sort((a, b) => a.created - b.created);
      return send(res, 200, { users, me });
    }
    if (M === 'GET' && parts[1] === 'bots') {
      const list = Object.values(db.bots).sort((a, b) => a.created - b.created);
      return send(res, 200, { bots: list.map(b => viewBot(b, true)) });
    }
    if (M === 'POST' && parts[1] === 'users' && parts[2] && parts[3] === 'reset') {
      const key = parts[2];
      const target = db.users[key];
      if (!target) return send(res, 404, { error: 'User tidak ditemukan' });
      const temp = crypto.randomBytes(5).toString('hex');
      Object.assign(target, newUser(target.name, temp, target.role), { created: target.created });
      killSessions(key);
      saveNow();
      return send(res, 200, { password: temp });
    }
    if (M === 'DELETE' && parts[1] === 'users' && parts[2]) {
      const key = parts[2];
      if (!db.users[key]) return send(res, 404, { error: 'User tidak ditemukan' });
      if (key === me) return send(res, 400, { error: 'Tidak bisa menghapus akun sendiri' });
      for (const b of Object.values(db.bots)) if (b.owner === key) removeBot(b.id);
      delete db.users[key];
      killSessions(key);
      saveNow();
      return send(res, 200, { ok: true });
    }
  }

  return send(res, 404, { error: 'Tidak ditemukan' });
}

const server = http.createServer(async (req, res) => {
  try { await handle(req, res); }
  catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, 500, { error: 'Terjadi kesalahan di server' });
  }
});

process.on('uncaughtException', e => console.error('[!]', e));
process.on('unhandledRejection', e => console.error('[!]', e));
process.on('SIGINT', () => { saveNow(); process.exit(0); });
process.on('SIGTERM', () => { saveNow(); process.exit(0); });

server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n  Zexzo Bot jalan di http://localhost:${PORT}`);
  console.log(`  Server tujuan: ${CONFIG.host}`);
  console.log(`  Akun pertama yang daftar otomatis jadi admin.\n`);
  const resume = Object.values(db.bots).filter(b => b.desired);
  resume.forEach((b, i) => setTimeout(() => connect(b.id), 1500 * i));
});
