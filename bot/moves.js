'use strict';
/*
  MOVES — "mata" dan "tangan" untuk AI pilot.
  - view(): peta mini sekitar bot (4 lapisan: lantai, kaki, kepala, atas kepala), kolom atas/bawah,
    dan blok target terdekat, semuanya RELATIF terhadap arah hadap bot (depan/kiri/kanan/atas/bawah).
  - act(): aksi tingkat rendah dengan arah relatif: turn, move, dig, tunnel, stairs_up, place, pillar_up.
  - escapeUp(): keluar dari lubang dengan membuat tangga naik (tanpa AI, tanpa blok tambahan).
  Semua aksi memeriksa keselamatan (lava, air di atas, tanah klaim) dan mengembalikan { ok, msg }.
*/
const { Vec3 } = require('vec3');

const sleep = ms => new Promise(r => setTimeout(r, ms));
const TAU = Math.PI * 2;
const FWD = [[0, -1], [-1, 0], [0, 1], [1, 0]];     // arah hadap: 0 utara(-z), 1 barat(-x), 2 selatan(+z), 3 timur(+x)
const FACE = ['utara', 'barat', 'selatan', 'timur'];
const YAW = [0, Math.PI / 2, Math.PI, -Math.PI / 2];
const DIRS = { forward: [1, 0], back: [-1, 0], left: [0, -1], right: [0, 1] };
const PLACEABLE = /^(cobblestone|cobbled_deepslate|dirt|coarse_dirt|stone|netherrack|blackstone|andesite|diorite|granite|tuff|sandstone|[a-z_]+_planks)$/;
const PREFER = ['dirt', 'coarse_dirt', 'cobblestone', 'cobbled_deepslate', 'netherrack', 'andesite', 'diorite', 'granite', 'tuff', 'stone'];
const DANGER = /lava|fire|cactus|magma|campfire|sweet_berry|wither_rose|powder_snow|cobweb/;
const GRAVITY = /^(sand|red_sand|gravel|[a-z_]*concrete_powder)$/;
const ok = msg => ({ ok: true, msg });
const fail = msg => ({ ok: false, msg });
const clamp = (v, a, b) => Math.max(a, Math.min(b, Math.round(Number(v)) || a));

function createMoves(bot, deps = {}) {
  const inClaim = deps.inClaim || (() => false);
  const equipBest = deps.equipBest || (async () => {});
  const markClaimed = deps.markClaimed || (() => {});
  const M = { heading: 0 };

  /* ---------- geometri relatif ---------- */
  const facing = () => Math.round((((bot.entity.yaw % TAU) + TAU) % TAU) / (Math.PI / 2)) % 4;
  const vec = k => { const f = FWD[k]; return { f, r: [-f[1], f[0]] }; };      // r = sisi kanan
  const base = () => bot.entity.position.floored();
  function cell(f, r, u) {
    const v = vec(M.heading), b = base();
    return b.offset(v.f[0] * f + v.r[0] * r, u, v.f[1] * f + v.r[1] * r);
  }
  const at = (f, r, u) => bot.blockAt(cell(f, r, u));
  const isAir = b => !b || b.name === 'air' || b.name === 'cave_air' || b.name === 'void_air';
  const liquid = b => !!b && (b.name === 'water' || b.name === 'lava');
  const solid = b => !!b && b.boundingBox === 'block';
  const danger = b => !!b && DANGER.test(b.name);
  function worldStep(d) {
    const [f, r] = DIRS[d], v = vec(M.heading);
    return [v.f[0] * f + v.r[0] * r, v.f[1] * f + v.r[1] * r];
  }
  async function look(k) { M.heading = k; try { await bot.look(YAW[k], 0, true); } catch { /* abaikan */ } }

  /* ---------- membidik ---------- */
  const ticks = async n => { try { await bot.waitForTicks(n); } catch { await sleep(50 * n); } };
  const samePos = (c, p) => !!c && c.position.x === p.x && c.position.y === p.y && c.position.z === p.z;

  // Hadapkan kamera ke blok (atau ke satu sisinya) lalu PASTIKAN garis pandang benar-benar mengenai blok itu
  // sebelum menggali/memasang. Mengembalikan { ok, blocker } (blocker = blok lain yang menghalangi).
  async function faceBlock(b, faceVec = null) {
    const p = b.position;
    const offs = faceVec
      ? [[0.5 + faceVec.x * 0.49, 0.5 + faceVec.y * 0.49, 0.5 + faceVec.z * 0.49]]
      : [[0.5, 0.5, 0.5], [0.5, 0.8, 0.5], [0.5, 0.25, 0.5], [0.25, 0.5, 0.5], [0.75, 0.5, 0.5], [0.5, 0.5, 0.25], [0.5, 0.5, 0.75]];
    let blocker = null;
    for (const [ox, oy, oz] of offs) {
      try { await bot.lookAt(p.offset(ox, oy, oz), true); } catch { /* abaikan */ }
      await ticks(2);                                   // beri waktu paket rotasi terkirim ke server
      if (typeof bot.blockAtCursor !== 'function') return { ok: true };
      const cur = bot.blockAtCursor(6);
      if (samePos(cur, p)) return { ok: true };
      if (cur) blocker = cur;
    }
    return { ok: false, blocker };
  }
  const SOFT = /_leaves$|^(short_grass|grass|tall_grass|fern|large_fern|vine|snow|dead_bush)$/;

  /* ---------- persepsi ---------- */
  function code(b) {
    if (!b) return '?';
    const n = b.name;
    if (isAir(b)) return '.';
    if (n === 'lava') return 'V';
    if (n === 'water') return 'W';
    if (/_log$|_wood$|_stem$/.test(n)) return 'L';
    if (/_leaves$/.test(n)) return 'l';
    if (/_ore$/.test(n)) return 'o';
    if (n === 'crafting_table') return 'T';
    if (n === 'furnace') return 'F';
    if (n === 'chest') return 'C';
    if (/_planks$/.test(n)) return 'P';
    if (/^(dirt|grass_block|podzol|coarse_dirt|rooted_dirt|mud|sand|red_sand|gravel|clay|snow|snow_block|farmland|dirt_path|mycelium)$/.test(n)) return 'd';
    if (/^(stone|cobblestone|deepslate|cobbled_deepslate|andesite|diorite|granite|tuff|calcite|basalt|blackstone|netherrack|sandstone|red_sandstone|terracotta)$/.test(n)) return '#';
    if (b.boundingBox === 'empty') return '.';
    return 'X';
  }

  function mobCells() {
    const set = new Set();
    for (const e of Object.values(bot.entities || {})) {
      if (!e || e === bot.entity || !e.position) continue;
      const n = String(e.name || '');
      if (n === 'item' || n === 'experience_orb' || e.type === 'object' || e.type === 'orb') continue;
      const p = e.position.floored();
      set.add(`${p.x},${p.y},${p.z}`); set.add(`${p.x},${p.y + 1},${p.z}`);
    }
    return set;
  }

  function targets() {
    const logs = (bot.registry.blocksArray || []).filter(b => /_log$/.test(b.name) && !b.name.startsWith('stripped_')).map(b => b.name);
    const list = [
      ['kayu', logs], ['batu', ['stone', 'cobblestone', 'deepslate']], ['batu_bara', ['coal_ore', 'deepslate_coal_ore']],
      ['besi', ['iron_ore', 'deepslate_iron_ore']], ['meja_craft', ['crafting_table']], ['furnace', ['furnace']],
      ['air', ['water']], ['LAVA', ['lava']],
    ];
    const v = vec(M.heading), me = bot.entity.position, out = [];
    for (const [label, names] of list) {
      const ids = names.map(n => bot.registry.blocksByName[n]).filter(Boolean).map(b => b.id);
      if (!ids.length) continue;
      const found = bot.findBlocks({ matching: ids, maxDistance: 14, count: 12 });
      if (!found.length) continue;
      let best = found[0], bd = 1e9;
      for (const p of found) { const d = p.distanceTo(me); if (d < bd) { bd = d; best = p; } }
      const dx = best.x + 0.5 - me.x, dz = best.z + 0.5 - me.z, dy = Math.round(best.y - Math.floor(me.y));
      const f = Math.round(dx * v.f[0] + dz * v.f[1]), r = Math.round(dx * v.r[0] + dz * v.r[1]);
      out.push(`${label}: ${f >= 0 ? 'depan ' + f : 'belakang ' + -f}, ${r >= 0 ? 'kanan ' + r : 'kiri ' + -r}, ${dy >= 0 ? 'atas ' + dy : 'bawah ' + -dy}`);
    }
    return out.join(' | ') || 'tidak ada dalam 14 blok';
  }

  // Peta mini 5 lebar x 7 dalam (5 blok ke depan, 1 ke belakang), depan di baris atas.
  function view() {
    M.heading = facing();
    const mobs = mobCells();
    const layer = u => {
      const rows = [];
      for (let f = 5; f >= -1; f--) {
        let s = '';
        for (let r = -2; r <= 2; r++) {
          if (f === 0 && r === 0 && (u === 0 || u === 1)) { s += '@'; continue; }
          const c = cell(f, r, u);
          s += (u === 0 || u === 1) && mobs.has(`${c.x},${c.y},${c.z}`) ? 'M' : code(bot.blockAt(c));
        }
        rows.push(s);
      }
      return rows.join('\n');
    };
    const b = base();
    let colUp = '', colDown = '', topSolid = -1;
    for (let u = 2; u <= 9; u++) colUp += code(bot.blockAt(b.offset(0, u, 0)));
    for (let u = -1; u >= -6; u--) colDown += code(bot.blockAt(b.offset(0, u, 0)));
    for (let u = 2; u <= 60; u++) { const q = bot.blockAt(b.offset(0, u, 0)); if (solid(q) && !/_leaves$/.test(q.name)) topSolid = u; }
    return {
      facing: FACE[M.heading],
      layers: { lantai: layer(-1), kaki: layer(0), kepala: layer(1), atas: layer(2) },
      colUp, colDown,
      sky: topSolid < 0,
      freeSides: freeSides(),
      toSurface: topSolid < 0 ? 0 : topSolid - 1,
      targets: targets(),
    };
  }

  /* ---------- gerak dasar ---------- */
  // Jalan ke sel tujuan dengan kontrol langsung (tanpa pathfinder), lompat kalau tujuan lebih tinggi.
  async function walkTo(c, maxMs = 2200) {
    const tx = c.x + 0.5, tz = c.z + 0.5, end = Date.now() + maxMs;
    try {
      while (Date.now() < end) {
        const p = bot.entity.position;
        if (Math.hypot(tx - p.x, tz - p.z) < 0.28 && Math.abs(p.y - c.y) < 0.9) return true;
        await bot.lookAt(new Vec3(tx, p.y + 1.62, tz), true);
        bot.setControlState('forward', true);
        bot.setControlState('jump', c.y > p.y + 0.4 && bot.entity.onGround !== false);
        await sleep(45);
      }
      return false;
    } finally { try { bot.clearControlStates(); } catch { /* abaikan */ } }
  }

  // Satu langkah horizontal (dx,dz): sama tinggi, naik 1, atau turun sampai 2 blok. Tidak masuk lava/bahaya.
  async function stepWorld(dx, dz) {
    const b = base();
    for (const du of [0, 1, -1, -2]) {
      const feet = b.offset(dx, du, dz);
      const bf = bot.blockAt(feet), bh = bot.blockAt(feet.offset(0, 1, 0)), bb = bot.blockAt(feet.offset(0, -1, 0));
      if (!bf || !bh || !bb) return fail('area belum dimuat');
      const bad = [bf, bh, bb].find(danger);
      if (bad) return fail(`BAHAYA (${bad.name}) di depan`);
      if (solid(bf) || solid(bh)) continue;
      if (du === 1 && solid(bot.blockAt(b.offset(0, 2, 0)))) continue;   // naik: kepala butuh ruang
      if (!solid(bb)) continue;                                           // tidak ada pijakan
      const moved = await walkTo(feet);
      return moved ? ok(du > 0 ? 'naik 1' : du < 0 ? `turun ${-du}` : 'maju') : fail('tidak bisa maju (terhalang)');
    }
    const f1 = bot.blockAt(b.offset(dx, 0, dz)), h1 = bot.blockAt(b.offset(dx, 1, dz));
    return fail(`terhalang ${solid(f1) ? f1.name : solid(h1) ? h1.name : 'tidak ada pijakan'}`);
  }

  async function doTurn(d) {
    const k = M.heading;
    const nk = d === 'left' ? (k + 1) % 4 : d === 'right' ? (k + 3) % 4 : d === 'back' ? (k + 2) % 4 : null;
    if (nk === null) return fail('turn harus left/right/back');
    await look(nk);
    return ok(`menghadap ${FACE[nk]}`);
  }

  async function doMove(d, n) {
    if (!DIRS[d]) return fail('arah move harus forward/back/left/right');
    n = clamp(n, 1, 8);
    const [dx, dz] = worldStep(d);
    let done = 0;
    for (let i = 0; i < n; i++) {
      const r = await stepWorld(dx, dz);
      if (!r.ok) { await look(M.heading); return fail(`${r.msg} (maju ${done}/${n})`); }
      done++;
    }
    await look(M.heading);
    return ok(`maju ${d} ${done}`);
  }

  /* ---------- gali / pasang ---------- */
  // null = berhasil, string = alasan gagal
  async function digBlock(b) {
    if (!b || isAir(b) || (b.boundingBox === 'empty' && !liquid(b))) return null;
    if (liquid(b)) return `${b.name} tidak bisa digali`;
    if (b.diggable === false || b.name === 'bedrock') return `${b.name} tidak bisa digali`;
    if (inClaim(b.position)) return 'area klaim';
    for (const [x, y, z] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, 0, 1], [0, 0, -1]]) {
      const n = bot.blockAt(b.position.offset(x, y, z));
      if (n && n.name === 'lava') return 'DITOLAK: ada lava di samping/atas blok itu';
      if (y === 1 && n && n.name === 'water') return 'DITOLAK: ada air di atas blok itu';
    }
    try {
      await equipBest(b);
      let f = await faceBlock(b);
      if (!f.ok && f.blocker && SOFT.test(f.blocker.name)) {   // daun/rumput menghalangi: bersihkan dulu
        try { await bot.dig(f.blocker, true); } catch { /* lanjut */ }
        f = await faceBlock(b);
      }
      if (!f.ok) return `tidak terlihat dari posisi bot${f.blocker ? ' (terhalang ' + f.blocker.name + ')' : ''}`;
      await bot.dig(b, true);
    } catch (e) { return `gagal gali ${b.name}: ${String(e.message).slice(0, 50)}`; }
    if (GRAVITY.test(b.name)) return null;
    const end = Date.now() + 700;
    while (Date.now() < end) {
      const a = bot.blockAt(b.position);
      if (isAir(a) || a.name !== b.name) return null;
      await sleep(80);
    }
    markClaimed(b.position, 'blok kembali muncul setelah digali (ditolak server)');
    return 'ditolak server (kemungkinan tanah klaim)';
  }

  async function doDig(d, lvl, n) {
    const cells = [];
    if (d === 'up') cells.push([0, 0, 2]);
    else if (d === 'down') {
      if (!solid(bot.blockAt(base().offset(0, -2, 0)))) return fail('DITOLAK: di bawah blok itu kosong/lava/air');
      cells.push([0, 0, -1]);
    } else if (DIRS[d]) {
      const [f, r] = DIRS[d];
      for (let i = 1; i <= clamp(n, 1, 3); i++) {
        if (lvl !== 'head') cells.push([f * i, r * i, 0]);
        if (lvl !== 'feet') cells.push([f * i, r * i, 1]);
      }
    } else return fail('arah dig harus forward/back/left/right/up/down');
    let dug = 0;
    for (const [f, r, u] of cells) {
      const b = at(f, r, u);
      if (!isAir(b) && b.boundingBox === 'block') dug++;
      const err = await digBlock(b);
      if (err) return fail(`${err} (gali ${d})`);
    }
    return ok(`gali ${d} ${dug} blok`);
  }

  async function doTunnel(d, n) {
    if (!DIRS[d]) return fail('arah tunnel harus forward/back/left/right');
    n = clamp(n, 1, 8);
    const [dx, dz] = worldStep(d);
    let done = 0;
    for (let i = 0; i < n; i++) {
      const b = base();
      for (const u of [0, 1]) {
        const err = await digBlock(bot.blockAt(b.offset(dx, u, dz)));
        if (err) { await look(M.heading); return fail(`${err} (terowongan ${done}/${n})`); }
      }
      const r = await stepWorld(dx, dz);
      if (!r.ok) { await look(M.heading); return fail(`${r.msg} (terowongan ${done}/${n})`); }
      done++;
    }
    await look(M.heading);
    return ok(`terowongan ${d} ${done}`);
  }

  // Tangga naik: tiap langkah gali 3 blok (atap kepala + 2 blok di depan-atas) lalu naik 1 dan maju 1.
  async function doStairsUp(d, n) {
    d = d || 'forward';
    if (!DIRS[d]) return fail('arah tangga harus forward/back/left/right');
    n = clamp(n, 1, 8);
    const [dx, dz] = worldStep(d);
    let done = 0;
    for (let i = 0; i < n; i++) {
      const b = base();
      if (!solid(bot.blockAt(b.offset(dx, 0, dz)))) { await look(M.heading); return fail(`tidak ada pijakan di depan (tangga ${done}/${n})`); }
      for (const [x, y, z] of [[0, 2, 0], [dx, 1, dz], [dx, 2, dz]]) {
        const err = await digBlock(bot.blockAt(b.offset(x, y, z)));
        if (err) { await look(M.heading); return fail(`${err} (tangga ${done}/${n})`); }
      }
      const r = await stepWorld(dx, dz);
      if (!r.ok) { await look(M.heading); return fail(`${r.msg} (tangga ${done}/${n})`); }
      done++;
    }
    await look(M.heading);
    return ok(`tangga naik ${done}`);
  }

  function pickPlaceable(name) {
    const list = (bot.inventory.items() || []).filter(i => PLACEABLE.test(i.name) && (name ? i.name === name : !/_planks$/.test(i.name)));
    list.sort((a, c) => ((PREFER.indexOf(a.name) + 1) || 99) - ((PREFER.indexOf(c.name) + 1) || 99));
    return list[0] || null;
  }

  async function placeAt(pos, name) {
    const tb = bot.blockAt(pos);
    if (tb && !isAir(tb) && tb.boundingBox !== 'empty' && !liquid(tb)) return fail(`sudah terisi ${tb.name}`);
    const me = base();
    if (pos.x === me.x && pos.z === me.z && (pos.y === me.y || pos.y === me.y + 1)) return fail('itu posisi bot sendiri');
    if (inClaim(pos)) return fail('area klaim');
    const it = pickPlaceable(name);
    if (!it) return fail('tidak punya blok untuk dipasang (dirt/cobblestone/papan)');
    for (const [x, y, z] of [[0, -1, 0], [1, 0, 0], [-1, 0, 0], [0, 0, 1], [0, 0, -1], [0, 1, 0]]) {
      const ref = bot.blockAt(pos.offset(x, y, z));
      if (!solid(ref)) continue;
      const face = new Vec3(-x, -y, -z);
      try {
        await bot.equip(it, 'hand');
        const f = await faceBlock(ref, face);              // menghadap sisi yang akan dipasangi
        if (!f.ok) continue;
        await bot.placeBlock(ref, face);
        return ok(`pasang ${it.name}`);
      } catch (e) { return fail(`gagal pasang: ${String(e.message).slice(0, 50)}`); }
    }
    return fail('tidak ada blok untuk bersandar');
  }

  // Pasang blok bernama `name` (crafting_table, furnace, dll) di sel BERSEBELAHAN yang dihadapi bot.
  // Urutan: depan, kanan, kiri, belakang; bot memutar badan menghadap sel itu dulu. Jarak selalu 1 blok.
  async function placeFront(name) {
    const it = (bot.inventory.items() || []).find(i => i.name === name);
    if (!it) return null;
    M.heading = facing();
    const k0 = M.heading, b0 = base();
    for (const k of [k0, (k0 + 3) % 4, (k0 + 1) % 4, (k0 + 2) % 4]) {
      const v = vec(k), target = new Vec3(b0.x + v.f[0], b0.y, b0.z + v.f[1]);
      const ref = bot.blockAt(target.offset(0, -1, 0)), t1 = bot.blockAt(target), t2 = bot.blockAt(target.offset(0, 1, 0));
      const free = q => isAir(q) || (q && q.boundingBox === 'empty' && !liquid(q));
      if (!solid(ref) || !free(t1) || !free(t2) || inClaim(target)) continue;
      await look(k);                                        // menghadap sel tujuan
      const f = await faceBlock(ref, new Vec3(0, 1, 0));    // bidik sisi atas blok pijakan
      if (!f.ok) continue;
      try { await bot.equip(it, 'hand'); await bot.placeBlock(ref, new Vec3(0, 1, 0)); await sleep(150); return bot.blockAt(target); }
      catch { /* coba arah lain */ }
    }
    return null;
  }

  async function doPlace(d, name) {
    let pos;
    if (d === 'up') pos = cell(0, 0, 2);
    else if (d === 'down') pos = cell(0, 0, -1);
    else if (DIRS[d]) pos = cell(DIRS[d][0], DIRS[d][1], 0);
    else return fail('arah place harus forward/back/left/right/up/down');
    return await placeAt(pos, name);
  }

  // Naik dengan menumpuk blok di bawah kaki (loncat lalu pasang).
  async function doPillar(n, name) {
    try { return await doPillarInner(n, name); } finally { bot.__noAutoJump = false; }
  }
  async function doPillarInner(n, name) {
    n = clamp(n, 1, 8);
    let done = 0;
    bot.__noAutoJump = true;
    try { await bot.look(bot.entity.yaw, -Math.PI / 2, true); await ticks(2); } catch { /* abaikan */ }   // lihat ke bawah dulu
    for (let i = 0; i < n; i++) {
      const b = base();
      const head2 = bot.blockAt(b.offset(0, 2, 0));
      if (solid(head2)) { const err = await digBlock(head2); if (err) return fail(`${err} (pilar ${done}/${n})`); }
      const ref = bot.blockAt(b.offset(0, -1, 0));
      if (!solid(ref)) return fail('tidak ada pijakan untuk menumpuk');
      const it = pickPlaceable(name);
      if (!it) return fail(`blok habis (pilar ${done}/${n})`);
      await bot.equip(it, 'hand');
      const startY = bot.entity.position.y;
      let placed = false;
      const end = Date.now() + 1000;
      bot.setControlState('jump', true);
      while (Date.now() < end && !placed) {
        if (bot.entity.position.y >= startY + 1.02) {
          try { await bot.placeBlock(ref, new Vec3(0, 1, 0)); placed = true; } catch { /* belum bisa, ulangi */ }
        }
        await sleep(25);
      }
      bot.setControlState('jump', false);
      if (!placed) return fail(`gagal menumpuk blok (pilar ${done}/${n})`);
      await sleep(200);
      done++;
    }
    bot.__noAutoJump = false;
    return ok(`pilar naik ${done}`);
  }

  /* ---------- auto jump (seperti fitur autojump Minecraft) ---------- */
  // Kalau bot sedang bergerak dan di depannya ada blok setinggi 1 dengan ruang kepala kosong, loncat otomatis.
  // Pathfinder / aksi AI / kontrol manual sering menabrak blok tanpa melompat.
  let lastJump = 0;
  function autoJumpTick() {
    try {
      if (!bot.entity || bot.health <= 0 || bot.__noAutoJump) return;
      if (bot.entity.onGround === false) return;
      const cs = bot.controlState || {};
      const intent = cs.forward || cs.left || cs.right || cs.back
        || (bot.pathfinder && typeof bot.pathfinder.isMoving === 'function' && bot.pathfinder.isMoving());
      if (!intent) return;
      const now = Date.now();
      if (now - lastJump < 350) return;
      const v = bot.entity.velocity || { x: 0, z: 0 };
      const sp = Math.hypot(v.x, v.z), yaw = bot.entity.yaw || 0;
      // arah gerak = kecepatan sebenarnya; kalau hampir diam (menabrak dinding) pakai arah hadap
      const dx = sp > 0.03 ? v.x / sp : -Math.sin(yaw), dz = sp > 0.03 ? v.z / sp : -Math.cos(yaw);
      const p = bot.entity.position;
      const fx = Math.floor(p.x + dx * 0.8), fz = Math.floor(p.z + dz * 0.8), fy = Math.floor(p.y + 0.001);
      const front = bot.blockAt(new Vec3(fx, fy, fz));
      if (!front || front.boundingBox !== 'block' || danger(front)) return;
      if (Array.isArray(front.shapes) && front.shapes.some(sh => sh[4] > 1.01)) return;   // pagar/tembok tinggi: tak bisa dilompati
      const a1 = bot.blockAt(new Vec3(fx, fy + 1, fz)), a2 = bot.blockAt(new Vec3(fx, fy + 2, fz));
      const room = bot.blockAt(new Vec3(Math.floor(p.x), fy + 2, Math.floor(p.z)));   // ruang kepala di posisi sekarang
      if (solid(a1) || solid(a2) || solid(room) || danger(a1)) return;
      lastJump = now;
      bot.setControlState('jump', true);
      setTimeout(() => { try { bot.setControlState('jump', false); } catch { /* abaikan */ } }, 220);
    } catch { /* abaikan */ }
  }

  /* ---------- keluar dari lubang ---------- */
  // Jumlah sisi (dari 4) yang bisa dilewati di tinggi kaki + kepala. 0 = bot terkurung / di dasar lubang.
  function freeSides() {
    const b = base();
    return [[1, 0], [-1, 0], [0, 1], [0, -1]].filter(([x, z]) => !solid(bot.blockAt(b.offset(x, 0, z))) && !solid(bot.blockAt(b.offset(x, 1, z)))).length;
  }
  // Di permukaan = langit terbuka DAN ada sisi yang bebas (lubang vertikal terbuka bukan permukaan).
  function onSurface() { return skyOpen() && freeSides() >= 2; }

  function skyOpen() {
    const b = base();
    for (let u = 2; u < 60; u++) { const q = bot.blockAt(b.offset(0, u, 0)); if (solid(q) && !/_leaves$/.test(q.name)) return false; } // daun tidak dianggap atap
    return true;
  }

  function scaffoldCount() {
    return (bot.inventory.items() || []).filter(i => PLACEABLE.test(i.name) && !/_planks$/.test(i.name)).reduce((n, i) => n + i.count, 0);
  }

  // Naik ke permukaan (atau ke tinggi targetY). Cara cepat dulu: menumpuk blok lurus ke atas (4 blok per putaran);
  // kalau gagal / blok habis / terhalang, pakai tangga naik (hanya butuh pickaxe).
  async function escapeUp(targetY, maxLoops = 30) {
    M.heading = facing();
    const reached = () => (targetY != null ? bot.entity.position.y >= targetY - 0.5 : onSurface());
    for (let i = 0; i < maxLoops && !reached(); i++) {
      if (scaffoldCount() >= 4) {
        const r = await doPillar(4);
        if (r.ok) continue;
      }
      let moved = false;
      for (let t = 0; t < 4 && !moved; t++) {
        const r = await doStairsUp('forward', 2);
        if (r.ok) moved = true; else await doTurn('left');
      }
      if (!moved) return reached();
    }
    await look(M.heading);
    return reached();
  }

  /* ---------- pintu masuk aksi ---------- */
  async function act(a) {
    const t = String(a && a.a || '').toLowerCase(), d = String(a && a.d || '').toLowerCase();
    switch (t) {
      case 'turn': return await doTurn(d);
      case 'move': return await doMove(d, a.n);
      case 'dig': return await doDig(d, String(a.lvl || 'both').toLowerCase(), a.n);
      case 'tunnel': return await doTunnel(d, a.n);
      case 'stairs_up': return await doStairsUp(d || 'forward', a.n);
      case 'place': return await doPlace(d, a.item ? String(a.item) : null);
      case 'pillar_up': return await doPillar(a.n, a.item ? String(a.item) : null);
      default: return fail(`aksi tidak dikenal: ${t}`);
    }
  }

  return { view, act, escapeUp, skyOpen, onSurface, freeSides, faceBlock, placeFront, autoJumpTick, setHeading: () => { M.heading = facing(); }, facing: () => FACE[M.heading] };
}

module.exports = { createMoves };
