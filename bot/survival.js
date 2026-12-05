'use strict';
/*
  Autopilot survival untuk bot mineflayer.
  Urutan kerja: kayu -> alat kayu -> batu -> alat batu + furnace -> besi -> alat besi.
  Selain itu: makan, berburu hewan, masak daging, melawan monster, pasang dan hancurkan blok.
  Berhenti sendiri kalau bot mati, pindah dunia, atau mode game bukan survival.
  Butuh: mineflayer-pathfinder dan vec3 (dipasang otomatis oleh server.js)
*/
const { Movements, goals } = require('mineflayer-pathfinder');
const { Vec3 } = require('vec3');
const { createHuman } = require('./human');
const { createMoves } = require('./moves');
const { createPilot } = require('./pilot');

const sleep = ms => new Promise(r => setTimeout(r, ms));

const HOSTILE = new Set(['zombie', 'husk', 'drowned', 'zombie_villager', 'skeleton', 'stray', 'spider',
  'cave_spider', 'witch', 'pillager', 'vindicator', 'slime', 'silverfish', 'creeper']);
const ANIMALS = new Set(['cow', 'pig', 'sheep', 'chicken', 'rabbit']);
const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew',
  'chorus_fruit', 'golden_apple', 'enchanted_golden_apple']);
const RAW = /^(beef|porkchop|mutton|chicken|rabbit|cod|salmon)$/;
const SWORDS = ['netherite_sword', 'diamond_sword', 'iron_sword', 'stone_sword', 'golden_sword', 'wooden_sword'];
const ARMOR = { helmet: 'head', chestplate: 'torso', leggings: 'legs', boots: 'feet' };
const TIERS = ['netherite', 'diamond', 'iron', 'chainmail', 'golden', 'leather'];
const STONE_PICKS = ['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'];
const STONE_SWORDS = ['stone_sword', 'iron_sword', 'diamond_sword', 'netherite_sword'];
const IRON_PICKS = ['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'];

function createSurvival(bot, say, hooks = {}) {
  const mc = bot.registry;
  const ae = hooks.autoEat || null; // modul auto eat bersama (autoeat.js)
  const S = { stats: { ok: 0, fail: 0, reasons: {}, softFace: 0 }, statsAt: Date.now(), autoJump: true, runId: 0, lastClimb: 0, pilot: false, needHelp: null, helpHits: [], leaving: false, leaveTries: 0, lastMarkAt: 0, lastTarget: null, lastTargetAt: 0, denied: [], mv: null, lastDigOut: 0, lastDiag: 0, bad: new Map(), mineFail: 0, exploreDir: null, ignoreMob: new Map(), hold: false, running: false, task: 'Siaga', kills: 0, last: null, cool: {}, stuck: 0, sig: '', gearAt: 0, waitStart: null, aiPlan: null, claimed: [], lastClaimAt: 0 };

  /* ---------- helper dasar ---------- */
  const names = list => list.map(n => mc.blocksByName[n]).filter(Boolean).map(b => b.id);
  const logNames = mc.blocksArray.filter(b => /_log$/.test(b.name) && !b.name.startsWith('stripped_')).map(b => b.name);
  const items = () => { try { return bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []; } catch { return []; } };
  const total = f => items().filter(f).reduce((n, i) => n + i.count, 0);
  const have = n => total(i => i.name === n);
  const haveEnd = s => total(i => i.name.endsWith(s));
  const hasAny = list => items().some(i => list.includes(i.name));
  const alive = () => S.running && bot.entity && bot.health > 0;
  const hu = createHuman(bot, () => bot.entity && bot.health > 0);
  const dist = e => e.position.distanceTo(bot.entity.position);
  const breath = () => sleep(hu.rand(15, 80));
  // Ringkas pesan error teknis supaya log AI mudah dibaca.
  function shortErr(m) {
    const t = String(m || 'tidak diketahui');
    if (/No path/i.test(t)) return 'tidak ada jalur ke target';
    if (/Took to long|think/i.test(t)) return 'jalur terlalu rumit';
    if (/Path was stopped|path_reset|goal changed/i.test(t)) return 'jalur dibatalkan';
    if (/terjebak|macet/i.test(t)) return 'bot terjebak / tidak bergerak';
    if (/abort/i.test(t)) return 'penggalian dibatalkan';
    return t.slice(0, 70);
  }

  // Catat kegagalan gerak; 3x dalam 2 menit (atau kegagalan berat) = minta bantuan AI pilot.
  function askHelp(reason, now3 = false) {
    const now = Date.now();
    S.helpHits = (S.helpHits || []).filter(t => now - t < 120000);
    S.helpHits.push(now);
    if ((now3 || S.helpHits.length >= 3) && !S.needHelp) { S.needHelp = { reason: String(reason).slice(0, 80), at: now }; S.helpHits = []; }
  }

  function mobs(set, range) {
    return Object.values(bot.entities)
      .filter(e => e && e !== bot.entity && e.position && set.has(String(e.name).toLowerCase()) && dist(e) < range)
      .sort((a, b) => dist(a) - dist(b));
  }

  // Zona klaim disimpan sementara (30 menit) dalam memori. Ditandai saat server menolak aksi bot:
  // lewat pesan penolakan, atau blok yang baru dihancurkan muncul kembali. Radius membesar kalau
  // penolakan terjadi lagi di dekat tepi zona (klaim ternyata lebih luas).
  function inClaim(pos, margin = 0) {
    if (!pos) return false;
    const now = Date.now();
    S.claimed = S.claimed.filter(q => q.until > now);
    return S.claimed.some(q => Math.abs(pos.x - q.x) <= q.r + margin && Math.abs(pos.z - q.z) <= q.r + margin);
  }
  function markClaimed(pos, reason = 'server menolak aksi di area terproteksi') {
    if (!pos) return false;
    const now = Date.now();
    if (S.leaving && now - S.lastMarkAt < 5000) return true; // pesan penolakan beruntun: cukup sekali
    S.lastMarkAt = now;
    // Pakai blok yang baru dicoba (lebih akurat daripada posisi bot).
    const p = S.lastTarget && now - S.lastTargetAt < 10000 ? S.lastTarget : pos;
    const x = Math.floor(p.x), z = Math.floor(p.z);
    S.claimed = S.claimed.filter(q => q.until > now);
    const ex = S.claimed.find(q => Math.abs(q.x - x) <= q.r + 6 && Math.abs(q.z - z) <= q.r + 6);
    if (ex) { ex.r = Math.min(45, ex.r + 7); ex.until = now + 30 * 60 * 1000; }
    else S.claimed.push({ x, z, r: 10, until: now + 30 * 60 * 1000 });
    S.claimed = S.claimed.slice(-30);
    S.leaving = true; S.leaveTries = 0;
    S.task = 'Menjauh dari tanah klaim';
    say('sys', `Tanah klaim terdeteksi di sekitar ${x}, ${z} (${String(reason).slice(0, 90)}). Bot pergi mencari area lain.`);
    try { bot.pathfinder && bot.pathfinder.setGoal(null); } catch {}
    return true;
  }
  function isClaimMessage(text) {
    const t = String(text || '').toLowerCase();
    const hit = /(you (?:do not|don't|cannot|can't) (?:have (?:build |break |place )?permission|build|break|place|interact|mine)|(?:do not|don't) have (?:build |break )?permission|not (?:allowed|permitted) (?:to|here)|protected (?:area|land|region|chunk)|(?:land|area|region|chunk|plot) (?:is|has been|was) (?:claimed|protected|owned)|claimed (?:by|land|area|territory)|cannot (?:break|mine|build|place) (?:here|that|this)|sorry, but you can'?t|no permission|griefprevention|wilayah ini (?:diklaim|dilindungi)|tanah ini (?:diklaim|dilindungi)|tidak (?:memiliki|punya|boleh).{0,40}(?:izin|membangun|menghancurkan|menambang))/.test(t);
    // Hanya dihitung kalau bot barusan menambang/memasang, supaya chat pemain tidak salah dianggap penolakan.
    return hit && S.running && Date.now() - S.lastTargetAt < 10000;
  }

  // Keluar dari area klaim: jalan menjauh dari pusat klaim (tanpa menggali), lalu menjelajah searah.
  async function leaveClaim() {
    S.leaving = false;
    const now = Date.now(), p = bot.entity.position;
    const zone = S.claimed.filter(q => q.until > now)
      .sort((a, b) => Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b.x - p.x, b.z - p.z))[0];
    if (!zone) return false;
    let ang = Math.atan2(p.z - zone.z, p.x - zone.x);
    if (Math.abs(p.x - zone.x) < 1 && Math.abs(p.z - zone.z) < 1) ang = Math.random() * Math.PI * 2;
    S.task = 'Menjauh dari tanah klaim';
    const mv = S.mv, oldDig = mv ? mv.canDig : null;
    if (mv) mv.canDig = false; // jangan menggali blok di dalam klaim saat keluar
    try {
      for (let i = 0; i < 4 && alive(); i++) {
        const a = ang + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * 0.7;
        const d = zone.r + 14;
        try { await goto(new goals.GoalXZ(Math.round(zone.x + Math.cos(a) * d), Math.round(zone.z + Math.sin(a) * d)), 35000); S.exploreDir = a; break; }
        catch { if (!inClaim(bot.entity.position, 2)) break; }
      }
    } finally { if (mv && oldDig !== null) mv.canDig = oldDig; }
    if (inClaim(bot.entity.position, 2)) {
      if (++S.leaveTries < 5) S.leaving = true; // coba lagi di putaran berikut
      else { S.leaveTries = 0; say('err', 'Tidak berhasil keluar dari area klaim setelah 5 kali coba; lanjut seperti biasa.'); }
    } else { S.leaveTries = 0; say('sys', 'Sudah keluar dari area klaim; lanjut mencari sumber daya di tempat lain.'); }
    return true;
  }

  // Kondisi sekitar bot, untuk diagnosa kalau bot tidak bisa bergerak.
  function surroundings() {
    const f = bot.entity.position.floored();
    const solid = b => !!b && b.boundingBox === 'block';
    const open = [[1, 0], [-1, 0], [0, 1], [0, -1]]
      .filter(([x, z]) => !solid(bot.blockAt(f.offset(x, 0, z))) && !solid(bot.blockAt(f.offset(x, 1, z)))).length;
    const nm = o => { const b = bot.blockAt(f.offset(o[0], o[1], o[2])); return b ? b.name : '?'; };
    return { open, feet: nm([0, 0, 0]), head: nm([0, 1, 0]), below: nm([0, -1, 0]), pos: `${f.x},${f.y},${f.z}` };
  }

  // Bot terkurung di antara blok (tidak ada sisi yang kosong): gali keluar.
  async function digOut() {
    if (Date.now() - S.lastDigOut < 20000) return false;
    S.lastDigOut = Date.now();
    const f = bot.entity.position.floored();
    for (const [x, z] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      for (const y of [1, 0]) {
        const b = bot.blockAt(f.offset(x, y, z));
        if (b && b.boundingBox === 'block' && b.diggable !== false && !inClaim(b.position)) {
          try { await equipBest(b); await bot.dig(b, true); } catch { /* coba sisi lain */ }
        }
      }
      const a = bot.blockAt(f.offset(x, 0, z)), c = bot.blockAt(f.offset(x, 1, z));
      if (a && c && a.boundingBox === 'empty' && c.boundingBox === 'empty') { say('sys', 'Bot terkurung di antara blok; menggali jalan keluar.'); return true; }
    }
    return false;
  }

  async function goto(goal, ms, quiet = false) {
    if (!bot.pathfinder) throw new Error('Pathfinder belum siap');
    if (goal && Number.isFinite(goal.x) && Number.isFinite(goal.z) && inClaim({ x: goal.x, z: goal.z }, 1)) throw new Error('target berada di area klaim');
    // Batas waktu menyesuaikan jarak: dekat = cepat menyerah, jauh = diberi waktu cukup.
    if (!ms) {
      const d = goal && Number.isFinite(goal.x) && Number.isFinite(goal.z)
        ? Math.hypot(goal.x - bot.entity.position.x, goal.z - bot.entity.position.z) : 20;
      ms = Math.max(8000, Math.min(45000, 7000 + d * 700));
    }
    const startAt = Date.now();
    let pathReady = false;        // true setelah pathfinder selesai menghitung jalur
    let last = bot.entity.position.clone();
    let lastProgress = Date.now();
    let jumpUntil = 0, retries = 0, finished = false, jumpTimer = null, abortFn = null;
    const aborted = new Promise((_, reject) => { abortFn = reject; });
    aborted.catch(() => {});
    const onPath = r => {
      if (!r) return;
      if (r.status === 'noPath') abortFn(new Error('No path to the goal'));
      else if (r.status === 'success' || r.status === 'partial' || r.status === 'timeout') pathReady = true;
    };
    bot.on('path_update', onPath);
    const pathPromise = bot.pathfinder.goto(goal);
    pathPromise.catch(() => {});
    const monitor = setInterval(() => {
      if (!alive() || !bot.entity) return;
      const now = Date.now(), pos = bot.entity.position;
      if (pos.distanceTo(last) >= 0.22) { last = pos.clone(); lastProgress = now; retries = 0; return; }
      // Jalur masih dihitung (CPU lambat): tunggu, jangan diganggu / dihitung ulang.
      if (!pathReady) {
        lastProgress = now;
        if (now - startAt > 20000) abortFn(new Error('jalur terlalu rumit, perhitungan lambat'));
        return;
      }
      if (retries >= 3 && now - lastProgress > 2000) { abortFn(new Error('terjebak, bot tidak bergerak')); return; }
      if (now - lastProgress > 700 && now >= jumpUntil && retries < 4) {
        retries++; lastProgress = now; jumpUntil = now + 800;
        try {
          const yaw = bot.entity.yaw || 0;
          const feet = bot.entity.position.floored();
          const ob = bot.blockAt(feet.offset(Math.round(-Math.sin(yaw)), 0, Math.round(-Math.cos(yaw))));
          const hc = bot.blockAt(feet.offset(Math.round(-Math.sin(yaw)), 2, Math.round(-Math.cos(yaw))));
          if (bot.entity.onGround !== false && ob && ob.boundingBox === 'block' && hc && hc.boundingBox === 'empty') {
            bot.setControlState('jump', true);
            clearTimeout(jumpTimer);
            jumpTimer = setTimeout(() => { try { bot.setControlState('jump', false); } catch {} }, 420);
          }
        } catch {}
      }
    }, 300);
    let timer;
    const timeout = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('jalur macet / target tidak terjangkau')), ms); });
    try {
      await Promise.race([pathPromise, timeout, aborted]);
      finished = true;
    } catch (e) {
      if (/terjebak/.test(String(e.message)) && alive()) {
        const sr = surroundings();
        if (Date.now() - S.lastDiag > 30000) { S.lastDiag = Date.now(); say('err', `Diagnosa gerak: posisi ${sr.pos} | sisi bebas ${sr.open}/4 | kaki ${sr.feet} | kepala ${sr.head} | bawah ${sr.below}`); }
        if (sr.open === 0) await digOut();
      }
      if (!quiet && alive() && !/klaim/.test(String(e.message))) askHelp(shortErr(e.message));
      throw e;
    } finally {
      clearTimeout(timer); clearTimeout(jumpTimer); clearInterval(monitor);
      try { bot.removeListener('path_update', onPath); } catch {}
      try { bot.setControlState('jump', false); } catch {}
      if (!finished) { try { bot.pathfinder.setGoal(null); } catch {} }
    }
  }

  // Jalan dulu TANPA menggali (pencarian jalur jauh lebih cepat & andal). Kalau gagal karena jalur,
  // coba sekali lagi dengan izin menggali. Ini mengurangi "jalur terlalu rumit" / "terjebak".
  async function gotoSmart(goal, ms) {
    const mv = S.mv;
    if (!mv) return goto(goal, ms);
    const old = mv.canDig;
    let first;
    mv.canDig = false;
    try { await goto(goal, ms, true); mv.canDig = old; return; }
    catch (e) { first = e; }
    mv.canDig = old;
    if (!alive() || /klaim|dibatalkan|Path was stopped|goal was changed/i.test(String(first.message))) throw first;
    mv.canDig = true;
    try { await goto(goal, ms); } finally { mv.canDig = old; }
  }

  /* ---------- blok: ambil, pasang, kumpulkan drop ---------- */
  async function equipBest(block) {
    let best = null;
    let bestT = block.digTime(bot.heldItem ? bot.heldItem.type : null, false, false, false);
    for (const it of items()) {
      if (!/(pickaxe|axe|shovel|hoe)$/.test(it.name) || it.name === 'golden_shovel' || it.name.startsWith('golden_')) continue;
      const t = block.digTime(it.type, false, false, false);
      if (t < bestT) { best = it; bestT = t; }
    }
    if (best) await bot.equip(best, 'hand');
  }

  function nearbyDrops(range = 8) {
    return Object.values(bot.entities).filter(e => e && e.position && String(e.name).toLowerCase() === 'item' && dist(e) < range);
  }
  async function collectDrops() {
    await sleep(hu.rand(80, 160));
    for (let i = 0; i < 8 && alive(); i++) {
      const it = nearbyDrops(7)[0];
      if (!it) return;
      try { await goto(new goals.GoalNear(it.position.x, it.position.y, it.position.z, 0.8), 5000); } catch { return; }
      await sleep(hu.rand(30, 80));
    }
  }

  /* ---------- pemilihan target & penambangan massal ---------- */
  const keyOf = p => `${Math.floor(p.x)},${Math.floor(p.y)},${Math.floor(p.z)}`;
  function isBad(p) {
    const k = keyOf(p), t = S.bad.get(k);
    if (!t) return false;
    if (t < Date.now()) { S.bad.delete(k); return false; }
    return true;
  }
  function markBad(p, ms = 150000) {
    S.bad.set(keyOf(p), Date.now() + ms);
    if (S.bad.size > 300) for (const [k, t] of S.bad) if (t < Date.now()) S.bad.delete(k);
  }
  const SIDES = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const exposed = b => SIDES.some(([x, y, z]) => { const n = bot.blockAt(b.position.offset(x, y, z)); return !!n && n.boundingBox === 'empty'; });

  // Cari beberapa kandidat, urutkan dari yang paling murah dicapai (dekat, terbuka, tidak terlalu tinggi).
  function findTargets(list, maxDist = 48, count = 24) {
    const ids = names(list);
    if (!ids.length) return [];
    const eye = bot.entity.position;
    // Cari bertahap (dekat dulu) supaya tidak membebani CPU hosting yang lambat.
    for (const radius of [...new Set([Math.min(20, maxDist), Math.min(36, maxDist), maxDist])]) {
      const out = bot.findBlocks({ matching: ids, maxDistance: radius, count })
        .filter(p => !isBad(p) && !inClaim(p))
        .map(p => bot.blockAt(p)).filter(Boolean)
        .map(b => {
          const dy = b.position.y - eye.y;
          return { b, cost: b.position.distanceTo(eye) + (exposed(b) ? 0 : 10) + (dy > 0 ? dy * 1.5 : -dy * 0.8) };
        })
        .sort((x, y) => x.cost - y.cost).map(x => x.b);
      if (out.length) return out;
    }
    return [];
  }

  const reachGoal = b => goals.GoalGetToBlock
    ? new goals.GoalGetToBlock(b.position.x, b.position.y, b.position.z)
    : new goals.GoalNear(b.position.x, b.position.y, b.position.z, 2);

  async function waitGone(pos, name, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { const a = bot.blockAt(pos); if (!a || a.name !== name) return true; await sleep(100); }
    const a = bot.blockAt(pos);
    return !a || a.name !== name;
  }

  // Tambang satu blok. true = berhasil, 'gone' = blok sudah hilang, 'claim' = server menolak (tanah klaim),
  // selain itu = alasan gagal (disertai jarak / selisih tinggi untuk diagnosa).
  async function mineOne(b) {
    const bp = b.position;
    const ctx = () => { try { const e = bot.entity.position; return ` [jarak ${e.distanceTo(bp.offset(0.5, 0.5, 0.5)).toFixed(1)}, dy ${Math.round(bp.y - e.y)}]`; } catch { return ''; } };
    try {
      let cur = bot.blockAt(bp);
      if (!cur || cur.name !== b.name) return 'gone';
      // Jangkauan wajar seperti pemain: dekat (<= 3.3 blok); blok di atas kepala boleh sampai 4.3.
      const inReach = () => {
        const eye = bot.entity.position.offset(0, 1.62, 0), c = cur.position.offset(0.5, 0.5, 0.5);
        return eye.distanceTo(c) <= (c.y - eye.y > 1 ? 4.3 : 3.3) && bot.canDigBlock(cur);
      };
      if (!inReach()) {
        try { await gotoSmart(reachGoal(cur)); }
        catch (e1) {
          if (!alive() || /klaim|dibatalkan|Path was stopped|goal was changed/i.test(String(e1.message))) throw e1;
          // cadangan: cukup berdiri dalam 2 blok dari target (lebih longgar daripada "tepat di sebelahnya")
          await gotoSmart(new goals.GoalNear(bp.x, bp.y, bp.z, 2));
        }
        cur = bot.blockAt(bp);
        if (!cur || cur.name !== b.name) return 'gone';
        if (!inReach()) return 'blok tidak terjangkau dari posisi bot' + ctx();
      }
      await equipBest(cur);
      await hu.think(15, 70);
      await hu.aimAtBlock(cur, 300);
      if (!alive()) return 'bot berhenti';
      // Bidik terverifikasi. Kalau meleset TIDAK fatal: bot.dig tetap membidik pusat blok sendiri.
      let face = await moves.faceBlock(cur);
      if (!face.ok && face.blocker && /_leaves$|^(short_grass|grass|tall_grass|fern|large_fern|vine|snow|dead_bush)$/.test(face.blocker.name)) {
        try { await bot.dig(face.blocker, true); } catch { /* lanjut */ }
        face = await moves.faceBlock(cur);
      }
      if (!face.ok) S.stats.softFace++;
      S.lastTarget = bp.clone(); S.lastTargetAt = Date.now();
      for (let attempt = 0; attempt < 2; attempt++) {
        try { await bot.dig(cur, true); break; }
        catch (e) {
          if (attempt === 1 || !/abort|interrupt|stopped/i.test(String(e.message))) throw e;
          await sleep(200);
          cur = bot.blockAt(bp);
          if (!cur || cur.name !== b.name) return 'gone';
        }
      }
      // Server yang melindungi tanah akan membatalkan: blok yang dihancurkan muncul lagi (beri waktu untuk ping tinggi).
      if (!(await waitGone(bp, b.name, 1500))) {
        const now = Date.now();
        S.denied = S.denied.filter(d => now - d.t < 60000);
        S.denied.push({ x: bp.x, z: bp.z, t: now });
        const near = S.denied.filter(d => Math.abs(d.x - bp.x) <= 12 && Math.abs(d.z - bp.z) <= 12).length;
        markBad(bp, 120000);
        if (near >= 3) { S.denied = []; markClaimed(bp, 'blok yang dihancurkan muncul kembali 3x (ditolak server)'); return 'claim'; }
        return 'ditolak server (blok muncul kembali)' + ctx();
      }
      return true;
    } catch (e) {
      if (isClaimMessage(e.message)) { markClaimed(bp, e.message); return 'claim'; }
      return shortErr(e.message) + ctx();
    }
  }

  // Kandidat di sekitar satu titik (untuk menebang satu pohon sampai habis): dari bawah ke atas.
  function sweepTargets(list, center, r) {
    const ids = names(list);
    if (!ids.length) return [];
    const me = bot.entity.position;
    return bot.findBlocks({ point: center, matching: ids, maxDistance: r + 8, count: 64 })
      .filter(q => Math.abs(q.x - center.x) <= r && Math.abs(q.z - center.z) <= r && !isBad(q) && !inClaim(q))
      .map(q => bot.blockAt(q)).filter(Boolean)
      .sort((a, c) => (a.position.y - c.position.y) * 3 + (a.position.distanceTo(me) - c.position.distanceTo(me)));
  }

  // Tambang beberapa blok sejenis sekaligus (hemat jalan), kumpulkan drop di akhir.
  // sweep > 0: tambang SEMUA blok sejenis dalam radius itu dari blok pertama (tebang pohon sampai habis),
  // tidak berhenti di jumlah 'want'.
  // Hasil: 'ok' ada yang berhasil, 'none' tidak ada target, 'fail' gagal 5x berturut-turut, 'busy' lainnya.
  async function mineBatch(list, label, want, counter, maxBlocks = 8, sweep = 0) {
    let mined = 0, center = null;
    while (alive() && mined < maxBlocks && (sweep || counter() < want)) {
      if (S.hold) { await sleep(300); continue; }
      if (mined && mobs(HOSTILE, 6).length) break; // ada musuh: biarkan handleDanger bekerja dulu
      const t = (sweep && center) ? sweepTargets(list, center, sweep)[0] : findTargets(list, mined ? 10 : 48, 12)[0];
      if (!t) { if (!mined) return 'none'; break; }
      if (sweep && !center) center = t.position.clone();
      S.task = sweep ? `${label} (${mined} blok)` : `${label} (${counter()}/${want})`;
      const r = await mineOne(t);
      if (r === true) { mined++; S.mineFail = 0; S.stats.ok++; continue; }
      if (r === 'gone') continue;
      if (r === 'claim') return 'busy'; // tanah klaim: tick berikutnya menjalankan leaveClaim()
      if (sweep && /tidak terjangkau/.test(r)) { markBad(t.position, 300000); continue; } // log terlalu tinggi: lewati, bukan kegagalan
      S.stats.fail++;
      { const key = String(r).replace(/\s*\[.*$/, '').slice(0, 42); S.stats.reasons[key] = (S.stats.reasons[key] || 0) + 1; }
      markBad(t.position, /jalur|terjebak|rumit/.test(r) ? 60000 : 150000);
      S.mineFail++;
      say('err', `Menambang gagal (${Math.min(S.mineFail, 5)}/5): ${r}`);
      if (S.mineFail >= 5) { S.mineFail = 0; askHelp('menambang gagal 5x berturut-turut', true); return 'fail'; }
      await breath();
    }
    if (mined) { await collectDrops(); if (hu.chance(0.08)) await hu.glance(); }
    return mined ? 'ok' : 'busy';
  }

  // Pasang crafting_table/furnace di sel bersebelahan yang dihadapi bot (bot memutar badan menghadapnya).
  function placeItem(name) { return moves.placeFront(name); }

  async function placeWithRetry(name) {
    for (let i = 0; i < 3 && alive(); i++) {
      const r = await placeItem(name);
      if (r) return r;
      const p = bot.entity.position, a = Math.random() * Math.PI * 2; // pindah sedikit lalu coba lagi
      try { await goto(new goals.GoalXZ(Math.round(p.x + Math.cos(a) * 4), Math.round(p.z + Math.sin(a) * 4)), 6000); } catch { /* coba lagi */ }
    }
    return null;
  }

  /* ---------- craft ---------- */
  async function craft(name, n, table) {
    const it = mc.itemsByName[name];
    if (!it) return false;
    const rec = bot.recipesFor(it.id, null, 1, table || null)[0];
    if (!rec) return false;
    try { await sleep(hu.rand(120, 300)); await bot.craft(rec, n, table || undefined); return true; }
    catch (e) { say('sys', `Craft ${name} gagal: ${e.message}`); return false; }
  }

  async function makePlanks(need) {
    for (const log of items().filter(i => /_log$/.test(i.name))) {
      const pl = mc.itemsByName[log.name.replace(/_log$/, '_planks')];
      if (!pl) continue;
      const rec = bot.recipesFor(pl.id, null, 1, null)[0];
      if (!rec) continue;
      try { await bot.craft(rec, Math.min(log.count, Math.ceil(need / 4)), undefined); return true; } catch { /* coba jenis lain */ }
    }
    return false;
  }

  async function ensureSticks(n) {
    let guard = 0;
    while (have('stick') < n && guard++ < 4) {
      if (haveEnd('_planks') < 2 && !(await makePlanks(4))) return false;
      if (!(await craft('stick', 1))) return false;
    }
    return have('stick') >= n;
  }

  // Dekati blok; kalau bot terjebak di lubang jauh di bawahnya, buat tangga naik dulu lalu coba lagi.
  async function reachOrClimb(blk) {
    const goal = () => new goals.GoalNear(blk.position.x, blk.position.y, blk.position.z, 2);
    try { await gotoSmart(goal(), 15000); }
    catch (e) {
      if (blk.position.y - bot.entity.position.y < 2) throw e;
      say('sys', 'Bot berada di lubang; membuat tangga naik ke permukaan.');
      await moves.escapeUp(blk.position.y);
      await gotoSmart(goal(), 15000);
    }
  }

  async function getTable() {
    let tb = bot.findBlock({ matching: names(['crafting_table']), maxDistance: 24 });
    if (!tb) {
      if (!have('crafting_table')) {
        if (haveEnd('_planks') < 4 && !(await makePlanks(4))) return null;
        if (!(await craft('crafting_table', 1))) return null;
      }
      tb = await placeWithRetry('crafting_table');
      if (!tb) return null;
    }
    await reachOrClimb(tb);
    return tb;
  }

  /* ---------- furnace ---------- */
  async function getFurnace() {
    let fb = bot.findBlock({ matching: names(['furnace']), maxDistance: 24 });
    if (!fb) {
      if (!have('furnace')) {
        if (have('cobblestone') < 8) return null;
        const tb = await getTable();
        if (!tb || !(await craft('furnace', 1, tb))) return null;
      }
      fb = await placeWithRetry('furnace');
      if (!fb) return null;
    }
    await reachOrClimb(fb);
    return fb;
  }

  function pickFuel(n) {
    const coal = items().find(i => i.name === 'coal' || i.name === 'charcoal');
    if (coal) return { item: coal, count: Math.min(coal.count, Math.ceil(n / 8)) };
    const need = Math.ceil(n / 1.5);
    const planks = items().find(i => i.name.endsWith('_planks') && i.count >= need);
    if (planks) return { item: planks, count: need };
    const log = items().find(i => /_log$/.test(i.name));
    if (log) return { item: log, count: Math.min(log.count, need) };
    return null;
  }

  async function smeltItem(name, want) {
    const fb = await getFurnace();
    if (!fb) return false;
    let furnace;
    try { furnace = await bot.openFurnace(fb); } catch { return false; }
    try {
      if (furnace.outputItem()) await furnace.takeOutput();
      const input = items().find(i => i.name === name);
      if (!input) return true;
      const n = Math.min(input.count, want);
      const fuel = pickFuel(n);
      if (!fuel) { say('sys', 'Furnace: tidak ada bahan bakar'); return false; }
      await furnace.putFuel(fuel.item.type, null, fuel.count);
      await furnace.putInput(input.type, null, n);
      S.task = `Memasak ${name.replace(/_/g, ' ')}`;
      const end = Date.now() + n * 10500 + 1500;
      while (alive() && Date.now() < end) {
        if (mobs(HOSTILE, 8).length) break;
        const out = furnace.outputItem();
        if (out && out.count >= n) break;
        await sleep(1000);
      }
      if (furnace.outputItem()) await furnace.takeOutput();
    } catch (e) {
      say('sys', 'Furnace: ' + e.message);
      return false;
    } finally { try { furnace.close(); } catch { /* sudah tertutup */ } }
    return true;
  }

  /* ---------- makan dan berburu ---------- */
  function foodItems() {
    const known = /^(apple|baked_potato|beetroot|beetroot_soup|bread|carrot|chorus_fruit|cooked_beef|cooked_chicken|cooked_cod|cooked_mutton|cooked_porkchop|cooked_rabbit|cooked_salmon|cookie|dried_kelp|enchanted_golden_apple|glow_berries|golden_apple|golden_carrot|honey_bottle|melon_slice|mushroom_stew|potato|pumpkin_pie|rabbit_stew|sweet_berries|beef|porkchop|mutton|rabbit|cod|salmon|chicken|cooked_.*)$/;
    return items().filter(i => {
      const f = mc.foods && mc.foods[i.type];
      return !BAD_FOOD.has(i.name) && (!!f || known.test(i.name));
    }).sort((a, b) => {
      const fa = mc.foods && mc.foods[a.type];
      const fb = mc.foods && mc.foods[b.type];
      return (fb && fb.foodPoints || 1) - (fa && fa.foodPoints || 1);
    });
  }
  async function eat(force = false) {
    // Pakai modul auto eat bersama: makan sampai penuh, tahan timeout, pilih makanan pas.
    if (ae) {
      if (typeof bot.food !== 'number' || bot.food >= 20) return false;
      const r = await ae.eatNow();
      return !!(r && r.ok);
    }
    if (!force && (typeof bot.food !== 'number' || bot.food >= 18)) return false;
    const candidates = foodItems();
    // Utamakan makanan matang. Daging mentah hanya dipakai ketika lapar berat.
    const f = candidates.find(i => !RAW.test(i.name)) || (bot.food <= 16 ? candidates.find(i => RAW.test(i.name) && i.name !== 'chicken') : null) || (bot.food <= 8 ? candidates.find(i => i.name === 'chicken') : null);
    if (!f) { say('sys', 'Makan: tidak ada makanan aman di inventory.'); return false; }
    S.task = 'Makan ' + f.name.replace(/_/g, ' ');
    try {
      await bot.equip(f, 'hand');
      await sleep(250);
      await bot.consume();
      await sleep(250);
      say('sys', `Berhasil makan ${f.name.replace(/_/g, ' ')}; hunger ${Math.round(bot.food || 0)}/20.`);
      return true;
    } catch (e) {
      say('err', `Gagal makan ${f.name}: ${e.message}`);
      return false;
    }
  }

  async function equipWeapon() {
    for (const n of SWORDS) {
      const it = items().find(i => i.name === n);
      if (!it) continue;
      if (!bot.heldItem || bot.heldItem.name !== n) await bot.equip(it, 'hand');
      return;
    }
  }
  async function equipArmor() {
    for (const [piece, slot] of Object.entries(ARMOR)) {
      const c = items().filter(i => i.name.endsWith('_' + piece))
        .sort((a, b) => TIERS.findIndex(t => a.name.startsWith(t)) - TIERS.findIndex(t => b.name.startsWith(t)));
      if (c.length) { try { await bot.equip(c[0], slot); } catch { /* slot terisi */ } }
    }
  }

  async function attackLoop(target, maxMs) {
    const end = Date.now() + maxMs;
    while (alive() && Date.now() < end && bot.entities[target.id]) {
      if (S.hold) { await sleep(250); continue; } // sedang makan
      if (dist(target) > 3.2) {
        bot.pathfinder.setGoal(new goals.GoalFollow(target, 2), true);
        await sleep(250);
      } else {
        bot.pathfinder.setGoal(null);
        try { await hu.aimAtEntity(target, 320); if (bot.entities[target.id]) bot.attack(target); } catch { /* target hilang */ }
        await sleep(hu.attackGap());
      }
    }
    bot.pathfinder.setGoal(null);
    if (!bot.entities[target.id]) S.kills++;
  }

  async function flee(from, ms) {
    bot.pathfinder.setGoal(new goals.GoalInvert(new goals.GoalFollow(from, 10)), true);
    await sleep(ms);
    bot.pathfinder.setGoal(null);
  }

  async function hunt() {
    const target = mobs(ANIMALS, 48)[0];
    if (!target) return false;
    S.task = 'Berburu ' + target.name;
    await equipWeapon();
    await attackLoop(target, 20000);
    await collectDrops();
    return true;
  }

  async function handleDanger() {
    const now = Date.now();
    const hs = mobs(HOSTILE, 12).filter(e => (S.ignoreMob.get(e.id) || 0) < now);
    if (!hs.length) return false;
    const t = hs[0];
    if (bot.health < 8) {
      if (await eat()) return true;
      if (bot.health < 6) { S.task = 'Kabur dari ' + t.name; await flee(t, 4000); return true; }
    }
    if (String(t.name) === 'creeper' && dist(t) < 6 && bot.health < 14) { S.task = 'Menjauh dari creeper'; await flee(t, 3500); return true; }
    S.task = 'Melawan ' + t.name;
    await equipWeapon();
    await attackLoop(t, 10000);
    // Musuh tak bisa dijangkau (mis. skeleton di seberang): abaikan 25 detik agar tidak mengejar terus.
    if (bot.entities[t.id]) S.ignoreMob.set(t.id, Date.now() + 25000);
    return true;
  }

  async function handleFood() {
    if (typeof bot.food !== 'number') return false;
    if (ae) {
      // Makan rutin dikerjakan autoeat.js (jalan sendiri). Di sini hanya jaring pengaman saat sangat lapar.
      if (bot.food <= 8 && !ae.state.eating && await eat()) return true;
      if (ae.state.eating) { await sleep(400); return true; }
    } else if ((bot.food <= 16 || (bot.health < 18 && bot.food < 20)) && await eat()) return true;
    const cooked = foodItems().filter(i => !RAW.test(i.name));
    if (!cooked.length && bot.food <= 16 && (S.cool.hunt || 0) < Date.now()) {
      if (await hunt()) return true;
      S.cool.hunt = Date.now() + 30000; // tidak ada hewan, coba lagi nanti
    }
    const raw = items().find(i => RAW.test(i.name));
    if (raw && raw.count >= 2 && (S.cool.cook || 0) < Date.now() && pickFuel(raw.count)) {
      const ok = await smeltItem(raw.name, raw.count);
      S.cool.cook = Date.now() + (ok ? 15000 : 120000);
      return ok;
    }
    return false;
  }

  /* ---------- tahapan kemajuan ---------- */
  // Ubah hasil mineBatch menjadi status tahap.
  const res = r => (r === 'none' ? 'stuck' : r === 'fail' ? 'fail' : 'busy');
  const cobbleCount = () => have('cobblestone') + have('cobbled_deepslate') + have('blackstone');

  // Tebang satu pohon sampai habis: semua log dalam radius 4 blok dari log pertama (dari bawah ke atas).
  function chop() {
    return mineBatch(logNames, 'Menebang pohon', Infinity, () => haveEnd('_log'), 40, 4);
  }

  // pastikan ada bahan bakar untuk n item: tambang batu bara kalau ada, kalau tidak tebang kayu
  async function gatherFuel(n) {
    if (pickFuel(n)) return 'ok';
    const c = await mineBatch(['coal_ore', 'deepslate_coal_ore'], 'Mencari bahan bakar (batu bara)', have('coal') + 3, () => have('coal'), 4);
    if (c === 'ok') return 'busy';
    return res(await chop(2));
  }

  async function stageWood() {
    const hasStoneOrBetter = hasAny(['stone_pickaxe','iron_pickaxe','diamond_pickaxe','netherite_pickaxe','stone_sword','iron_sword','diamond_sword','netherite_sword']);
    if (hasStoneOrBetter || (haveEnd('_pickaxe') > 0 && haveEnd('_sword') > 0)) return 'done';
    const planks = haveEnd('_planks'), logs = haveEnd('_log');
    if (planks + logs * 4 < 16) return res(await chop(Math.max(1, Math.ceil((16 - planks - logs * 4) / 4))));
    S.task = 'Membuat alat kayu';
    if (planks < 10) return (await makePlanks(12)) ? 'busy' : 'stuck';
    if (!(await ensureSticks(4))) return 'stuck';
    const tb = await getTable();
    if (!tb) return res(await chop(2));
    if (!hasAny(['wooden_pickaxe','stone_pickaxe','iron_pickaxe','diamond_pickaxe','netherite_pickaxe'])) await craft('wooden_pickaxe', 1, tb);
    if (!hasAny(['wooden_sword','stone_sword','iron_sword','diamond_sword','netherite_sword'])) await craft('wooden_sword', 1, tb);
    return 'busy';
  }

  async function stageStone() {
    if (haveEnd('_pickaxe') === 0) return 'stuck';
    const pick = hasAny(STONE_PICKS), sword = hasAny(STONE_SWORDS);
    if (pick && sword) return 'done';
    if (cobbleCount() < 13) { // 3 kapak + 2 pedang + 8 furnace
      return res(await mineBatch(['stone', 'cobblestone', 'deepslate'], 'Menambang batu', 13, cobbleCount, 13));
    }
    S.task = 'Membuat alat batu';
    if (!(await ensureSticks(3))) return res(await chop(2));
    const tb = await getTable();
    if (!tb) return res(await chop(2));
    if (!pick) await craft('stone_pickaxe', 1, tb);
    if (!sword) await craft('stone_sword', 1, tb);
    return 'busy';
  }

  async function stageIron() {
    if (hasAny(IRON_PICKS) && hasAny(['iron_sword', 'diamond_sword', 'netherite_sword'])) return 'done';
    if (!hasAny(STONE_PICKS)) return 'stuck';
    const rawName = mc.itemsByName.raw_iron ? 'raw_iron' : 'iron_ore';
    const ironCount = () => have(rawName) + have('iron_ingot');
    if (ironCount() < 5) return res(await mineBatch(['iron_ore', 'deepslate_iron_ore'], 'Menambang besi', 5, ironCount, 8));
    if (have(rawName) > 0) {
      const f = await gatherFuel(have(rawName));
      if (f !== 'ok') return f;
      return (await smeltItem(rawName, have(rawName))) ? 'busy' : 'stuck';
    }
    S.task = 'Membuat alat besi';
    if (!(await ensureSticks(3))) return res(await chop(2));
    const tb = await getTable();
    if (!tb) return res(await chop(2));
    if (!hasAny(IRON_PICKS)) await craft('iron_pickaxe', 1, tb);
    if (!hasAny(['iron_sword', 'diamond_sword', 'netherite_sword'])) await craft('iron_sword', 1, tb);
    return 'busy';
  }

  const STAGES = [['kayu', stageWood], ['batu', stageStone], ['besi', stageIron]];

  async function progression() {
    for (const [key, fn] of STAGES) {
      if ((S.cool[key] || 0) > Date.now()) continue;
      let r;
      try { r = await fn(); } catch (e) { say('err', `Tahap ${key}: ${shortErr(e.message)}`); r = 'fail'; }
      if (r === 'done') continue;
      if (r === 'busy') {
        const sig = items().map(i => i.name + i.count).join(',');
        S.stuck = sig === S.sig ? S.stuck + 1 : 0;
        S.sig = sig;
        if (S.stuck >= 5) {
          S.cool[key] = Date.now() + 60000;
          S.stuck = 0;
          say('err', `Tahap ${key} tidak ada kemajuan, istirahat 1 menit lalu cari area lain`);
          askHelp(`tahap ${key} tidak ada kemajuan`, true);
        }
        return true;
      }
      // 'stuck' = bahan tidak ketemu, 'fail' = gagal berulang. Cooldown pendek lalu menjelajah ke area baru.
      S.cool[key] = Date.now() + (r === 'fail' ? 25000 : 15000);
      if (r === 'stuck') say('sys', `Tahap ${key}: bahan belum ditemukan di sekitar, menjelajah`);
      return false;
    }
    return false;
  }

  // Menjelajah ke satu arah yang konsisten (bukan acak kecil-kecil) supaya cepat menemukan area baru.
  async function wander() {
    // Di bawah tanah (mis. setelah menambang): naik ke permukaan dulu, berjalan jauh di dalam tambang sering macet.
    if (!moves.onSurface() && Date.now() - S.lastClimb > 15000) {
      S.lastClimb = Date.now();
      S.task = 'Naik ke permukaan';
      say('sys', 'Bot berada di bawah tanah; naik ke permukaan dulu.');
      if (await moves.escapeUp(null)) { say('sys', 'Sudah di permukaan.'); return; }
      say('err', 'Gagal naik ke permukaan; mencoba menjelajah dari sini.');
    }
    S.task = 'Menjelajah mencari sumber daya';
    if (S.exploreDir == null) S.exploreDir = Math.random() * Math.PI * 2;
    for (let attempt = 0; attempt < 4 && alive(); attempt++) {
      const p = bot.entity.position.clone();
      const a = S.exploreDir + (Math.random() - 0.5);
      const r = 18 + Math.random() * 14;
      const x = Math.round(p.x + Math.cos(a) * r), z = Math.round(p.z + Math.sin(a) * r);
      if (inClaim({ x, z }, 2)) { S.exploreDir += 1.3; continue; }
      try {
        await gotoSmart(new goals.GoalXZ(x, z), 22000);
        S.task = 'Memindai area baru';
        if (hu.chance(0.3)) await hu.glance();
        return;
      } catch (e) {
        if (bot.entity && bot.entity.position.distanceTo(p) >= 8) return; // sudah maju jauh, cukup
        S.exploreDir += 0.9 + Math.random();                              // arah tersumbat: putar
        say('err', `Jalur eksplorasi gagal (${attempt + 1}/4): ${shortErr(e.message)}`);
      }
    }
    await sleep(400);
  }

  /* ---------- arahan strategi AI (aksi dibatasi, bukan perintah bebas) ---------- */
  async function applyAiPlan() {
    const plan = S.aiPlan;
    if (!plan) return false;
    if (plan === 'eat') { S.aiPlan = null; return await eat(); }
    if (plan === 'defend') { S.aiPlan = null; return await handleDanger(); }
    if (plan === 'explore') { S.aiPlan = null; await wander(); return true; }
    if (plan === 'gather_wood') {
      S.aiPlan = null;
      if (haveEnd('_log') >= 8 || hasAny(['stone_pickaxe','iron_pickaxe','diamond_pickaxe','netherite_pickaxe'])) return false;
      const c = await chop();
      if (c === 'ok' || c === 'busy') return true;
      say('sys', 'AI: pohon belum ditemukan dalam jangkauan; menjelajah.');
      S.task = 'Mencari pohon untuk upgrade';
      await wander();
      return true;
    }
    if (plan === 'gather_stone') {
      // Jalankan tahap upgrade alat yang sebenarnya, bukan hanya berjalan ke satu blok.
      if (!hasAny(['wooden_pickaxe','stone_pickaxe','iron_pickaxe','diamond_pickaxe','netherite_pickaxe'])) {
        S.task = 'Menyiapkan pickaxe sebelum menambang batu';
        const r = await stageWood();
        if (r === 'busy') return true;
      }
      const r = await stageStone();
      if (r === 'busy') return true;
      if (r === 'done') { S.aiPlan = null; say('sys', 'AI: perlengkapan batu sudah cukup; target upgrade selesai.'); return false; }
      S.task = 'Mencari batu untuk upgrade';
      await wander();
      return true;
    }
    if (plan === 'gather_iron') {
      if (!hasAny(STONE_PICKS)) {
        S.task = 'Membuat pickaxe batu sebelum mencari besi';
        const r = await stageStone();
        if (r === 'busy') return true;
      }
      const r = await stageIron();
      if (r === 'busy') return true;
      if (r === 'done') { S.aiPlan = null; say('sys', 'AI: upgrade besi selesai.'); return false; }
      S.task = 'Mencari bijih besi';
      await wander();
      return true;
    }
    S.aiPlan = null;
    return false;
  }

  /* ---------- loop utama ---------- */
  async function tick() {
    if (!bot.entity) { await sleep(1000); return; }
    if (bot.game && bot.game.gameMode !== 'survival') {
      S.task = 'Menunggu mode survival';
      S.waitStart = S.waitStart || Date.now();
      if (Date.now() - S.waitStart > 60000) stop('bukan mode survival');
      await sleep(2000);
      return;
    }
    S.waitStart = null;
    if (S.hold) { await sleep(300); return; } // sedang makan / ditahan modul lain
    if (Date.now() - S.statsAt > 90000) {
      S.statsAt = Date.now();
      const st = S.stats;
      if (st.ok + st.fail > 0) {
        const top = Object.entries(st.reasons).sort((a, c) => c[1] - a[1]).slice(0, 3).map(([k, v]) => `${k} x${v}`).join(', ');
        say('sys', `Ringkasan 90 dtk: ${st.ok} blok berhasil, ${st.fail} gagal${top ? ' — alasan: ' + top : ''}${st.softFace ? `; bidik meleset ${st.softFace}x` : ''}`);
      }
      S.stats = { ok: 0, fail: 0, reasons: {}, softFace: 0 };
    }
    if (await handleDanger()) return;
    if (S.leaving && await leaveClaim()) return;
    if (await handleFood()) return;
    if (S.pilot) { await sleep(150); return; } // AI pilot sedang memegang kendali
    if (await applyAiPlan()) return;
    if (S.gearAt < Date.now()) { S.gearAt = Date.now() + 60000; await equipArmor(); }
    if (await progression()) return;
    await wander();
  }

  // Tahan / lanjutkan autopilot (dipakai autoeat.js saat bot sedang makan).
  function hold(on) {
    S.hold = !!on;
    if (on) {
      try { bot.pathfinder.setGoal(null); bot.clearControlStates(); if (bot.targetDigBlock) bot.stopDigging(); } catch { /* abaikan */ }
    }
  }
  const isDanger = () => mobs(HOSTILE, 7).length > 0;

  function stop(reason) {
    if (!S.running) return;
    S.running = false;
    S.task = 'Siaga';
    try { bot.pathfinder.setGoal(null); bot.clearControlStates(); } catch { /* bot sudah putus */ }
    say('sys', 'Survival berhenti' + (reason ? ': ' + reason : ''));
  }

  function start(delayMs) {
    if (S.running) return;
    S.running = true;
    const run = ++S.runId; // penanda putaran: loop lama berhenti sendiri kalau survival di-start ulang
    S.task = 'Memulai';
    S.kills = 0; S.cool = {}; S.stuck = 0; S.waitStart = null; S.gearAt = 0; S.hold = false; S.mineFail = 0; S.pilot = false; S.needHelp = null; S.helpHits = []; S.leaving = false; S.leaveTries = 0; S.denied = []; S.bad.clear(); S.ignoreMob.clear(); S.exploreDir = null;
    (async () => {
      if (delayMs) await sleep(delayMs);
      if (!S.running || S.runId !== run) return;
      S.last = bot.entity ? bot.entity.position.clone() : null;
      say('sys', 'Survival aktif');
      if (pilot) pilot.run().catch(e => say('err', 'AI pilot: ' + e.message));
      while (S.running && S.runId === run) {
        try { await tick(); }
        catch (e) {
          // Path berhenti karena sedang makan bukan error sungguhan.
          if (!(S.hold || /Path was stopped|path_reset|goal changed/i.test(String(e.message)))) say('err', 'Survival: ' + e.message);
          await sleep(S.hold ? 300 : 700);
        }
        if (bot.entity) S.last = bot.entity.position.clone();
        if (hu.chance(0.03)) await hu.glance(); else await breath();
      }
    })();
  }

  /* ---------- pengaman dunia ---------- */
  bot.on('death', () => { if (S.running) stop('bot mati, kembali ke spawn. Tekan Survival lagi untuk lanjut'); });
  bot.on('forcedMove', () => {
    if (S.running && S.last && bot.entity && bot.entity.position.distanceTo(S.last) > 120) stop('pindah dunia atau teleport jauh');
  });

  /* ---------- info untuk panel ---------- */
  function scan(r = 16) {
    const kinds = {
      Kayu: logNames, Batu: ['stone', 'cobblestone'], 'Batu bara': ['coal_ore', 'deepslate_coal_ore'],
      Besi: ['iron_ore', 'deepslate_iron_ore'], Emas: ['gold_ore', 'deepslate_gold_ore'],
      Berlian: ['diamond_ore', 'deepslate_diamond_ore'], Air: ['water'], Lava: ['lava'],
      Peti: ['chest'], 'Crafting table': ['crafting_table'], Furnace: ['furnace'],
    };
    const blocks = {};
    for (const [label, list] of Object.entries(kinds)) {
      const n = bot.findBlocks({ matching: names(list), maxDistance: r, count: 64 }).length;
      if (n) blocks[label] = n;
    }
    const m = {};
    for (const e of Object.values(bot.entities)) {
      if (!e || e === bot.entity || !e.position || dist(e) > r) continue;
      const n = String(e.name).toLowerCase();
      if (HOSTILE.has(n) || ANIMALS.has(n)) m[n] = (m[n] || 0) + 1;
    }
    return { blocks, mobs: m, claimedZones: S.claimed.filter(z => z.until > Date.now()).length };
  }

  function setAiPlan(plan) {
    if (['continue','gather_wood','gather_stone','gather_iron','explore','eat','defend'].includes(plan)) {
      S.aiPlan = plan === 'continue' ? null : plan;
      if (S.aiPlan) S.task = 'AI: ' + S.aiPlan.replace(/_/g, ' ');
    }
  }

  function summary() {
    const inv = items().sort((a, b) => b.count - a.count).slice(0, 10).map(i => [i.name, i.count]);
    return { on: S.running, task: S.task, kills: S.kills, inv };
  }

  /* ---------- AI pilot (mata + tangan relatif) ---------- */
  const moves = createMoves(bot, { inClaim, equipBest, markClaimed });
  const pilot = hooks.pilot ? createPilot({
    bot, S, say, moves, hooks: hooks.pilot,
    api: {
      mineBatch, logNames, craft, getTable, ensureSticks, makePlanks, eat, have, haveEnd, hasAny, items, cobbleCount,
      danger: () => mobs(HOSTILE, 6).length > 0,
    },
  }) : null;

  try {
    const mv = new Movements(bot);
    mv.canDig = true;
    mv.allow1by1towers = true;
    mv.allowParkour = false;       // parkour sering gagal & jatuh; jalan biasa lebih andal
    mv.allowSprinting = true;
    mv.allowFreeMotion = false;
    mv.canWalkThrough = false;
    mv.maxDropDown = 3;
    if (typeof mv.digCost === 'number') mv.digCost = 3;       // lebih suka jalan memutar daripada menggali terowongan
    if (typeof mv.placeCost === 'number') mv.placeCost = 12;  // jarang memasang blok sendiri (tidak aneh/berantakan)
    if (typeof mv.liquidCost === 'number') mv.liquidCost = 6; // hindari air
    S.mv = mv;
    bot.pathfinder.setMovements(mv);
    bot.pathfinder.thinkTimeout = 4000;
  } catch (e) { say('err', 'Pathfinder gagal disiapkan: ' + e.message); }

  // Auto jump: aktif terus selama bot online (survival, AI pilot, maupun kontrol manual dari panel).
  const ajTimer = setInterval(() => { if (S.autoJump) moves.autoJumpTick(); }, 90);
  bot.once('end', () => clearInterval(ajTimer));

  return { state: S, start, stop, scan, summary, setAiPlan, markClaimed, isClaimMessage, hold, isDanger, eatNow: () => eat(true), pilot: pilot ? pilot.state : null };
}

module.exports = { createSurvival };
