// Modo local (televisor), orden aleatorio: suenan TODAS las canciones antes de repetir, aunque el TV se recargue
// (pedido de Jhon, 2026-12-12: «se repite toda la música sin pasar por las que faltan»).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, AdminClient, waitFor, tmpDir, ROOT } from '../helpers.js';

const DIR = path.join(ROOT, 'tests', 'fixtures', 'generated');
fs.mkdirSync(DIR, { recursive: true });
const SONGS = [300, 400, 500, 600, 700].map((hz) => {
  const f = path.join(DIR, `baraja3m-${hz}.mp3`);
  if (!fs.existsSync(f)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', `sine=frequency=${hz}:sample_rate=44100:duration=180`, '-c:a', 'libmp3lame', '-b:a', '64k', f]);
  return f;
});
const PW = process.env.PLAYWRIGHT_MODULE || '/opt/npm-tools/node_modules/playwright/index.mjs';
let chromium = null;
try { ({ chromium } = await import(fs.existsSync(PW) ? PW : 'playwright')); } catch { /* sin Playwright */ }

test('modo local aleatorio: 5 canciones distintas antes de repetir, con recargas del TV en medio', { skip: !chromium && 'Playwright no está disponible', timeout: 6 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('e2e-shuffle') });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    for (const f of SONGS) await admin.upload('song', f);
    await waitFor(async () => (await admin.get('/api/admin/music')).data.songs.filter((s) => s.status === 'listo').length === 5, { label: 'canciones listas' });
    assert.equal((await admin.put('/api/admin/settings', { songsBetweenAds: 20, musicShuffle: true })).status, 200);

    const page = await (await browser.newContext()).newPage();
    const heard = [];
    const open = async () => {
      await page.goto(`${srv.url}/player/terminal?local=1`);
      await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && window.RMDM.backup.manifest.shuffle && !document.getElementById('baudio').paused),
        { timeout: 90_000, label: 'música sonando' });
    };
    const current = () => page.evaluate(() => window.RMDM_video.B.nowSong && window.RMDM_video.B.nowSong.id);
    await open();
    for (let k = 0; k < 5; k++) {
      const id = await current();
      heard.push(id);
      if (k === 4) break;
      if (k % 2 === 1) await open(); // recarga a mitad: antes se barajaba de nuevo y se repetían
      else {
        await page.evaluate(() => { const a = document.getElementById('baudio'); a.currentTime = Math.max(0, a.duration - 0.3); });
        await waitFor(async () => (await current()) !== id, { timeout: 20_000, label: 'siguiente canción' });
      }
    }
    // Tras una recarga suena la siguiente de la baraja (la que estaba sonando se cuenta como ya escuchada).
    assert.equal(new Set(heard).size, 5, `las 5 suenan antes de repetir (${heard})`);
  } finally { await browser.close(); await srv.stop(); }
});
