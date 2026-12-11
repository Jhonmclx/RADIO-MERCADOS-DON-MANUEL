// Señal central (FFmpeg real): mezcla larga con duración máxima. Cada tramo dura el tope, después suena el bloque
// completo de comerciales y la mezcla sigue donde iba (pedido de Jhon, 2026-12-11: cada 6 minutos, 3 comerciales).
// Aquí con tope de 60 s para que la prueba no tarde 6 minutos por tramo.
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

test('señal central: tramo de la mezcla → bloque de 3 comerciales → la mezcla sigue donde iba', { timeout: 6 * 60_000 }, async () => {
  const srv = await startServer({ dataDir: tmpDir('mix-cut') });
  try {
    const admin = new AdminClient(srv.url); await admin.login();
    await admin.put('/api/admin/schedule/hours', { hours: Array.from({ length: 7 }, (_, d) => ({ weekday: d, start: '00:00', end: '24:00' })) });
    await admin.upload('song', LONG);
    for (const [f, name] of [[FIX.ad1, 'A'], [FIX.ad2, 'B'], [AD3, 'C']]) await admin.upload('ad', f, { name, activate: '1' });
    await waitFor(async () => (await admin.get('/api/admin/ads')).data.ads.filter((a) => a.status === 'listo').length === 3
      && (await admin.get('/api/admin/music')).data.songs.some((s) => s.status === 'listo'), { label: 'contenido listo' });
    const ok = await admin.put('/api/admin/settings', { songsBetweenAds: 1, adsPerBlock: 3, maxSongSeconds: 60, musicShuffle: false });
    assert.equal(ok.status, 200);

    const asrun = async () => (await admin.get('/api/admin/logs?type=asrun&limit=200')).data.items.slice().reverse()
      .filter((i) => i.kind !== 'slate' && ['emitido', 'interrumpido', 'al_aire'].includes(i.status));
    // Lo que ya estaba al aire antes de la regla se ignora: se mira desde el primer tramo de 60 s.
    const fromFirstCut = (items) => items.slice(items.findIndex((i) => i.kind === 'song' && Math.abs(i.duration_ms - 60_000) < 3000));
    let seq = [];
    await waitFor(async () => {
      const items = await asrun();
      if (!items.some((i) => i.kind === 'song' && Math.abs(i.duration_ms - 60_000) < 3000)) return false;
      seq = fromFirstCut(items);
      return seq.length >= 5;
    }, { timeout: 5 * 60_000, interval: 2000, label: 'tramo, 3 comerciales y el siguiente tramo' });
    assert.deepEqual(seq.slice(0, 5).map((i) => i.kind), ['song', 'ad', 'ad', 'ad', 'song'], 'tramo → 3 comerciales → mezcla');
    assert.equal(new Set(seq.slice(1, 4).map((i) => i.media_id)).size, 3, 'los 3 comerciales son distintos');
    assert.equal(seq[4].media_id, seq[0].media_id, 'vuelve la misma mezcla');
    assert.ok(Math.abs(seq[4].duration_ms - 60_000) < 3000, `el segundo tramo también dura ~60 s (${seq[4].duration_ms} ms)`);
  } finally { await srv.stop(); }
});
