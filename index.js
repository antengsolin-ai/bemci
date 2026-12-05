'use strict';
// Launcher tipis untuk Pterodactyl: egg Node biasanya menjalankan "node index.js" dari /home/container.
// Semua file bot ada di folder ./bot, jadi file ini cuma meneruskan ke bot/start.js.
const { spawn } = require('child_process');
const path = require('path');
const dir = path.join(__dirname, 'bot');
const child = spawn(process.execPath, [path.join(dir, 'start.js')], { cwd: dir, stdio: 'inherit', env: process.env });
const fwd = sig => () => { try { child.kill(sig); } catch {} };
process.on('SIGINT', fwd('SIGINT'));
process.on('SIGTERM', fwd('SIGTERM'));
child.on('exit', code => process.exit(code == null ? 0 : code));
