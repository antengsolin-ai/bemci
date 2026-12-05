'use strict';
/*
  PILOT — AI memegang kendali bot dengan "melihat" sekitar lalu memberi arah.
  Mode (diatur di panel, pengaturan AI):
    rescue : autopilot biasa jalan. AI hanya mengambil alih saat bot macet / gagal berulang / terjebak.
    full   : AI mengendalikan bot terus-menerus (lebih pintar tapi memakai token jauh lebih banyak).
  Tiap putaran: bot kirim peta mini + inventory ke AI -> AI balas maksimal 6 aksi (JSON) -> bot menjalankan
  semuanya cepat -> hasilnya dikirim lagi ke AI di putaran berikutnya.
*/
const sleep = ms => new Promise(r => setTimeout(r, ms));
const clamp = (v, a, b) => Math.max(a, Math.min(b, Math.round(Number(v)) || a));

const MAX_ACTIONS = 6;
const MIN_GAP_MS = 2200;        // jeda minimum antar panggilan AI (menjaga rate limit)
const RESCUE_MAX_CYCLES = 14;
const RESCUE_MAX_MS = 180000;

const SYSTEM = `Kamu mengendalikan bot Minecraft survival (Mineflayer) langkah demi langkah dan MELIHAT sekitar lewat peta mini.
Balas JSON saja, tanpa penjelasan lain: {"actions":[...],"note":"maks 12 kata"}. Maksimal 6 aksi, dijalankan berurutan dan berhenti otomatis kalau ada yang gagal atau ada musuh.
Arah selalu relatif terhadap hadapan bot: forward, back, left, right, up, down.
PETA: tiap lapisan 5 kolom (kiri2 kiri1 kamu kanan1 kanan2) x 7 baris (baris atas = 5 blok DEPAN, baris bawah = 1 blok belakang). '@' = kamu (kaki dan kepala). Lapisan: lantai (y-1), kaki (y), kepala (y+1), atas (y+2).
Legenda: . udara  # batu  d tanah/pasir  L kayu  l daun  P papan  o bijih  T meja craft  F furnace  C peti  W air  V LAVA  M mob  X blok lain.
AKSI:
{"a":"mine","t":"log|stone|coal|iron","n":1-16}  cari dan tambang otomatis (CEPAT, utamakan ini; log = tebang satu pohon sampai habis)
{"a":"craft","item":"planks|stick|crafting_table|wooden_pickaxe|wooden_sword|stone_pickaxe|stone_sword|iron_pickaxe|iron_sword|furnace"}
{"a":"move","d":"forward|back|left|right","n":1-8}  jalan (otomatis loncat naik 1 / turun maks 2)
{"a":"turn","d":"left|right|back"}
{"a":"dig","d":"forward|back|left|right|up|down","lvl":"feet|head|both","n":1-3}  gali blok tanpa maju
{"a":"tunnel","d":"forward|left|right|back","n":1-8}  gali lorong 1x2 sambil maju
{"a":"stairs_up","d":"forward|left|right|back","n":1-8}  buat tangga naik (cara keluar dari lubang tanpa blok tambahan)
{"a":"pillar_up","n":1-8}  naik dengan menumpuk blok di bawah kaki (butuh dirt/cobblestone)
{"a":"place","d":"forward|back|left|right|up|down","item":"dirt|cobblestone"}
{"a":"equip","item":"nama_item"}  {"a":"eat"}  {"a":"wait","ms":500-3000}  {"a":"done"}
ATURAN: jangan pernah masuk atau menggali ke arah lava (V); hati-hati air (W); jangan menggali ke bawah kecuali terpaksa. Kalau terjebak di lubang pakai stairs_up atau pillar_up (lihat KOLOM ATAS dan NAIK_KE_PERMUKAAN). Urutan tujuan: kayu, alat kayu, batu, alat batu, besi, alat besi. Pilih aksi paling sedikit langkahnya. Jangan mengarang item.
KALAU GAGAL (lihat HASIL AKSI TERAKHIR): 'jalur'/'terjebak' = bot sulit bergerak, coba move 1-2 langkah atau tunnel/stairs_up; 'tidak terlihat' = turn atau move lalu ulangi; 'tidak ada ... dalam 48 blok' = jelajah dengan move/tunnel searah. Bot sudah punya auto jump (loncat sendiri saat ada blok setinggi 1 di depan).`;

function createPilot({ bot, S, say, moves, api, hooks }) {
  const P = { active: false, cycles: 0, startedAt: 0, fails: 0, lastCallAt: 0, last: [], mode: 'off', reason: '' };

  const mats = () => `log ${api.haveEnd('_log')}, papan ${api.haveEnd('_planks')}, stick ${api.have('stick')}, cobble ${api.cobbleCount()}, batu_bara ${api.have('coal') + api.have('charcoal')}, besi_mentah ${api.have('raw_iron') + api.have('iron_ore')}, besi ${api.have('iron_ingot')}`;
  const tools = () => {
    const best = suf => { const t = ['netherite', 'diamond', 'iron', 'stone', 'golden', 'wooden']; const f = api.items().filter(i => i.name.endsWith(suf)).sort((a, b) => t.findIndex(x => a.name.startsWith(x + '_')) - t.findIndex(x => b.name.startsWith(x + '_')))[0]; return f ? f.name : '-'; };
    return `pickaxe ${best('_pickaxe')}, pedang ${best('_sword')}, kapak ${best('_axe')}`;
  };
  function goalText() {
    if (!api.hasAny(['wooden_pickaxe', 'stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) return 'buat alat kayu: tebang pohon (mine log), craft planks, stick, crafting_table, wooden_pickaxe, wooden_sword';
    if (!api.hasAny(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) return 'kumpulkan 13+ cobblestone (mine stone) lalu craft stone_pickaxe dan stone_sword';
    if (!api.hasAny(['iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe'])) return 'cari bijih besi (mine iron), lebur di furnace, craft iron_pickaxe dan iron_sword';
    return 'bebas: kumpulkan sumber daya dan tetap aman';
  }

  function observe(reason) {
    const v = moves.view();
    const p = bot.entity.position;
    const L = v.layers;
    return [
      `ALASAN: ${reason}`,
      `TUJUAN: ${goalText()}`,
      `STATUS: HP ${Math.round(bot.health || 0)}, lapar ${Math.round(bot.food || 0)}, tangan ${bot.heldItem ? bot.heldItem.name : '-'}, hadap ${v.facing}, y=${Math.round(p.y)}`,
      `ALAT: ${tools()}`,
      `BAHAN: ${mats()}`,
      `LANGIT: ${v.sky ? 'terbuka' : 'tertutup'}; SISI_BEBAS (bisa dilewati): ${v.freeSides}/4${v.freeSides === 0 ? ' (TERKURUNG/di dasar lubang)' : ''}; NAIK_KE_PERMUKAAN: ${v.toSurface} blok`,
      `KOLOM ATAS (dari y+2 ke atas): ${v.colUp}`,
      `KOLOM BAWAH (dari y-1 ke bawah): ${v.colDown}`,
      `TARGET TERDEKAT: ${v.targets}`,
      `HASIL AKSI TERAKHIR: ${P.last.length ? P.last.join(' | ') : '-'}`,
      `[lantai y-1]\n${L.lantai}\n[kaki y]\n${L.kaki}\n[kepala y+1]\n${L.kepala}\n[atas y+2]\n${L.atas}`,
    ].join('\n');
  }

  function parse(raw) {
    const t = String(raw || '').replace(/<think>[\s\S]*?(<\/think>|$)/gi, '').replace(/```(?:json)?/gi, '').trim();
    const m = t.match(/\{[\s\S]*\}/);
    if (m) {
      try {
        const o = JSON.parse(m[0]);
        if (Array.isArray(o)) return { actions: o };
        if (o && Array.isArray(o.actions)) return o;
        if (o && o.a) return { actions: [o] };
      } catch { /* JSON terpotong: ambil aksi yang masih utuh */ }
    }
    const acts = [];
    const re = /\{[^{}]*"a"\s*:\s*"[a-z_]+"[^{}]*\}/g;
    let x;
    while ((x = re.exec(t))) { try { acts.push(JSON.parse(x[0])); } catch { /* lewati */ } }
    if (!acts.length) return null;
    const n = t.match(/"note"\s*:\s*"([^"]*)/);
    return { actions: acts, note: n ? n[1] : '' };
  }

  /* ---------- aksi tingkat tinggi (memakai fungsi survival) ---------- */
  const MINE = {
    log:   { list: () => api.logNames, count: () => api.haveEnd('_log'), need: () => true, why: '' },
    stone: { list: () => ['stone', 'cobblestone', 'deepslate'], count: () => api.cobbleCount(), need: () => api.haveEnd('_pickaxe') > 0, why: 'butuh pickaxe' },
    coal:  { list: () => ['coal_ore', 'deepslate_coal_ore'], count: () => api.have('coal'), need: () => api.haveEnd('_pickaxe') > 0, why: 'butuh pickaxe' },
    iron:  { list: () => ['iron_ore', 'deepslate_iron_ore'], count: () => api.have('raw_iron') + api.have('iron_ore') + api.have('iron_ingot'), need: () => api.hasAny(['stone_pickaxe', 'iron_pickaxe', 'diamond_pickaxe', 'netherite_pickaxe']), why: 'butuh stone_pickaxe' },
  };
  const CRAFTABLE = new Set(['wooden_pickaxe', 'wooden_sword', 'wooden_axe', 'stone_pickaxe', 'stone_sword', 'stone_axe', 'iron_pickaxe', 'iron_sword', 'iron_axe', 'furnace']);

  async function doMine(a) {
    const spec = MINE[String(a.t || '').toLowerCase()];
    if (!spec) return { ok: false, msg: 'mine t harus log/stone/coal/iron' };
    if (!spec.need()) return { ok: false, msg: `mine ${a.t}: ${spec.why}` };
    const n = clamp(a.n, 1, 16);
    const isLog = String(a.t).toLowerCase() === 'log';
    const r = await api.mineBatch(spec.list(), `AI: mine ${a.t}`, spec.count() + n, spec.count, isLog ? 40 : n, isLog ? 4 : 0);
    if (r === 'none') return { ok: false, msg: `mine ${a.t}: tidak ada ${a.t} dalam 48 blok (coba move/tunnel/ jelajah)` };
    if (r === 'fail') return { ok: false, msg: `mine ${a.t}: gagal berulang` };
    return { ok: r === 'ok', msg: `mine ${a.t} ${r === 'ok' ? 'berhasil' : 'belum ada hasil'} (sekarang ${spec.count()})` };
  }

  async function doCraft(a) {
    const item = String(a.item || '').toLowerCase();
    if (item === 'planks') return (await api.makePlanks(8)) ? { ok: true, msg: 'craft planks' } : { ok: false, msg: 'craft planks: tidak punya log' };
    if (item === 'stick') return (await api.ensureSticks(Math.max(4, api.have('stick') + 2))) ? { ok: true, msg: 'craft stick' } : { ok: false, msg: 'craft stick: butuh planks' };
    if (item === 'crafting_table') {
      if (api.have('crafting_table')) return { ok: true, msg: 'sudah punya crafting_table' };
      if (api.haveEnd('_planks') < 4 && !(await api.makePlanks(4))) return { ok: false, msg: 'crafting_table: butuh 4 papan (tebang pohon)' };
      return (await api.craft('crafting_table', 1)) ? { ok: true, msg: 'craft crafting_table' } : { ok: false, msg: 'craft crafting_table gagal' };
    }
    if (!CRAFTABLE.has(item)) return { ok: false, msg: `craft ${item}: item tidak diizinkan` };
    if (item !== 'furnace' && !(await api.ensureSticks(3))) return { ok: false, msg: `craft ${item}: butuh stick/papan` };
    const tb = await api.getTable();
    if (!tb) return { ok: false, msg: `craft ${item}: tidak bisa menyiapkan crafting_table` };
    return (await api.craft(item, 1, tb)) ? { ok: true, msg: `craft ${item}` } : { ok: false, msg: `craft ${item} gagal (bahan kurang?)` };
  }

  async function execAction(a) {
    const t = String(a && a.a || '').toLowerCase();
    switch (t) {
      case 'mine': return await doMine(a);
      case 'craft': return await doCraft(a);
      case 'equip': {
        const it = api.items().find(i => i.name === String(a.item || ''));
        if (!it) return { ok: false, msg: `equip ${a.item}: tidak ada di inventory` };
        try { await bot.equip(it, 'hand'); return { ok: true, msg: `pegang ${it.name}` }; } catch (e) { return { ok: false, msg: `equip gagal: ${e.message}` }; }
      }
      case 'eat': return (await api.eat()) ? { ok: true, msg: 'makan' } : { ok: false, msg: 'tidak bisa makan (kenyang / tidak ada makanan)' };
      case 'wait': await sleep(clamp(a.ms, 300, 3000)); return { ok: true, msg: 'tunggu' };
      case 'done': return { ok: true, msg: 'selesai', done: true };
      default: return await moves.act(a);
    }
  }

  function brief(a) {
    return [a.a, a.t || a.d || a.item || '', a.n || ''].filter(Boolean).join(' ');
  }

  async function runActions(actions) {
    const results = [];
    let done = false;
    for (const a of actions.slice(0, MAX_ACTIONS)) {
      if (!S.running || !bot.entity || bot.health <= 0) break;
      while (S.hold) await sleep(200);                 // sedang makan
      if (api.danger()) { results.push('berhenti: ada musuh dekat'); break; }
      moves.setHeading();
      let r;
      try { r = await execAction(a); } catch (e) { r = { ok: false, msg: `error: ${String(e.message).slice(0, 60)}` }; }
      results.push(`${brief(a)}: ${r.ok ? 'OK' : 'GAGAL'} ${r.msg}`.slice(0, 120));
      if (r.done) { done = true; break; }
      if (!r.ok) break;
    }
    return { results, done };
  }

  /* ---------- kendali ---------- */
  function begin(mode, reason) {
    P.active = true; P.cycles = 0; P.startedAt = Date.now(); P.fails = 0; P.last = []; P.mode = mode; P.reason = reason;
    S.pilot = true;
    try { bot.pathfinder.setGoal(null); bot.clearControlStates(); } catch { /* abaikan */ }
    say('sys', mode === 'full' ? 'AI pilot: AI memegang kendali penuh.' : `AI pilot: bot macet (${reason}); AI mengambil alih untuk membebaskan bot.`);
  }
  function end(why) {
    if (!P.active) return;
    P.active = false; S.pilot = false; S.needHelp = null; S.helpHits = []; S.cool = {};
    try { bot.clearControlStates(); } catch { /* abaikan */ }
    say('sys', `AI pilot selesai (${why}); autopilot biasa dilanjutkan.`);
  }

  async function cycle() {
    const wait = MIN_GAP_MS - (Date.now() - P.lastCallAt);
    if (wait > 0) await sleep(wait);
    if (!S.running) return;
    P.lastCallAt = Date.now();
    const reason = P.mode === 'full' ? 'kendali penuh AI' : (P.reason || 'bot macet');
    let text;
    try {
      text = await hooks.llm([{ role: 'system', content: SYSTEM }, { role: 'user', content: observe(reason) }]);
    } catch (e) {
      if (e.code === 'TOKENS') { end('token AI habis'); return; }
      P.fails++;
      say('err', `AI pilot: ${e.message}`);
      if (e.code === 'RATE') await sleep(8000); else await sleep(3000);
      if (P.fails >= 3 && P.mode === 'rescue') end('AI tidak merespons');
      return;
    }
    const plan = parse(text);
    if (!plan || !plan.actions.length) {
      P.fails++;
      say('err', `AI pilot: balasan tidak terbaca${String(text || '').trim() ? '' : ' (kosong)'}`);
      if (P.fails >= 3 && P.mode === 'rescue') end('balasan AI tidak terbaca');
      return;
    }
    P.fails = 0;
    const { results, done } = await runActions(plan.actions);
    P.last = results.slice(-6);
    say('sys', `AI pilot${plan.note ? ' — ' + String(plan.note).slice(0, 80) : ''}: ${results.join(' | ') || 'tidak ada aksi'}`);
    P.cycles++;
    if (done && P.mode === 'rescue') end('AI menyatakan bot sudah bebas');
    else if (P.mode === 'rescue' && (P.cycles >= RESCUE_MAX_CYCLES || Date.now() - P.startedAt > RESCUE_MAX_MS)) end('batas waktu bantuan');
  }

  async function run() {
    const myRun = S.runId;
    while (S.running && S.runId === myRun) {
      const mode = hooks.mode();                       // 'off' | 'rescue' | 'full'
      const want = mode === 'full' || (mode === 'rescue' && !!S.needHelp);
      if (!want) {
        if (P.active) end(mode === 'off' ? 'AI pilot dimatikan' : 'mode berubah');
        if (mode === 'off') { S.needHelp = null; S.helpHits = []; }
        await sleep(700);
        continue;
      }
      if (P.active && P.mode !== mode) end('mode berubah');
      if (!P.active) begin(mode, S.needHelp ? S.needHelp.reason : '');
      try { await cycle(); } catch (e) { say('err', `AI pilot error: ${e.message}`); await sleep(2000); }
    }
    if (P.active && S.runId === myRun) end('survival berhenti');
  }

  return { run, state: P };
}

module.exports = { createPilot };
