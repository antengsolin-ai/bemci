'use strict';
/*
  ZEXZO BOT — Launcher otomatis (v2, Cloudflare Tunnel lebih stabil)
  - Install dependency Node.js jika belum ada
  - Install cloudflared jika belum ada
  - Jalankan server.js di port 20853
  - Buat Cloudflare Quick Tunnel (HTTP/2, dengan fallback QUIC)
  - Tunggu koneksi benar-benar siap sebelum menampilkan URL publik
*/

const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const https = require('https');
const http = require('http');

const PORT = Number(process.env.SERVER_PORT) || 20853;   // Pterodactyl mengisi SERVER_PORT otomatis
const ROOT = __dirname;
const ON_PTERO = !!(process.env.P_SERVER_UUID || process.env.SERVER_PORT || process.env.PTERODACTYL);
// Cache & folder sementara npm ditaruh di dalam folder bot (bukan /home/container/.npm atau /tmp)
const NPM_ENV = {
  ...process.env,
  npm_config_cache: path.join(ROOT, '.npm-cache'),
  TMPDIR: path.join(ROOT, '.tmp'),
  npm_config_update_notifier: 'false',
};
try { fs.mkdirSync(NPM_ENV.npm_config_cache, { recursive: true }); fs.mkdirSync(NPM_ENV.TMPDIR, { recursive: true }); } catch {}
const BIN_DIR = path.join(ROOT, 'bin');
const CF_BIN = path.join(BIN_DIR, process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  red: '\x1b[31m', green: '\x1b[32m', yellow: '\x1b[33m',
  blue: '\x1b[34m', magenta: '\x1b[35m', cyan: '\x1b[36m', white: '\x1b[37m',
};

function banner() {
  const L = [
    ' ██████╗ ███████╗███████╗██╗   ██╗██╗  ██╗ ██████╗     ██████╗  ██████╗ ██████╗     ███╗   ███╗ ██████╗ ',
    '██╔═══██╗╚══███╔╝╚══███╔╝╚██╗ ██╔╝╚██╗██╔╝██╔═══██╗    ██╔══██╗██╔═══██╗╚══██╔╝    ████╗ ████║██╔════╝ ',
    '██║   ██║  ███╔╝   ███╔╝  ╚████╔╝  ╚███╔╝ ██║   ██║    ██████╔╝██║   ██║   ██║     ██╔████╔██║██║      ',
    '██║   ██║ ███╔╝   ███╔╝    ╚██╔╝   ██╔██╗ ██║   ██║    ██╔══██╗██║   ██║   ██║     ██║╚██╔╝██║██║      ',
    '╚██████╔╝███████╗███████╗   ██║   ██╔╝ ██╗╚██████╔╝    ██████╔╝╚██████╔╝   ██║     ██║ ╚═╝ ██║╚██████╗ ',
    ' ╚═════╝ ╚══════╝╚══════╝   ╚═╝   ╚═╝  ╚═╝ ╚═════╝     ╚═════╝  ╚═════╝    ╚═╝     ╚═╝     ╚═╝ ╚═════╝ ',
  ];
  console.log('');
  L.forEach((line) => console.log(`  ${C.cyan}${line}${C.reset}`));
  console.log(`  ${C.dim}──────────────────────────────────────────────────────────────────────${C.reset}`);
  console.log(`  ${C.bold}${C.white}Zexzo Bot${C.reset} ${C.dim}— Mineflayer Panel${C.reset}  ${C.dim}|${C.reset}  ${C.green}Port ${PORT}${C.reset}`);
  console.log(`  ${C.dim}──────────────────────────────────────────────────────────────────────${C.reset}`);
  console.log('');
}

const log = {
  step: (m) => console.log(`  ${C.blue}▸${C.reset} ${m}`),
  ok:   (m) => console.log(`  ${C.green}✔${C.reset} ${m}`),
  warn: (m) => console.log(`  ${C.yellow}!${C.reset} ${m}`),
  err:  (m) => console.log(`  ${C.red}✖${C.reset} ${m}`),
  info: (m) => console.log(`  ${C.dim}${m}${C.reset}`),
};

/* ---------- 1. Pastikan dependency Node.js ---------- */
function ensureDeps() {
  log.step('Memeriksa dependency Node.js...');
  const need = ['mineflayer', 'mineflayer-pathfinder', 'vec3'];
  const missing = [];
  for (const d of need) {
    try { require.resolve(d); } catch { missing.push(d); }
  }
  if (!missing.length) {
    log.ok(`Dependency lengkap (${need.join(', ')})`);
    return true;
  }
  log.warn(`Belum terpasang: ${missing.join(', ')} — menjalankan npm install...`);
  const runNpm = () => spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm',
    ['install', ...missing, '--no-audit', '--no-fund', '--loglevel=error', '--prefix', ROOT],
    { cwd: ROOT, stdio: 'inherit', env: NPM_ENV });
  let r = runNpm();
  if (r.status !== 0) {
    log.warn('npm install gagal. Diagnosa disk (df -h = ruang, df -i = jumlah file/inode):');
    for (const a of [['-h', ROOT], ['-i', ROOT]]) { try { spawnSync('df', a, { stdio: 'inherit' }); } catch {} }
    log.info('Mencoba sekali lagi dalam 8 detik...');
    spawnSync('sleep', ['8']);
    try { fs.mkdirSync(NPM_ENV.npm_config_cache, { recursive: true }); fs.mkdirSync(NPM_ENV.TMPDIR, { recursive: true }); } catch {}
    r = runNpm();
  }
  if (r.status !== 0) {
    log.err('npm install gagal lagi. Kalau df -i menunjukkan IUse% 100%, jatah jumlah file hosting habis.');
    return false;
  }
  log.ok('Dependency Node.js terpasang.');
  try { fs.rmSync(NPM_ENV.npm_config_cache, { recursive: true, force: true }); fs.rmSync(NPM_ENV.TMPDIR, { recursive: true, force: true }); } catch {}
  return true;
}

/* ---------- 2. Pastikan cloudflared ---------- */
function cfPlatform() {
  const p = process.platform, a = process.arch;
  if (p === 'linux') {
    if (a === 'x64')   return 'linux-amd64';
    if (a === 'arm64') return 'linux-arm64';
    if (a === 'arm')   return 'linux-arm';
  }
  if (p === 'win32') return 'windows-amd64.exe';
  if (p === 'darwin') {
    if (a === 'x64')   return 'darwin-amd64';
    if (a === 'arm64') return 'darwin-arm64';
  }
  return null;
}

function download(url, dest) {
  return new Promise((resolve, reject) => {
    const file = fs.createWriteStream(dest);
    const get = (u) => {
      https.get(u, (res) => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          get(res.headers.location); return;
        }
        if (res.statusCode !== 200) { reject(new Error(`HTTP ${res.statusCode}`)); return; }
        res.pipe(file);
        file.on('finish', () => file.close(() => resolve()));
      }).on('error', reject);
    };
    get(url);
  });
}

async function ensureCloudflared() {
  log.step('Memeriksa cloudflared...');
  if (fs.existsSync(CF_BIN)) {
    log.ok('cloudflared sudah tersedia di ./bin/');
    return CF_BIN;
  }
  const which = spawnSync(process.platform === 'win32' ? 'where' : 'which',
    ['cloudflared'], { stdio: 'ignore' });
  if (which.status === 0) {
    log.ok('cloudflared ditemukan di PATH sistem.');
    return 'cloudflared';
  }
  fs.mkdirSync(BIN_DIR, { recursive: true });
  const plat = cfPlatform();
  if (!plat) {
    log.err(`Platform ${process.platform}/${process.arch} tidak didukung untuk auto-install cloudflared.`);
    log.info('Install manual dari: https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/');
    return null;
  }
  const url = `https://github.com/cloudflare/cloudflared/releases/latest/download/cloudflared-${plat}`;
  log.warn(`Mengunduh cloudflared (${plat})...`);
  try {
    await download(url, CF_BIN);
    if (process.platform !== 'win32') fs.chmodSync(CF_BIN, 0o755);
    log.ok('cloudflared terpasang di ./bin/');
    return CF_BIN;
  } catch (e) {
    log.err(`Gagal mengunduh cloudflared: ${e.message}`);
    return null;
  }
}

/* ---------- 3. Jalankan server.js ---------- */
function startServer() {
  return new Promise((resolve, reject) => {
    log.step('Menjalankan server.js...');
    const child = spawn(process.execPath, [path.join(ROOT, 'server.js')], {
      cwd: ROOT,
      env: { ...process.env, PORT: String(PORT), ZEX_SKIP_INSTALL: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let started = false;
    const onData = (buf) => {
      const text = buf.toString();
      process.stdout.write(text);
      if (!started && /jalan di http/i.test(text)) {
        started = true;
        resolve({ child, started: true });
      }
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (b) => process.stderr.write(b.toString()));
    child.on('exit', (code) => {
      if (!started) reject(new Error(`server.js keluar (code ${code})`));
    });
    setTimeout(() => {
      if (!started) { started = true; resolve({ child, started: true }); }
    }, 4000);
  });
}

/* ---------- 4. Cek apakah hostname tunnel sudah resolve & bisa diakses ---------- */
function probeUrl(url, timeoutMs = 6000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok, reason) => { if (!done) { done = true; resolve({ ok, reason }); } };
    try {
      const u = new URL(url);
      const req = https.request({
        hostname: u.hostname,
        path: '/',
        method: 'GET',
        timeout: timeoutMs,
        headers: { 'User-Agent': 'zexzo-start-probe/1.0' },
      }, (res) => {
        finish(true, `HTTP ${res.statusCode}`);
        res.resume();
      });
      req.on('timeout', () => { req.destroy(); finish(false, 'timeout'); });
      req.on('error', (e) => finish(false, e.code || e.message));
      req.end();
    } catch (e) { finish(false, e.message); }
  });
}

/* ---------- 5. Jalankan Cloudflare Quick Tunnel dengan protokol yang bisa diatur ---------- */
function startTunnelOnce(cfCmd, protocol) {
  return new Promise((resolve) => {
    const args = [
      'tunnel',
      '--url', `http://localhost:${PORT}`,
      '--no-autoupdate',
    ];
    if (protocol) args.push('--protocol', protocol);

    log.info(`Protokol: ${protocol || 'default (quic)'}`);
    const child = spawn(cfCmd, args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'pipe'] });

    let url = null;
    let connected = false;
    let killed = false;
    const buf = [];

    const handle = (data) => {
      const text = data.toString();
      buf.push(text);
      // URL trycloudflare.com
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i.exec(text);
      if (m && !url) url = m[0];
      // Tanda tunnel benar-benar terhubung ke edge Cloudflare
      if (/Registered tunnel connection|Connection [0-9a-f-]+ registered|INF Connection .* registered/i.test(text)) {
        connected = true;
      }
    };

    child.stdout.on('data', handle);
    child.stderr.on('data', handle);

    const cleanup = () => {
      if (killed) return;
      killed = true;
      try { child.kill(); } catch {}
    };

    child.on('error', (e) => {
      cleanup();
      resolve({ child: null, url: null, connected: false, log: buf.join(''), error: e.message });
    });
    child.on('exit', (code) => {
      resolve({ child: connected ? child : null, url, connected, log: buf.join(''), error: `exit ${code}` });
    });

    // Batas waktu total untuk menunggu koneksi siap
    const startAt = Date.now();
    const timer = setInterval(() => {
      if (killed) { clearInterval(timer); return; }
      if (connected && url) {
        clearInterval(timer);
        resolve({ child, url, connected: true, log: buf.join('') });
        return;
      }
      // Deteksi rate limit / error fatal lebih awal
      const joined = buf.join('');
      if (/429|too many requests/i.test(joined)) {
        clearInterval(timer);
        cleanup();
        resolve({ child: null, url, connected: false, log: joined, error: 'rate limit (429)' });
        return;
      }
      // Batas 35 detik
      if (Date.now() - startAt > 35000) {
        clearInterval(timer);
        cleanup();
        resolve({ child: null, url, connected: false, log: joined, error: 'timeout menunggu koneksi' });
      }
    }, 500);
  });
}

async function startTunnel(cfCmd) {
  log.step('Membuat Cloudflare Quick Tunnel...');

  // Coba HTTP/2 dulu (TCP) — paling stabil kalau jaringan blokir UDP/QUIC
  let r = await startTunnelOnce(cfCmd, 'http2');

  if (!r.connected) {
    if (r.error && /rate limit|429/i.test(r.error)) {
      log.err('Cloudflare menolak pembuatan tunnel (rate limit 429).');
      log.info('Tunggu beberapa menit lalu jalankan ulang. Quick Tunnel dibatasi per-IP.');
      return null;
    }
    log.warn(`HTTP/2 gagal (${r.error || 'tidak terhubung'}). Mencoba QUIC...`);
    r = await startTunnelOnce(cfCmd, 'quic');
  }

  if (!r.connected || !r.url) {
    log.err('Tunnel tidak bisa terhubung ke Cloudflare.');
    // Tampilkan 15 baris log terakhir dari cloudflared untuk diagnosis
    const lines = (r.log || '').split('\n').filter(Boolean).slice(-15);
    if (lines.length) {
      log.info('Cuplikan log cloudflared:');
      lines.forEach((l) => console.log(`    ${C.dim}${l}${C.reset}`));
    }
    log.info(`Coba manual: ./bin/cloudflared tunnel --url http://localhost:${PORT} --protocol http2`);
    return null;
  }

  // Verifikasi hostname benar-benar resolve & bisa diakses dari mesin ini
  log.step('Memverifikasi URL publik...');
  for (let i = 1; i <= 5; i++) {
    const probe = await probeUrl(r.url);
    if (probe.ok) {
      log.ok(`URL aktif (${probe.reason})`);
      return { child: r.child, url: r.url };
    }
    log.info(`Percobaan ${i}/5: ${probe.reason}`);
    await new Promise((res) => setTimeout(res, 2500));
  }

  log.warn('Tunnel terhubung tapi URL belum resolve dari mesin ini.');
  log.info('Kemungkinan DNS lokal belum propagasi. Coba akses dari jaringan lain.');
  return { child: r.child, url: r.url };
}

/* ---------- MAIN ---------- */
(async () => {
  banner();

  if (!ensureDeps()) { process.exit(1); }
  if (ON_PTERO) log.ok(`Pterodactyl terdeteksi (port ${PORT}). Tunnel Cloudflare tetap dijalankan supaya domain tanpa port.`);
  const cf = await ensureCloudflared();
  if (!cf) log.warn(ON_PTERO
    ? `Tanpa cloudflared, panel hanya bisa lewat Address server + port ${PORT}.`
    : 'Tanpa cloudflared, panel hanya bisa diakses via localhost.');

  let serverProc;
  try {
    serverProc = await startServer();
    log.ok(`Server berjalan di ${C.cyan}http://localhost:${PORT}${C.reset}`);
  } catch (e) {
    log.err(e.message);
    process.exit(1);
  }

  let tunnelInfo = null;
  if (cf) tunnelInfo = await startTunnel(cf);

  console.log('');
  console.log(`  ${C.dim}──────────────────────────────────────────────────────────────────────${C.reset}`);
  if (tunnelInfo && tunnelInfo.url) {
    console.log(`  ${C.bold}${C.green}PUBLIK${C.reset}  : ${C.bold}${C.cyan}${tunnelInfo.url}${C.reset}`);
  } else {
    console.log(`  ${C.bold}${C.yellow}PUBLIK${C.reset}  : ${C.dim}(tunnel tidak aktif)${C.reset}`);
  }
  console.log(`  ${C.bold}LOKAL ${C.reset}  : ${C.cyan}http://localhost:${PORT}${C.reset}`);
  console.log(`  ${C.bold}SERVER${C.reset}  : ${C.cyan}alwination.id${C.reset}`);
  console.log(`  ${C.dim}──────────────────────────────────────────────────────────────────────${C.reset}`);
  console.log(`  ${C.dim}Akun pertama yang daftar otomatis jadi admin.${C.reset}`);
  console.log(`  ${C.dim}Tekan Ctrl+C untuk berhenti.${C.reset}`);
  console.log('');

  const shutdown = () => {
    log.info('Menghentikan...');
    try { tunnelInfo && tunnelInfo.child && tunnelInfo.child.kill(); } catch {}
    try { serverProc.child.kill(); } catch {}
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
})();