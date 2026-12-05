'use strict';
/*
  AUTO EAT v2 — modul makan otomatis untuk bot mineflayer.

  Perilaku:
  - Setiap bar lapar berkurang (food < EAT_BELOW) bot otomatis makan, lalu terus makan
    sampai bar penuh (20/20) atau makanan habis. Ini berulang setiap kali lapar turun lagi.
  - Dipicu event 'health' (langsung saat food berubah) + timer pengaman tiap 2 detik.
  - Setiap proses makan dibatasi timeout, jadi tidak pernah "nyangkut" seperti versi lama
    (versi lama memakai flag rt.eating yang bisa terkunci selamanya kalau consume() menggantung).
  - Memilih makanan yang paling pas dengan kekurangan lapar (hemat makanan), memilih yang matang dulu.
  - Menahan autopilot (hold) saat makan, lalu memegang kembali alat sebelumnya.
  - Ada jeda reaksi acak ala manusia sebelum mulai makan.

  Ubah EAT_BELOW = 18 kalau mau makan hanya saat lapar agak banyak berkurang.
*/

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);

const EAT_BELOW = 20;          // mulai makan kalau food < nilai ini (20 = begitu bar berkurang sedikit saja)
const FULL = 20;               // target kenyang
const CONSUME_TIMEOUT = 4500;  // batas waktu satu kali makan (ms)
const MAX_ITEMS_PER_RUN = 14;  // pengaman agar tidak looping tanpa henti

const BAD_FOOD = new Set(['rotten_flesh', 'spider_eye', 'poisonous_potato', 'pufferfish', 'suspicious_stew',
  'chorus_fruit', 'golden_apple', 'enchanted_golden_apple']);
const RAW_MEAT = /^(beef|porkchop|mutton|rabbit|cod|salmon)$/;
const KNOWN_FOOD = /^(apple|baked_potato|beetroot|beetroot_soup|bread|carrot|cooked_.*|cookie|dried_kelp|glow_berries|golden_carrot|honey_bottle|melon_slice|mushroom_stew|potato|pumpkin_pie|rabbit_stew|sweet_berries|beef|porkchop|mutton|rabbit|cod|salmon|chicken|tropical_fish)$/;

function createAutoEat(bot, opts = {}) {
  const say = opts.say || (() => {});
  const isEnabled = opts.enabled || (() => true);
  const hold = opts.hold || (() => {});          // hold(true) hentikan autopilot, hold(false) lanjut
  const isDanger = opts.isDanger || (() => false); // true kalau ada musuh dekat
  const E = {
    eating: false, pending: null, timer: null, destroyed: false,
    eatenTotal: 0, runs: 0, lastRunAt: 0, nextCheckAt: 0, noFoodWarnAt: 0,
    badUntil: new Map(), // nama item -> waktu boleh dicoba lagi
  };

  const alive = () => !E.destroyed && bot.entity && bot.health > 0 && typeof bot.food === 'number';
  const items = () => { try { return bot.inventory && typeof bot.inventory.items === 'function' ? bot.inventory.items() : []; } catch { return []; } };
  const foodData = it => (bot.registry && bot.registry.foods && bot.registry.foods[it.type]) || null;
  const points = it => { const f = foodData(it); return f && typeof f.foodPoints === 'number' ? f.foodPoints : 2; };
  const sat = it => { const f = foodData(it); return f && typeof f.saturation === 'number' ? f.saturation : 0; };

  function edible(it) {
    if (BAD_FOOD.has(it.name)) return false;
    const until = E.badUntil.get(it.name);
    if (until && until > Date.now()) return false;
    return !!foodData(it) || KNOWN_FOOD.test(it.name);
  }

  // Pilih makanan paling pas: matang dulu, lalu yang nilainya muat di kekurangan lapar.
  function pickFood() {
    const deficit = FULL - bot.food;
    const list = items().filter(edible);
    if (!list.length) return null;
    const cooked = list.filter(i => !RAW_MEAT.test(i.name) && i.name !== 'chicken');
    const raw = list.filter(i => RAW_MEAT.test(i.name));
    const rawChicken = list.filter(i => i.name === 'chicken');
    const pool = cooked.length ? cooked : (raw.length ? raw : (bot.food <= 6 ? rawChicken : []));
    if (!pool.length) return null;
    const fits = pool.filter(i => points(i) <= deficit);
    if (fits.length) return fits.sort((a, b) => points(b) - points(a) || sat(b) - sat(a))[0];
    return pool.sort((a, b) => points(a) - points(b))[0];
  }

  const countOf = name => items().filter(i => i.name === name).reduce((n, i) => n + i.count, 0);

  async function waitFor(cond, ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) { if (cond()) return true; await sleep(60); }
    return cond();
  }

  // Makan satu item. Mengembalikan true kalau benar-benar berhasil (food naik atau item berkurang).
  async function eatOne(it) {
    const foodBefore = bot.food;
    const countBefore = countOf(it.name);
    try {
      if (bot.targetDigBlock) { try { bot.stopDigging(); } catch {} }
      await bot.equip(it, 'hand');
      await sleep(rand(120, 320)); // jeda geser slot seperti orang
      const eating = bot.consume();
      eating.catch(() => {});
      await Promise.race([eating, sleep(CONSUME_TIMEOUT)]);
    } catch (e) {
      try { bot.deactivateItem(); } catch {}
      // consume() sering melempar error kalau server membatalkan makan (mis. sudah kenyang)
      if (/full|not hungry|cannot eat|tidak/i.test(String(e && e.message))) return false;
    }
    try { bot.deactivateItem(); } catch {}
    // Paket update lapar dari server bisa datang sedikit terlambat.
    const ok = await waitFor(() => bot.food > foodBefore || countOf(it.name) < countBefore, 1400);
    return ok;
  }

  async function runLoop(force = false) {
    if (E.eating || !alive()) return { ok: false, eaten: 0, reason: 'sibuk' };
    E.eating = true;
    E.runs++;
    E.lastRunAt = Date.now();
    const startFood = bot.food;
    const prevHeld = bot.heldItem ? bot.heldItem.name : null;
    let eaten = 0, reason = '';
    try { hold(true); } catch {}
    try {
      try { bot.clearControlStates(); } catch {}
      await sleep(rand(150, 400));
      let guard = 0, fails = 0;
      while (alive() && bot.food < FULL && guard++ < MAX_ITEMS_PER_RUN) {
        const it = pickFood();
        if (!it) { reason = 'tidak ada makanan'; break; }
        const name = it.name;
        const ok = await eatOne(it);
        if (ok) {
          eaten++; E.eatenTotal++; fails = 0;
          say('sys', `Auto eat: makan ${name.replace(/_/g, ' ')} → lapar ${Math.round(bot.food)}/20`);
          await sleep(rand(250, 700));
        } else {
          // item ini gagal; jangan diulang terus-menerus
          E.badUntil.set(name, Date.now() + 45000);
          say('err', `Auto eat: gagal makan ${name.replace(/_/g, ' ')} (dilewati 45 detik)`);
          if (++fails >= 2 || !pickFood()) { reason = 'makan gagal berulang'; E.nextCheckAt = Date.now() + 30000; break; }
        }
      }
      if (bot.food >= FULL) reason = 'kenyang';
    } catch (e) {
      reason = e.message;
      say('err', 'Auto eat error: ' + e.message);
    } finally {
      // pegang kembali alat sebelumnya (kalau masih ada)
      try {
        if (prevHeld && alive()) {
          const back = items().find(i => i.name === prevHeld);
          if (back && (!bot.heldItem || bot.heldItem.name !== prevHeld)) { await sleep(rand(120, 300)); await bot.equip(back, 'hand'); }
        }
      } catch {}
      E.eating = false;
      try { hold(false); } catch {}
    }
    if (eaten) say('sys', `Auto eat selesai: ${Math.round(startFood)} → ${Math.round(bot.food)}/20 (${reason || 'selesai'})`);
    else if (reason === 'tidak ada makanan') {
      E.nextCheckAt = Date.now() + 20000;
      if (Date.now() - E.noFoodWarnAt > 60000) { E.noFoodWarnAt = Date.now(); say('sys', 'Auto eat: lapar tapi tidak ada makanan aman di inventory'); }
    }
    return { ok: eaten > 0, eaten, food: bot.food, reason };
  }

  // Dipanggil tiap kali status health/food berubah atau timer pengaman.
  function check() {
    if (E.destroyed || E.eating || E.pending) return;
    if (!alive() || !isEnabled()) return;
    if (Date.now() < E.nextCheckAt) return;
    if (bot.food >= EAT_BELOW) return;
    if (!items().some(edible)) return;
    // Jangan makan di tengah pertarungan kecuali sudah sangat lapar / HP rendah.
    if (isDanger() && bot.food > 6 && bot.health >= 10) return;
    // Jeda reaksi manusia: baru sadar lapar 0.6–2 detik kemudian.
    E.pending = setTimeout(async () => {
      E.pending = null;
      if (E.destroyed || !alive() || !isEnabled() || bot.food >= EAT_BELOW) return;
      await runLoop(false);
    }, rand(600, 2000));
  }

  function onHealth() { check(); }
  function onRespawn() { E.eating = false; E.nextCheckAt = 0; setTimeout(check, 2500); }
  bot.on('health', onHealth);
  bot.on('respawn', onRespawn);
  bot.on('death', () => { E.eating = false; clearTimeout(E.pending); E.pending = null; try { hold(false); } catch {} });
  E.timer = setInterval(check, 2000);

  // Makan manual / paksa dari panel atau autopilot (abaikan toggle, tetap berhenti saat kenyang).
  async function eatNow() {
    if (!alive()) return { ok: false, eaten: 0, reason: 'bot tidak hidup' };
    if (bot.food >= FULL) return { ok: false, eaten: 0, reason: 'sudah kenyang' };
    clearTimeout(E.pending); E.pending = null;
    E.nextCheckAt = 0;
    return await runLoop(true);
  }

  function destroy() {
    E.destroyed = true;
    clearInterval(E.timer);
    clearTimeout(E.pending);
    try { bot.removeListener('health', onHealth); bot.removeListener('respawn', onRespawn); } catch {}
  }

  return { state: E, check, eatNow, destroy };
}

module.exports = { createAutoEat, EAT_BELOW };
