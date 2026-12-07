// Duración máxima por canción (remixes largos): al llegar al tope, la canción se corta con desvanecimiento y
// entra el bloque comercial (modo local).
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

test('duración máxima: la canción se corta y entra el comercial', { skip: !chromium && 'Playwright no está disponible', timeout: 8 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('e2e-limit') });
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    await admin.upload('song', LONG);
    await admin.upload('ad', FIX.ad1, { name: 'A', activate: '1' });
    await waitFor(async () => (await admin.get('/api/admin/ads')).data.ads.some((a) => a.status === 'listo') && (await admin.get('/api/admin/music')).data.songs.some((s) => s.status === 'listo'), { label: 'contenido listo' });

    // Validación: menos de 1 minuto no se acepta; 0 = sin límite.
    assert.equal((await admin.put('/api/admin/settings', { songsBetweenAds: 1, maxSongSeconds: 30 })).status, 400);
    const ok = await admin.put('/api/admin/settings', { songsBetweenAds: 1, adsPerBlock: 1, maxSongSeconds: 60, musicShuffle: false });
    assert.equal(ok.status, 200); assert.equal(ok.data.settings.maxSongSeconds, 60);

    const page = await (await browser.newContext()).newPage();
    await page.goto(`${srv.url}/player/terminal?local=1`);
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.active && window.RMDM.backup.manifest.maxSongSeconds === 60 && !document.getElementById('baudio').paused && !window.RMDM_video.B.current),
      { timeout: 60_000, label: 'remix sonando con tope de 60 s' });
    // Antes del tope sigue sonando
    await page.evaluate(() => { document.getElementById('baudio').currentTime = 50; });
    await page.waitForTimeout(2500);
    assert.equal(await page.evaluate(() => !document.getElementById('baudio').paused && !window.RMDM_video.B.current), true, 'antes de 60 s la canción sigue');
    // Se adelanta a 59 s: debe cortarse (~3 s de desvanecimiento) y empezar el comercial, sin esperar los 150 s
    await page.evaluate(() => { document.getElementById('baudio').currentTime = 59; });
    await waitFor(async () => page.evaluate(() => !!window.RMDM_video.B.current), { timeout: 15_000, label: 'comercial después del corte' });
    const st = await page.evaluate(() => { const a = document.getElementById('baudio'); return { paused: a.paused, t: a.currentTime, vol: a.volume }; });
    assert.equal(st.paused, true, 'la canción quedó detenida');
    assert.ok(st.t < 80, `se cortó antes del final (t=${st.t})`);
    assert.equal(st.vol, 1, 'el volumen queda listo para la siguiente canción');
    // Al terminar el comercial, la mezcla sigue donde iba (cerca del segundo 59), no desde el principio
    await page.evaluate(() => { const v = document.getElementById('bvideo'); v.currentTime = Math.max(0, v.duration - 0.2); });
    await waitFor(async () => page.evaluate(() => { const a = document.getElementById('baudio'); return !a.paused && !window.RMDM_video.B.current && a.currentTime > 50 && a.currentTime < 75; }), { timeout: 20_000, label: 'la mezcla sigue donde iba' });
    // Y el nuevo tramo no se corta enseguida: cuenta 60 s desde donde retomó
    await page.waitForTimeout(4000);
    assert.equal(await page.evaluate(() => !document.getElementById('baudio').paused && !window.RMDM_video.B.current && document.getElementById('baudio').volume === 1), true, 'el tramo retomado sigue sonando a volumen normal');

    // Sin límite (0): la canción no se corta
    await admin.put('/api/admin/settings', { songsBetweenAds: 1, adsPerBlock: 1, maxSongSeconds: 0, musicShuffle: false });
    await waitFor(async () => page.evaluate(() => window.RMDM.backup.manifest.maxSongSeconds === 0), { timeout: 60_000, label: 'TV recibe sin límite' });
    await page.evaluate(() => { document.getElementById('baudio').currentTime = 65; });
    await page.waitForTimeout(5000);
    assert.equal(await page.evaluate(() => !document.getElementById('baudio').paused && !window.RMDM_video.B.current), true, 'sin límite la canción sigue después de 60 s');
  } finally { await browser.close(); await srv.stop(); }
});
