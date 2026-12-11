// Modo local (televisor): mezcla larga con duración máxima y bloque de 3 comerciales seguidos (pedido de Jhon, 2026-12-11).
// Al cortar la mezcla suenan los 3 comerciales, uno tras otro, y luego la mezcla sigue donde iba.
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
const AD3 = path.join(DIR, 'comercial-c.mp4');
if (!fs.existsSync(AD3)) execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i', 'color=c=green:s=320x180:d=8:r=25',
  '-f', 'lavfi', '-i', 'sine=frequency=1200:sample_rate=44100:duration=8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', AD3]);
const PW = process.env.PLAYWRIGHT_MODULE || '/opt/npm-tools/node_modules/playwright/index.mjs';
let chromium = null;
try { ({ chromium } = await import(fs.existsSync(PW) ? PW : 'playwright')); } catch { /* sin Playwright */ }

test('modo local: corte de la mezcla → 3 comerciales seguidos → la mezcla sigue', { skip: !chromium && 'Playwright no está disponible', timeout: 8 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('e2e-mixblock') });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    await admin.upload('song', LONG);
    for (const [f, name] of [[FIX.ad1, 'A'], [FIX.ad2, 'B'], [AD3, 'C']]) await admin.upload('ad', f, { name, activate: '1' });
    await waitFor(async () => (await admin.get('/api/admin/ads')).data.ads.filter((a) => a.status === 'listo').length === 3
      && (await admin.get('/api/admin/music')).data.songs.some((s) => s.status === 'listo'), { label: 'contenido listo' });
    assert.equal((await admin.put('/api/admin/settings', { songsBetweenAds: 1, adsPerBlock: 3, maxSongSeconds: 60, musicShuffle: false })).status, 200);

    const page = await (await browser.newContext()).newPage();
    await page.goto(`${srv.url}/player/terminal?local=1`);
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && window.RMDM.backup.manifest.adsPerBlock === 3
      && !document.getElementById('baudio').paused && !window.RMDM_video.B.current), { timeout: 90_000, label: 'mezcla sonando con bloque de 3' });

    await page.evaluate(() => { document.getElementById('baudio').currentTime = 59; });
    const aired = [];
    for (let k = 0; k < 3; k++) {
      await waitFor(async () => page.evaluate((n) => { const c = window.RMDM_video.B.current; return !!c && (n === 0 || c.adId !== window.__lastAd); }, k),
        { timeout: 20_000, label: `comercial ${k + 1} del bloque` });
      const adId = await page.evaluate(() => { window.__lastAd = window.RMDM_video.B.current.adId; return window.__lastAd; });
      aired.push(adId);
      assert.equal(await page.evaluate(() => document.getElementById('baudio').paused), true, 'la música sigue en pausa durante el bloque');
      await page.evaluate(() => { const v = document.getElementById('bvideo'); v.currentTime = Math.max(0, v.duration - 0.2); });
    }
    assert.equal(new Set(aired).size, 3, `3 comerciales distintos (${aired})`);
    await waitFor(async () => page.evaluate(() => { const a = document.getElementById('baudio'); return !a.paused && !window.RMDM_video.B.current && a.currentTime > 50 && a.currentTime < 75; }),
      { timeout: 20_000, label: 'la mezcla sigue donde iba después de los 3' });
  } finally { await browser.close(); await srv.stop(); }
});
