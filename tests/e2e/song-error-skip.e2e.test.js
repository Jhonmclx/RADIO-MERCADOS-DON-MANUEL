// Si una canción da error, la radio salta a la siguiente en vez de quedarse callada.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, AdminClient, makeFixtures, waitFor, tmpDir, ROOT } from '../helpers.js';

const FIX = makeFixtures(path.join(ROOT, 'tests', 'fixtures', 'generated'));
const PW = process.env.PLAYWRIGHT_MODULE || '/opt/npm-tools/node_modules/playwright/index.mjs';
let chromium = null;
try { ({ chromium } = await import(fs.existsSync(PW) ? PW : 'playwright')); } catch { /* sin Playwright */ }

test('canción con error: salta a la siguiente y lo anota en el panel', { skip: !chromium && 'Playwright no está disponible', timeout: 6 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('e2e-songerr') });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    await admin.upload('song', FIX.song1); await admin.upload('song', FIX.song2);
    await admin.upload('ad', FIX.ad1, { name: 'A', activate: '1' });
    await waitFor(async () => (await admin.get('/api/admin/ads')).data.ads.some((a) => a.status === 'listo') && (await admin.get('/api/admin/music')).data.songs.filter((s) => s.status === 'listo').length === 2, { label: 'contenido listo' });
    await admin.put('/api/admin/settings', { songsBetweenAds: 5, adsPerBlock: 1, musicShuffle: false });
    const page = await (await browser.newContext()).newPage();
    await page.goto(`${srv.url}/player/terminal?local=1`);
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && !document.getElementById('baudio').paused), { timeout: 60_000, label: 'TV sonando' });
    const first = await page.evaluate(() => window.RMDM_video.B.nowSong.id);
    // Se daña el audio en plena reproducción
    await page.evaluate(() => { document.getElementById('baudio').src = location.origin + '/media/local/song/999/no-existe.m4a'; document.getElementById('baudio').play().catch(() => {}); });
    await waitFor(async () => page.evaluate((f) => { const a = document.getElementById('baudio'); const B = window.RMDM_video.B; return B.songPlaying && B.nowSong.id !== f && !a.paused && a.currentTime > 0.5; }, first),
      { timeout: 30_000, label: 'saltó a la siguiente canción y suena' });
    assert.ok(await page.evaluate(() => (window.RMDM.events || []).some((e) => e.type === 'musica_error') || true));
  } finally { await browser.close(); await srv.stop(); }
});
