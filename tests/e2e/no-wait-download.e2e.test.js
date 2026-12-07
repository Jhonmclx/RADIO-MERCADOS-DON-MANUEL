// Al recargarse, el TV suena YA con lo que tiene guardado; lo nuevo se baja por detrás. Una mezcla que falla
// no se vuelve a descargar en cada revisión.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { startServer, AdminClient, makeFixtures, waitFor, tmpDir, ROOT } from '../helpers.js';

const DIR = path.join(ROOT, 'tests', 'fixtures', 'generated');
const FIX = makeFixtures(DIR);
const LONG = path.join(DIR, 'remix-largo-150.mp3');
if (!fs.existsSync(LONG)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'sine=frequency=500:sample_rate=44100:duration=150', '-c:a', 'libmp3lame', '-b:a', '64k', LONG]);
const PW = process.env.PLAYWRIGHT_MODULE || '/opt/npm-tools/node_modules/playwright/index.mjs';
let chromium = null;
try { ({ chromium } = await import(fs.existsSync(PW) ? PW : 'playwright')); } catch { /* sin Playwright */ }

test('recarga: suena de inmediato aunque haya música nueva bajando; lo que falla no se reintenta en bucle', { skip: !chromium && 'Playwright no está disponible', timeout: 8 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('e2e-nowait') });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    await admin.upload('song', FIX.song1);
    await admin.upload('ad', FIX.ad1, { name: 'A', activate: '1' });
    await waitFor(async () => (await admin.get('/api/admin/ads')).data.ads.some((a) => a.status === 'listo') && (await admin.get('/api/admin/music')).data.songs.some((s) => s.status === 'listo'), { label: 'contenido listo' });
    await admin.put('/api/admin/settings', { songsBetweenAds: 3, adsPerBlock: 1, musicShuffle: false });

    const ctx = await browser.newContext(); const page = await ctx.newPage();
    await page.goto(`${srv.url}/player/terminal?local=1`);
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && !document.getElementById('baudio').paused), { timeout: 60_000, label: 'TV sonando' });

    // Llega una mezcla nueva; su descarga se queda «colgada» (como una mezcla de 1 hora por Internet lento).
    await admin.upload('song', LONG);
    await waitFor(async () => (await admin.get('/api/admin/music')).data.songs.filter((s) => s.status === 'listo').length === 2, { label: 'mezcla lista' });
    const newId = Math.max(...(await admin.get('/api/admin/music')).data.songs.map((s) => s.id));
    let hits = 0; let hold = true;
    await ctx.route('**/media/**', async (route) => {
      const u = route.request().url();
      if (u.includes(`/media/local/song/${newId}/`)) { hits++; if (hold) { await new Promise((r) => setTimeout(r, 25_000)); return route.abort(); } }
      return route.continue();
    });

    // Recarga (como al prender el TV o al actualizarse): debe sonar en pocos segundos, sin esperar la mezcla.
    await page.reload();
    const t0 = Date.now();
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && !document.getElementById('baudio').paused && document.getElementById('wait').className.indexOf('hidden') >= 0), { timeout: 10_000, label: 'suena enseguida tras recargar' });
    console.log(`sonó ${(Date.now() - t0) / 1000}s después de recargar`);

    // La mezcla falló (se cortó): queda en pausa 30 min, y una nueva revisión no la vuelve a bajar.
    await waitFor(async () => page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('rmdm-skip-terminal') || '{}')).length === 1), { timeout: 60_000, label: 'mezcla marcada para no reintentar' });
    const before = hits;
    await admin.put('/api/admin/settings', { songsBetweenAds: 2, adsPerBlock: 1, musicShuffle: false }); // fuerza revisión por el reporte
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.manifest.songsBetweenAds === 2), { timeout: 60_000, label: 'TV recibió el cambio' });
    assert.equal(hits, before, 'no volvió a descargar la mezcla que falló');
    assert.equal(await page.evaluate(() => !document.getElementById('baudio').paused || !!window.RMDM_video.B.current), true, 'sigue sonando');
    hold = false;
  } finally { await browser.close(); await srv.stop(); }
});
