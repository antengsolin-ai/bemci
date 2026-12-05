'use strict';
/*
  HUMAN v1 — helper supaya gerakan bot terasa seperti orang, tapi tidak lambat banget.
  - lookAt halus (kamera berputar bertahap, bukan langsung snap) + sedikit goyangan
  - jeda reaksi acak, jeda berpikir antar tugas
  - kadang menoleh sekitar saat diam
  - interval serangan acak (bukan metronom)
*/

const sleep = ms => new Promise(r => setTimeout(r, ms));
const rand = (a, b) => a + Math.random() * (b - a);
const chance = p => Math.random() < p;
const TAU = Math.PI * 2;

function wrapAngle(a) {
  while (a > Math.PI) a -= TAU;
  while (a < -Math.PI) a += TAU;
  return a;
}

function createHuman(bot, alive = () => true) {
  const H = { busyLooking: false };

  function anglesTo(point) {
    const eye = bot.entity.position.offset(0, bot.entity.height || 1.62, 0);
    const dx = point.x - eye.x, dy = point.y - eye.y, dz = point.z - eye.z;
    return { yaw: Math.atan2(-dx, -dz), pitch: Math.atan2(dy, Math.sqrt(dx * dx + dz * dz)) };
  }

  // Putar kamera bertahap ke sudut tujuan. maxMs membatasi total waktu supaya tidak lambat.
  async function lookTo(yaw, pitch, maxMs = 700) {
    if (!bot.entity) return;
    const end = Date.now() + maxMs;
    let steps = 0;
    while (alive() && Date.now() < end && steps++ < 30) {
      const dYaw = wrapAngle(yaw - bot.entity.yaw);
      const dPitch = pitch - bot.entity.pitch;
      if (Math.abs(dYaw) < 0.03 && Math.abs(dPitch) < 0.03) break;
      // Ease: ambil sebagian dari sisa jarak, dengan batas minimum dan maksimum per langkah.
      const k = rand(0.28, 0.45);
      const stepYaw = Math.sign(dYaw) * Math.min(Math.abs(dYaw), Math.max(0.05, Math.abs(dYaw) * k));
      const stepPitch = Math.sign(dPitch) * Math.min(Math.abs(dPitch), Math.max(0.03, Math.abs(dPitch) * k));
      const ny = bot.entity.yaw + stepYaw + rand(-0.004, 0.004);
      const np = Math.max(-1.45, Math.min(1.45, bot.entity.pitch + stepPitch + rand(-0.003, 0.003)));
      try { const p = bot.look(ny, np, true); if (p && p.catch) p.catch(() => {}); } catch { return; }
      await sleep(rand(38, 70));
    }
  }

  async function lookAtPoint(point, maxMs = 700) {
    if (!bot.entity || !point) return;
    const a = anglesTo(point);
    await lookTo(a.yaw, a.pitch, maxMs);
  }

  // Bidik target dengan sedikit melenceng acak (manusia tidak presisi sempurna).
  async function aimAtEntity(e, maxMs = 450) {
    if (!e || !e.position) return;
    const h = (e.height || 1.6) * rand(0.55, 0.9);
    await lookAtPoint(e.position.offset(rand(-0.18, 0.18), h, rand(-0.18, 0.18)), maxMs);
  }

  // Pandang pusat blok dengan sedikit variasi.
  async function aimAtBlock(b, maxMs = 650) {
    if (!b || !b.position) return;
    await lookAtPoint(b.position.offset(rand(0.3, 0.7), rand(0.3, 0.7), rand(0.3, 0.7)), maxMs);
  }

  // Noleh-noleh kecil saat diam.
  async function glance() {
    if (!bot.entity || !alive()) return;
    const yaw = bot.entity.yaw + rand(-1.3, 1.3);
    const pitch = Math.max(-0.6, Math.min(0.5, bot.entity.pitch + rand(-0.35, 0.35)));
    await lookTo(yaw, pitch, 600);
    if (chance(0.3)) { await sleep(rand(150, 450)); await lookTo(yaw + rand(-0.8, 0.8), rand(-0.25, 0.2), 500); }
  }

  const think = (min = 120, max = 450) => sleep(rand(min, max));
  // Jeda antar tugas: biasanya singkat, kadang lebih lama (4%).
  async function pause() {
    if (chance(0.04)) { await glance(); await sleep(rand(600, 1600)); }
    else await sleep(rand(160, 620));
  }
  // Interval antar pukulan pedang (cooldown ~0.6 dtk, ditambah variasi).
  const attackGap = () => rand(620, 860);

  return { H, rand, chance, sleep, lookTo, lookAtPoint, aimAtEntity, aimAtBlock, glance, think, pause, attackGap };
}

module.exports = { createHuman, rand, chance, sleep };
