/* RADIO MERCADO DON MANUEL — reproductor de sede para televisores.
 * Escrito en JavaScript ES5 a propósito: muchos navegadores de Smart TV son antiguos.
 * Responsabilidades:
 *  - Reproducir la ÚNICA señal central (HLS) y unirse siempre al punto actual de la emisión.
 *  - Mantener un retraso común respecto a la hora oficial de emisión (EXT-X-PROGRAM-DATE-TIME)
 *    para que las cinco sedes suenen alineadas, y MEDIR el desfase real.
 *  - Reconectar solo, informar su estado y confirmar al servidor qué segmentos reprodujo.
 *  - Respaldo local SOLO si el navegador lo admite (service worker + Cache Storage + HTTPS).
 */
(function () {
  'use strict';

  // ---------------------------------------------------------------- utilidades
  function $(id) { return document.getElementById(id); }
  function now() { return new Date().getTime(); }
  function uuid() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    var s = '', i, r;
    for (i = 0; i < 32; i++) { r = Math.floor(Math.random() * 16); s += r.toString(16); if (i === 7 || i === 11 || i === 15 || i === 19) s += '-'; }
    return s;
  }
  function lsGet(k, d) { try { var v = window.localStorage.getItem(k); return v ? JSON.parse(v) : d; } catch (e) { return d; } }
  function lsSet(k, v) { try { window.localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* almacenamiento no disponible */ } }
  function http(method, url, body, cb, timeoutMs) {
    var x = new XMLHttpRequest(); var done = false;
    x.open(method, url, true);
    x.timeout = timeoutMs || 8000;
    if (body) x.setRequestHeader('Content-Type', 'application/json');
    x.onreadystatechange = function () {
      if (x.readyState !== 4 || done) return;
      done = true;
      var data = null; try { data = JSON.parse(x.responseText); } catch (e) { /* ignore */ }
      if (x.status >= 200 && x.status < 300) cb(null, data); else cb(new Error('HTTP ' + x.status), data);
    };
    x.ontimeout = function () { if (!done) { done = true; cb(new Error('tiempo de espera agotado')); } };
    x.onerror = function () { if (!done) { done = true; cb(new Error('sin conexión')); } };
    try { x.send(body ? JSON.stringify(body) : null); } catch (e) { if (!done) { done = true; cb(e); } }
  }

  var m = /\/player\/([a-z0-9-]+)/.exec(location.pathname);
  var SLUG = m ? m[1] : 'sin-sede';
  var API = '/api/public/sites/' + SLUG;
  // Modo local (?local=1): descarga la programación una vez y la reproduce en el propio televisor (casi sin Internet).
  var LOCAL = /[?&]local=1/.test(location.search);
  var video = $('live');
  var P = {
    sessionId: uuid(), state: 'cargando', mode: null, hls: null, cfg: null, configVersion: null,
    clockOffset: 0, clockRtt: null, targetDelay: 18000, seg: 4, delay: null, syncErr: null,
    lastSeq: null, seqs: [], events: lsGet('rmdm-events-' + SLUG, []), backupPlays: lsGet('rmdm-bplays-' + SLUG, []),
    lastError: null, soundOn: false, disconnectedAt: null, lastProgressAt: now(), lastTime: -1, retry: 0,
    engineMode: 'running', backup: { status: 'sin evaluar', ready: false, active: false, manifest: lsGet('rmdm-backup-manifest', null) },
    reloadFailures: 0, waitingForEngine: false, hlsErrors: [], syncLog: []
  };

  function setState(s) { P.state = s; updateBadge(); }
  function logEvent(type, detail) {
    P.events.push({ id: uuid(), type: type, at: serverNow(), detail: detail || null });
    if (P.events.length > 200) P.events.splice(0, P.events.length - 200);
    lsSet('rmdm-events-' + SLUG, P.events);
  }
  function serverNow() { return now() + P.clockOffset; }

  // ---------------------------------------------------------------- pantallas
  function showWait(msg, sub) {
    $('wait').className = 'screen';
    $('waitMsg').innerHTML = msg || 'Conectando con la señal…';
    $('waitSub').innerHTML = sub || '';
  }
  function hideWait() { $('wait').className = 'screen hidden'; }
  function updateBadge() {
    var b = $('badge'); var t = $('badgeText');
    var map = {
      reproduciendo: ['quiet', 'En vivo'], cargando: ['warn', 'Conectando…'], reconectando: ['warn', 'Reconectando…'],
      sin_senal: ['err', 'Sin señal'], respaldo: ['warn', 'Respaldo local — sin señal central'], bloqueado_autoplay: ['warn', 'Sonido desactivado'],
      en_espera: ['warn', 'Señal detenida'], error: ['err', 'Error'], pausado: ['warn', 'Pausado']
    };
    var v = map[P.state] || ['warn', P.state];
    b.className = 'badge ' + v[0];
    t.innerHTML = v[1];
  }
  setInterval(function () {
    var d = new Date(serverNow());
    try { $('clock').innerHTML = d.toLocaleTimeString('es-CO', { timeZone: 'America/Bogota', hour: '2-digit', minute: '2-digit' }); }
    catch (e) { $('clock').innerHTML = (d.getHours() < 10 ? '0' : '') + d.getHours() + ':' + (d.getMinutes() < 10 ? '0' : '') + d.getMinutes(); }
  }, 1000);

  // ---------------------------------------------------------------- reloj común (estimación tipo NTP)
  function syncClock(samples, cb) {
    var best = null; var n = 0;
    function one() {
      var t0 = now();
      http('GET', '/api/public/time?_=' + t0, null, function (err, d) {
        var t1 = now();
        if (!err && d && d.now) {
          var rtt = t1 - t0; var off = d.now - (t0 + rtt / 2);
          if (!best || rtt < best.rtt) best = { rtt: rtt, off: off };
        }
        n++;
        if (n < samples) setTimeout(one, 150); else { if (best) { P.clockOffset = Math.round(best.off); P.clockRtt = best.rtt; } if (cb) cb(); }
      }, 4000);
    }
    one();
  }

  // ---------------------------------------------------------------- arranque
  function loadState(cb) {
    http('GET', API + '/state?_=' + now(), null, function (err, d) {
      if (err || !d) return cb(err || new Error('respuesta vacía'));
      P.cfg = d; P.targetDelay = d.stream.targetDelayMs; P.seg = d.stream.segmentSeconds;
      if (!P.playerVersion) P.playerVersion = d.playerVersion;
      P.configVersion = d.configVersion; P.engineMode = d.engine.mode;
      document.title = d.site.name + ' — ' + d.appName;
      cb(null, d);
    });
  }

  function boot() {
    setState('cargando');
    showWait('Conectando con la señal…', '');
    loadState(function (err) {
      if (err) {
        P.retry++;
        setState('sin_senal');
        var wait = Math.min(30, 2 * P.retry);
        showWait('Sin señal', 'Reconectando automáticamente en ' + wait + ' s');
        if (!P.disconnectedAt) { P.disconnectedAt = now(); logEvent('desconexion', { motivo: 'no se pudo obtener el estado' }); }
        if (LOCAL) { if (P.backup.ready && P.backup.manifest) { startBackup(); return; } }
        else maybeStartBackup();
        return setTimeout(boot, wait * 1000);
      }
      P.retry = 0;
      if (LOCAL) { syncClock(3, startLocal); return; }
      syncClock(5, function () {
        if (P.engineMode !== 'running') { enterEngineStopped(); return; }
        startLive();
      });
    });
  }

  // ---------------------------------------------------------------- señal en vivo
  function destroyLive() {
    if (P.hls) { try { P.hls.destroy(); } catch (e) { /* ignore */ } P.hls = null; }
    try { video.removeAttribute('src'); video.load(); } catch (e) { /* ignore */ }
  }

  function startLive() {
    if (P.backup.active) return; // la vuelta desde el respaldo se hace de forma controlada
    destroyLive();
    S.aligned = false; S.lastBig = null; S.settle = 0;
    var url = P.cfg.stream.url;
    var delayS = P.targetDelay / 1000;
    if (window.Hls && window.Hls.isSupported()) {
      P.mode = 'hls.js ' + window.Hls.version;
      var hls = new window.Hls({
        liveSyncDuration: delayS + P.seg,          // distancia al borde en vivo ~ retraso objetivo
        liveMaxLatencyDuration: delayS + P.seg * 6,
        maxLiveSyncPlaybackRate: 1,                 // la corrección fina la hace este reproductor
        lowLatencyMode: false, enableWorker: true, backBufferLength: 30,
        manifestLoadingMaxRetry: 6, levelLoadingMaxRetry: 6, fragLoadingMaxRetry: 6
      });
      P.hls = hls;
      hls.on(window.Hls.Events.FRAG_CHANGED, function (ev, data) {
        var sn = data && data.frag ? data.frag.sn : null;
        if (typeof sn === 'number') { P.lastSeq = sn; if (P.seqs.indexOf(sn) < 0) P.seqs.push(sn); if (P.seqs.length > 300) P.seqs.shift(); }
      });
      hls.on(window.Hls.Events.ERROR, function (ev, data) {
        P.hlsErrors.push({ at: now(), fatal: !!data.fatal, type: data.type, details: data.details });
        if (P.hlsErrors.length > 30) P.hlsErrors.shift();
        if (!data.fatal) return;
        P.lastError = 'hls: ' + data.type + ' / ' + data.details;
        if (data.type === window.Hls.ErrorTypes.NETWORK_ERROR) { onSignalLost(data.details); setTimeout(function () { if (P.hls === hls) hls.startLoad(); }, 3000); }
        else if (data.type === window.Hls.ErrorTypes.MEDIA_ERROR) { hls.recoverMediaError(); }
        else { onSignalLost(data.details); setTimeout(restartLive, 4000); }
      });
      hls.on(window.Hls.Events.MANIFEST_PARSED, function () { play(); });
      hls.loadSource(url);
      hls.attachMedia(video);
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      P.mode = 'HLS nativo';
      video.src = url;
      play();
    } else {
      P.mode = 'no compatible';
      setState('error');
      P.lastError = 'El navegador no puede reproducir HLS (sin MSE ni HLS nativo).';
      showWait('Este navegador no es compatible', 'Abra /diagnostico en este televisor y consulte la documentación.');
      logEvent('error', { motivo: P.lastError });
    }
  }

  function restartLive() { if (!P.backup.active) { setState('reconectando'); startLive(); } }

  function play() {
    // Primero se intenta con sonido. Si el navegador lo impide, se reproduce en silencio y se pide una pulsación.
    video.muted = false;
    var p = video.play();
    if (p && p['catch']) {
      p.then(function () { P.soundOn = true; $('unmute').className = 'screen hidden'; }, function () {
        video.muted = true;
        var p2 = video.play();
        if (p2 && p2['catch']) p2['catch'](function () { /* se reintenta con el ciclo de vigilancia */ });
        askForSound();
      });
    } else {
      P.soundOn = !video.muted;
    }
  }

  function askForSound() {
    if (P.soundOn) return;
    if (P.state !== 'bloqueado_autoplay') logEvent('autoplay_bloqueado', null);
    setState('bloqueado_autoplay');
    $('unmute').className = 'screen';
    try { $('unmuteBtn').focus(); } catch (e) { /* ignore */ }
  }

  function enableSound() {
    video.muted = false;
    var bv = $('bvideo'); var ba = $('baudio');
    var p = video.play();
    if (p && p['catch']) p['catch'](function () { /* ignore */ });
    // Desbloquea también los elementos del respaldo con el mismo gesto del usuario.
    try { ba.muted = false; if (P.backup.active && ba.paused && ba.getAttribute('src')) { var pb = ba.play(); if (pb && pb['catch']) pb['catch'](function () { /* ignore */ }); } } catch (e) { /* ignore */ }
    P.soundOn = true;
    $('unmute').className = 'screen hidden';
    logEvent('sonido_activado', null);
    var el = document.documentElement;
    var fs = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen;
    if (fs) { try { var r = fs.call(el); if (r && r['catch']) r['catch'](function () { /* ignore */ }); } catch (e) { /* ignore */ } }
    if (!P.backup.active) setState(video.paused ? 'cargando' : 'reproduciendo');
    void bv;
  }
  $('unmuteBtn').onclick = enableSound;
  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if ((k === 13 || k === 32 || k === 415 || k === 179) && !P.soundOn) { e.preventDefault(); enableSound(); }
  });

  video.addEventListener('playing', function () {
    P.lastProgressAt = now();
    hideWait();
    if (P.disconnectedAt) {
      logEvent('reconexion', { sinSenalMs: now() - P.disconnectedAt });
      P.disconnectedAt = null;
    }
    if (!P.soundOn && video.muted) askForSound(); else setState('reproduciendo');
  });
  video.addEventListener('ended', function () {
    // La lista terminó con EXT-X-ENDLIST: el administrador detuvo la señal.
    enterEngineStopped();
  });

  function enterEngineStopped() {
    destroyLive();
    setState('en_espera');
    showWait('La señal está detenida temporalmente', 'Volverá automáticamente cuando se reanude la emisión.');
    if (!P.waitingForEngine) { P.waitingForEngine = true; logEvent('senal_detenida', null); }
  }

  function onSignalLost(reason) {
    if (P.backup.active || LOCAL) return;
    if (!P.disconnectedAt) { P.disconnectedAt = now(); logEvent('desconexion', { motivo: reason || 'señal interrumpida' }); }
    var stalled = now() - P.lastProgressAt > 4000 || video.paused;
    if (stalled) setState('reconectando');
    if (stalled && now() - P.disconnectedAt > 8000) showWait('Sin señal', 'Reconectando automáticamente…');
    maybeStartBackup();
  }

  // ---------------------------------------------------------------- vigilancia y sincronización
  function playingDate() {
    if (P.hls && P.hls.playingDate) return P.hls.playingDate.getTime();
    if (video.getStartDate) {
      var sd = video.getStartDate();
      if (sd && !isNaN(sd.getTime()) && sd.getTime() > 0) return sd.getTime() + video.currentTime * 1000;
    }
    return null;
  }

  var rateSupported = true;
  setInterval(function () {
    if (P.backup.active || P.state === 'en_espera') return;
    var t = video.currentTime;
    if (!video.paused && t !== P.lastTime) { P.lastProgressAt = now(); P.lastTime = t; }
    // Estancamiento: no avanza durante 12 s => se reconstruye el reproductor.
    var blocked = P.state === 'bloqueado_autoplay' && video.paused;
    if (P.cfg && now() - P.lastProgressAt > 12000 && P.state !== 'error' && !blocked) {
      P.lastProgressAt = now();
      P.reloadFailures++;
      onSignalLost('reproducción detenida');
      if (P.reloadFailures >= 10) { logEvent('recarga', { motivo: 'fallos repetidos' }); safeReload(); return; }
      restartLive();
      return;
    }
    if (!video.paused && P.state === 'reproduciendo') P.reloadFailures = 0;
    var pd = playingDate();
    if (pd == null || video.paused) { P.delay = null; P.syncErr = null; return; }
    P.delay = Math.round(serverNow() - pd);
    P.syncErr = P.delay - P.targetDelay;
    var err = P.syncErr;
    if (S.settle > 0) { S.settle--; return; }          // tras un salto, se espera a que la medición se estabilice
    var big = Math.abs(err) > (S.aligned ? 1000 : 150);
    // Un salto solo se hace si dos mediciones seguidas lo confirman (evita reaccionar a lecturas espurias).
    if (big && S.lastBig != null && (S.lastBig > 0) === (err > 0) && Math.abs(S.lastBig - err) < 800) {
      try {
        var target = video.currentTime + err / 1000;
        var r = video.seekable;
        if (r && r.length) target = Math.max(r.start(0), Math.min(target, r.end(r.length - 1) - 0.5));
        video.currentTime = target;
        if (S.aligned) logEvent('resincronizacion', { desvioMs: err });
        S.aligned = true; S.settle = 2;
      } catch (e) { /* ignore */ }
      S.lastBig = null;
      setRate(1);
      return;
    }
    S.lastBig = big ? err : null;
    if (!big) S.aligned = true;
    if (Math.abs(err) > 100) {
      // Corrección suave: hasta ±5 % de velocidad (el navegador conserva el tono); se recupera 1 s en unos 20 s.
      setRate(1 + Math.max(-0.05, Math.min(0.05, err / 10000)));
    } else {
      setRate(1);
    }
  }, 1000);
  var S = { aligned: false, settle: 0, lastBig: null };
  P.sync = S;

  function setRate(r) {
    if (!rateSupported) return;
    try { if (Math.abs(video.playbackRate - r) > 0.001) video.playbackRate = r; } catch (e) { rateSupported = false; }
  }

  // ---------------------------------------------------------------- latido (telemetría)
  var flushing = false;
  function flush(cb) {
    if (flushing) { if (cb) cb(); return; }
    flushing = true;
    var events = P.events.slice(0, 100); var seqs = P.seqs.slice(); var bplays = P.backupPlays.slice(0, 100);
    var body = {
      sessionId: P.sessionId, state: P.state, mode: LOCAL ? 'modo local' : (P.backup.active ? 'respaldo local' : P.mode),
      seq: P.lastSeq, seqs: P.backup.active ? [] : seqs, delayMs: P.delay, syncErrorMs: P.syncErr,
      configVersion: P.configVersion, events: events, backupPlays: bplays, backupStatus: P.backup.status, error: P.lastError
    };
    http('POST', API + '/heartbeat', body, function (err, d) {
      flushing = false;
      if (!err && d && d.ok) {
        // Solo se borra lo que el servidor confirmó; si se reenvía, el servidor no lo duplica.
        P.events.splice(0, events.length); lsSet('rmdm-events-' + SLUG, P.events);
        P.backupPlays.splice(0, bplays.length); lsSet('rmdm-bplays-' + SLUG, P.backupPlays);
        P.seqs = P.seqs.filter(function (s) { return seqs.indexOf(s) < 0; });
        P.lastError = null;
        if (d.serverNow) { /* reloj ya sincronizado; se corrige periódicamente con syncClock */ }
        if (LOCAL && P.backup.manifest && d.configVersion != null && d.configVersion !== P.backup.manifest.configVersion && !B.refreshing && now() > (B.refreshRetryAt || 0)) {
          B.refreshing = true;
          downloadBackup(function (err) { B.refreshing = false; B.refreshRetryAt = err ? now() + 5 * 60e3 : 0; applyLocalSettings(); }); // si falla, reintenta en 5 min, no cada 30 s
        }
        if (d.playerVersion && P.playerVersion && d.playerVersion !== P.playerVersion) scheduleSelfUpdate();
        P.configVersion = d.configVersion;
        if (d.targetDelayMs) P.targetDelay = d.targetDelayMs;
        var prev = P.engineMode; P.engineMode = d.engineMode;
        if (!LOCAL && P.engineMode === 'running' && (prev !== 'running' || P.waitingForEngine)) { P.waitingForEngine = false; if (!P.backup.active) startLive(); }
        if (!LOCAL && P.engineMode === 'stopped' && prev === 'running' && !P.backup.active) enterEngineStopped();
        onServerReachable();
      } else if (err) {
        onServerUnreachable();
      }
      if (cb) cb();
    }, 6000);
  }
  // En modo local se reporta cada 30 s (ahorra datos); con señal en vivo, cada 5 s.
  function heartbeatLoop() { flush(); setTimeout(heartbeatLoop, LOCAL ? 30000 : ((P.cfg && P.cfg.heartbeatSeconds) || 5) * 1000); }
  setInterval(function () { syncClock(3); }, (LOCAL ? 60 : 10) * 60 * 1000);

  var serverDownSince = null;
  function onServerUnreachable() { if (!serverDownSince) serverDownSince = now(); if (now() - serverDownSince > 15000) onSignalLost('servidor inalcanzable'); }
  function onServerReachable() { serverDownSince = null; if (P.backup.active && !LOCAL) scheduleReturnToLive(); }

  // ---------------------------------------------------------------- respaldo local
  var BACKUP_CACHE = 'rmdm-respaldo-v1';
  function backupCapable() {
    if (!('serviceWorker' in navigator)) return 'no compatible: el navegador no admite service workers';
    if (!window.caches) return 'no compatible: sin Cache Storage';
    if (window.isSecureContext === false) return 'no disponible: requiere HTTPS';
    if (!window.Promise || !window.fetch) return 'no compatible: navegador antiguo';
    return null;
  }

  function registerSW() {
    if (backupCapable()) return;
    try { navigator.serviceWorker.register('/player/sw.js', { scope: '/player/' })['catch'](function () { /* ignore */ }); } catch (e) { /* ignore */ }
  }

  function downloadBackup(done) {
    done = typeof done === 'function' ? done : function () {};
    var why = backupCapable();
    if (why) { P.backup.status = why; return done(new Error(why)); }
    http('GET', API + '/backup-manifest?_=' + now() + (LOCAL ? '&modo=local' : ''), null, function (err, man) {
      if (err || !man) return done(err || new Error('sin respuesta'));
      // Las canciones más livianas primero: las mezclas de 1 hora (50+ MB) quedan de últimas y no frenan lo demás.
      // Las que hace poco no cupieron o se cortaron se saltan un rato (antes se volvían a bajar enteras en cada revisión).
      var skip = lsGet('rmdm-skip-' + SLUG, {}); var tNow = now();
      var songsToGet = man.songs.slice().sort(function (a, b) { return (a.bytes || 0) - (b.bytes || 0); })
        .filter(function (s) { return !(skip[s.sha256] && skip[s.sha256] > tNow); });
      var items = man.ads.concat(songsToGet);
      if (!man.ads.length && !man.songs.length) { P.backup.status = 'sin contenido autorizado para respaldo'; return done(new Error(P.backup.status)); }
      var total = 0; for (var i = 0; i < items.length; i++) total += items[i].bytes || 0;
      // Antes, si al TV no le alcanzaba el espacio para TODO (p. ej. 880 MB con 156 canciones), la descarga fallaba
      // completa: los comerciales viejos ya se habían borrado y la lista nueva no se usaba, así que el TV quedaba
      // sin ningún video (solo el logo) mientras sonaba la música. Ahora: primero los comerciales, luego las
      // canciones que quepan, y el TV usa exactamente lo que tiene guardado.
      var est = navigator.storage && navigator.storage.estimate ? navigator.storage.estimate() : Promise.resolve(null);
      est['catch'](function () { return null; }).then(function (q) {
        if (q && q.quota && q.quota - q.usage < total * 1.2) {
          logEvent('respaldo_espacio', { libresMB: Math.round((q.quota - q.usage) / 1048576), requeridosMB: Math.round(total * 1.2 / 1048576) });
        }
        if (navigator.storage && navigator.storage.persist) navigator.storage.persist()['catch'](function () { /* ignore */ });
        return caches.open(BACKUP_CACHE).then(function (cache) {
          return cache.keys().then(function (keys) {
            var wanted = {}; items.forEach(function (it) { wanted[location.origin + it.url] = true; });
            var removals = keys.filter(function (k) { return !wanted[k.url]; }).map(function (k) { return cache['delete'](k); });
            return Promise.all(removals).then(function () {
              // Descarga secuencial para no competir con la señal en vivo. Un archivo que falla no detiene los demás;
              // si se llena el espacio, se dejan de bajar canciones (los comerciales van primero en la lista).
              var seq = Promise.resolve(); var n = 0; var full = false; var failed = 0; var fresh = 0;
              items.forEach(function (it, idx) {
                var isAd = idx < man.ads.length;
                seq = seq.then(function () {
                  if (full && !isAd) return;
                  return cache.match(it.url).then(function (hit) { if (!hit) return cache.add(it.url).then(function () { fresh++; }); }).then(function () {
                    n++; if (LOCAL && !P.backup.active) showWait('Descargando música y comerciales…', n + ' de ' + items.length + ' archivos (solo la primera vez)');
                    // Primera descarga: apenas hay comerciales y una canción, empieza a sonar; lo demás sigue bajando.
                    if (!isAd && LOCAL && !P.backup.active) return startWithCached(man);
                  }, function (e) {
                    failed++;
                    if (isAd) P.backup.adErr = 'descarga comercial: ' + ((e && (e.name || e.message)) || 'error');
                    var quota = e && (e.name === 'QuotaExceededError' || /quota/i.test(e.message || ''));
                    if (quota) full = true;
                    if (!isAd) { // no cupo: 12 h sin intentarla; se cortó: 30 min
                      skip[it.sha256] = now() + (quota ? 12 * 3600e3 : 30 * 60e3);
                      for (var h in skip) if (skip[h] < now()) delete skip[h];
                      lsSet('rmdm-skip-' + SLUG, skip);
                    }
                  });
                });
              });
              return seq.then(function () { return cache.keys(); }).then(function (have) {
                var got = {}; have.forEach(function (k) { got[k.url] = true; });
                var has = function (it) { return !!got[location.origin + it.url]; };
                var eff = {}; for (var k in man) if (Object.prototype.hasOwnProperty.call(man, k)) eff[k] = man[k];
                eff.ads = man.ads.filter(has); eff.songs = man.songs.filter(has);
                return { eff: eff, full: full, failed: failed, fresh: fresh };
              });
            });
          });
        }).then(function (r) {
          var eff = r.eff; P.backup.adsTotal = man.ads.length;
          if (!eff.ads.length && !eff.songs.length) throw new Error(r.full ? 'el televisor no tiene espacio' : 'no se pudo descargar ningún archivo');
          P.backup.manifest = eff; P.backup.ready = true;
          lsSet('rmdm-backup-manifest', eff);
          var partial = eff.ads.length < man.ads.length || eff.songs.length < man.songs.length;
          P.backup.status = (partial ? 'parcial' + (r.full ? ' (sin espacio en el TV)' : '') + ': ' : 'listo: ') +
            eff.ads.length + ' de ' + man.ads.length + ' comercial(es), ' + eff.songs.length + ' de ' + man.songs.length + ' canción(es)';
          // Solo se anota en el panel cuando de verdad bajó algo nuevo (antes se anotaba en cada revisión).
          if (r.fresh > 0 || !P.backup.loggedOnce) logEvent('respaldo_descargado', { version: man.version, nuevos: r.fresh, bytes: total, parcial: partial,
            comerciales: eff.ads.length + '/' + man.ads.length, canciones: eff.songs.length + '/' + man.songs.length, sinEspacio: r.full });
          P.backup.loggedOnce = true;
          done(null);
          // Si faltó algún comercial (descarga cortada), se reintenta en 2 minutos en vez de esperar una hora.
          if (eff.ads.length < man.ads.length && !P.backup.adRetry) {
            P.backup.adRetry = setTimeout(function () { P.backup.adRetry = null; downloadBackup(applyLocalSettings); }, 120000);
          }
        });
      })['catch'](function (e) {
        P.backup.status = 'error al descargar: ' + (e && e.message);
        logEvent('respaldo_no_disponible', { motivo: P.backup.status });
        done(e);
      });
    });
  }

  // Lo que de verdad está guardado en el TV, según una lista (para sonar ya, sin esperar descargas).
  function cachedManifest(man) {
    return caches.open(BACKUP_CACHE).then(function (c) { return c.keys(); }).then(function (keys) {
      var got = {}; keys.forEach(function (k) { got[k.url] = true; });
      var has = function (it) { return !!got[location.origin + it.url]; };
      var eff = {}; for (var k in man) if (Object.prototype.hasOwnProperty.call(man, k)) eff[k] = man[k];
      eff.ads = (man.ads || []).filter(has); eff.songs = (man.songs || []).filter(has);
      return eff;
    });
  }
  function startWithCached(man) {
    if (!man || P.backup.active) return Promise.resolve(false);
    return cachedManifest(man).then(function (eff) {
      if (P.backup.active || (!eff.songs.length && !eff.ads.length)) return false;
      if (!eff.songs.length && !man.musicPaused) return false; // espera al menos una canción
      P.backup.manifest = eff; P.backup.ready = true;
      if (P.backup.status === 'sin evaluar') P.backup.status = 'listo (descargado previamente)';
      startBackup(); if (P.backup.active) hideWait();
      return P.backup.active;
    })['catch'](function () { return false; });
  }

  function checkCachedBackup() {
    if (backupCapable() || !P.backup.manifest) return;
    caches.open(BACKUP_CACHE).then(function (c) { return c.keys(); }).then(function (keys) {
      if (keys.length) { P.backup.ready = true; if (P.backup.status === 'sin evaluar') P.backup.status = 'listo (descargado previamente)'; }
    })['catch'](function () { /* ignore */ });
  }

  // Video: si el service worker controla la página se usa la dirección normal (/media/...), que él entrega desde
  // la copia guardada; algunos navegadores de TV no reproducen video desde direcciones blob:. Si no, se usa blob.
  // Dos formas de entregar el video al TV; cada TV recuerda la que le funciona:
  //  'blob' (archivo en memoria, la de siempre) o 'sw' (dirección normal servida por el service worker).
  // Si con una el video no avanza, se cambia sola a la otra.
  var videoMode = lsGet('rmdm-video-mode', 'blob');
  function videoUrl(url) {
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (videoMode !== 'sw' || !sw) return blobUrl(url);
    return caches.open(BACKUP_CACHE).then(function (c) { return c.match(url); }).then(function (r) {
      if (!r) throw new Error('no está en el respaldo');
      return location.origin + url;
    });
  }

  function blobUrl(url) {
    return caches.open(BACKUP_CACHE).then(function (c) { return c.match(url); }).then(function (r) {
      if (!r) throw new Error('no está en el respaldo');
      return r.blob();
    }).then(function (b) { return URL.createObjectURL(b); });
  }

  var B = { songsSince: 0, blockLeft: 0, playing: null, urls: [], returnPending: false, returnDeadline: 0, current: null };

  function maybeStartBackup() {
    if (P.backup.active || !P.backup.ready || !P.backup.manifest) return;
    var stalled = now() - P.lastProgressAt > 5000 || video.paused;
    var after = ((P.cfg && P.cfg.player && P.cfg.player.backupAfterSeconds) || 20) * 1000;
    if (!P.disconnectedAt || now() - P.disconnectedAt < after || !stalled) {
      if (!P.disconnectedAt || B.checking) return; // la señal volvió o ya hay una revisión pendiente
      B.checking = true;
      setTimeout(function () { B.checking = false; maybeStartBackup(); }, 5000);
      return;
    }
    if (P.state === 'en_espera') return; // señal detenida a propósito: no se suplanta con respaldo
    startBackup();
  }

  function startBackup() {
    var man = P.backup.manifest;
    destroyLive();
    P.backup.active = true;
    setState(LOCAL ? 'modo_local' : 'respaldo');
    hideWait();
    $('backup').className = '';
    logEvent('respaldo_inicio', { version: man.version });
    refreshLoop();
    nextBackupItem();
  }

  function nextBackupItem() {
    if (!P.backup.active) return;
    if (B.updatePending && !B.current) { B.songPlaying = false; safeReload(); return; } // momento tranquilo para actualizarse
    if (B.returnPending) { stopBackup(); return; }
    var man = P.backup.manifest;
    var n = Math.max(1, man.songsBetweenAds || 2);
    var ba = $('baudio'); var bv = $('bvideo');
    var songsOk = man.songs.length && !man.musicPaused;
    var adsOk = man.ads.length && !man.adsPaused;
    if (!songsOk && !adsOk) { B.idle = true; B.songPlaying = false; try { ba.pause(); } catch (e) { /* ignore */ } return; } // se reanuda con applyLocalSettings
    B.idle = false;
    if (adsOk && (B.blockLeft > 0 || B.songsSince >= n || !songsOk)) {
      // Bloque comercial desde el respaldo: video desde el inicio, con su audio. Un bloque trae «comerciales por bloque»
      // seguidos (sin pasar más veces que comerciales distintos haya, para no repetir el mismo dentro del bloque).
      if (B.blockLeft <= 0) B.blockLeft = Math.max(1, Math.min(man.adsPerBlock || 1, man.ads.length));
      B.blockLeft--;
      B.songsSince = 0;
      var ad = man.shuffle ? pickFromBag('ads', man.ads) : man.ads[B.adIdx = ((B.adIdx || 0) + 1) % man.ads.length];
      videoUrl(ad.url).then(function (u) {
        B.urls.push(u);
        var rec = { id: uuid(), adId: ad.id, startedAt: serverNow(), endedAt: null, completed: false };
        B.current = rec; B.adStartedAt = now(); B.adMaxMs = (ad.durationMs || 60000) + 20000;
        bv.onerror = function () { abortAd('error ' + (bv.error && bv.error.code)); };
        bv.loop = false; bv.src = u; bv.currentTime = 0; bv.muted = !P.soundOn;
        bv.onended = function () {
          rec.endedAt = serverNow(); rec.completed = true; P.backupPlays.push(rec); lsSet('rmdm-bplays-' + SLUG, P.backupPlays);
          B.current = null; bv.onended = null; bv.onerror = null;
          var pm = P.backup.manifest;
          if (pm.musicPaused || !pm.songs.length || B.blockLeft > 0) { nextBackupItem(); return; } // solo comerciales o bloque a medias: el siguiente comercial, sin volver al fondo
          // De vuelta a la música: el fondo sigue con el comercial que va DESPUÉS del que acaba de salir.
          bv.muted = true; B.loopId = ad.id; nextLoop();
          nextBackupItem();
        };
        var p = bv.play(); if (p && p['catch']) p['catch'](function (er) { videoProblem('no se pudo iniciar el comercial', er); nextBackupItem(); });
      })['catch'](function () { B.songsSince = 0; B.blockLeft = 0; setTimeout(nextBackupItem, 1000); });
      return;
    }
    var song; var resumeAt = 0;
    // Mezcla larga cortada por la duración máxima: después de los comerciales sigue donde iba (no vuelve al inicio).
    var rs = B.resume; B.resume = null; lsSet('rmdm-resume-' + SLUG, null);
    var rsSong = rs && man.maxSongSeconds && man.songs.filter(function (x) { return x.id === rs.id && x.sha256 === rs.sha; })[0];
    if (rsSong) { song = rsSong; resumeAt = rs.pos; }
    else if (man.shuffle) song = pickFromBag('songs', man.songs);
    else {
      // En orden: la que sigue a la última que sonó (recordada en el TV, también tras recargar).
      var lastId = lsGet('rmdm-lastsong-' + SLUG, null), at = -1;
      for (var si = 0; si < man.songs.length; si++) if (man.songs[si].id === lastId) at = si;
      song = man.songs[(at + 1) % man.songs.length];
    }
    lsSet('rmdm-lastsong-' + SLUG, song.id);
    songUrl(song).then(function (u) {
      // La canción anterior se suelta de la memoria de una vez (una mezcla de 1 hora pesa ~60 MB).
      if (B.songUrl && B.songUrl.indexOf('blob:') === 0) { try { URL.revokeObjectURL(B.songUrl); } catch (e) { /* ignore */ } }
      B.songUrl = u;
      B.songStartPos = resumeAt; B.songLastT = -1; B.songStuck = 0;
      if (resumeAt > 0) {
        var seek = function () { ba.removeEventListener('loadedmetadata', seek); try { ba.currentTime = resumeAt; } catch (e) { /* ignore */ } };
        ba.addEventListener('loadedmetadata', seek);
      }
      ba.src = u; B.songPlaying = true; B.nowSong = song; updateNowPlaying(); B.songToken = (B.songToken || 0) + 1; B.cutting = false;
      try { ba.volume = resumeAt > 0 ? 0 : 1; } catch (e) { /* ignore */ }
      if (resumeAt > 0) fadeIn(B.songToken);
      ba.onended = function () { B.songPlaying = false; B.songsSince++; nextBackupItem(); };
      var p = ba.play(); if (p && p['catch']) p.then(function () { if (!P.soundOn) { P.soundOn = true; $('unmute').className = 'screen hidden'; } }, function () { askForSound(); });
    })['catch'](function () { setTimeout(nextBackupItem, 1000); });
    while (B.urls.length > 4) { try { URL.revokeObjectURL(B.urls.shift()); } catch (e) { /* ignore */ } }
  }

  // Canciones: si el service worker controla la página, el audio se pide por dirección normal y él lo entrega
  // desde la copia del TV por partes (no se carga entero en la RAM). Si no, se usa blob como siempre, salvo que el
  // archivo sea muy grande para la memoria del TV.
  function songUrl(song) {
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (sw) return caches.open(BACKUP_CACHE).then(function (c) { return c.match(song.url); }).then(function (r) {
      if (!r) throw new Error('no está en el respaldo');
      return location.origin + song.url;
    });
    return blobUrl(song.url);
  }

  // Si una canción da error o se queda quieta 20 s, se salta a lo siguiente (antes la radio quedaba callada).
  function songFailed(why) {
    var ba = $('baudio');
    if (!P.backup.active || !B.songPlaying || B.current) return;
    logEvent('musica_error', { motivo: why, songId: B.nowSong && B.nowSong.id, titulo: B.nowSong && B.nowSong.title });
    B.songPlaying = false; ba.onended = null; B.resume = null; lsSet('rmdm-resume-' + SLUG, null);
    try { ba.pause(); ba.removeAttribute('src'); ba.load(); } catch (e) { /* ignore */ }
    B.songsSince++; setTimeout(nextBackupItem, 500);
  }
  $('baudio').addEventListener('error', function () { var e = $('baudio').error; songFailed('error del audio' + (e ? ' (código ' + e.code + ')' : '')); });
  setInterval(function () {
    var ba = $('baudio');
    if (!P.backup.active || !B.songPlaying || B.current || B.cutting || ba.paused || !P.soundOn) { B.songStuck = 0; B.songLastT = -1; return; }
    var t = ba.currentTime || 0;
    if (t === B.songLastT) { B.songStuck += 5; if (B.songStuck >= 20) { B.songStuck = 0; songFailed('la canción no avanza'); } }
    else B.songStuck = 0;
    B.songLastT = t;
  }, 5000);

  // Duración máxima por canción (para remixes largos): al llegar al tope configurado en el panel, la canción baja
  // el volumen en ~3 s y se da por terminada; sigue lo que toque (bloque comercial u otra canción).
  function checkSongLimit() {
    var man = P.backup.manifest; var ba = $('baudio');
    var max = man && Number(man.maxSongSeconds) || 0;
    if (!max || !P.backup.active || !B.songPlaying || B.cutting || B.current) return;
    if ((ba.currentTime || 0) - (B.songStartPos || 0) < max) return; // se cuenta desde donde empezó este tramo
    B.cutting = true;
    var token = B.songToken; var steps = 15; var i = 0;
    logEvent('cancion_cortada', { segundos: max, songId: B.nowSong && B.nowSong.id });
    var fade = setInterval(function () {
      if (token !== B.songToken || !B.songPlaying) { clearInterval(fade); B.cutting = false; try { ba.volume = 1; } catch (e) { /* ignore */ } return; }
      i++; try { ba.volume = Math.max(0, 1 - i / steps); } catch (e) { /* ignore */ }
      if (i < steps) return;
      clearInterval(fade);
      var done = ba.onended; ba.onended = null;
      B.songPlaying = false; B.cutting = false;
      // Si a la mezcla le queda más de 45 s, se guarda por dónde iba (unos segundos antes, lo que se desvaneció).
      var pos = Math.max(0, (ba.currentTime || 0) - 3); var dur = ba.duration;
      if (B.nowSong && isFinite(dur) && dur - pos > 45) {
        B.resume = { id: B.nowSong.id, sha: B.nowSong.sha256, pos: pos };
        lsSet('rmdm-resume-' + SLUG, B.resume);
      }
      try { ba.pause(); ba.volume = 1; } catch (e) { /* ignore */ }
      if (done) done(); else { B.songsSince++; nextBackupItem(); }
    }, 200);
  }
  // Al retomar una mezcla, el volumen sube en ~2 s para que no entre de golpe.
  function fadeIn(token) {
    var ba = $('baudio'); var i = 0;
    var t = setInterval(function () {
      if (token !== B.songToken) { clearInterval(t); return; }
      i++; try { ba.volume = Math.min(1, i / 10); } catch (e) { /* ignore */ }
      if (i >= 10) clearInterval(t);
    }, 200);
  }
  B.resume = lsGet('rmdm-resume-' + SLUG, null); // sigue la mezcla aunque el TV se recargue (p. ej. al actualizarse)
  $('baudio').addEventListener('timeupdate', checkSongLimit);
  setInterval(checkSongLimit, 1000); // por si el TV no envía «timeupdate» con regularidad

  // Registra en el panel (Eventos recientes) por qué el TV no muestra el video, para poder diagnosticarlo.
  var lastVideoProblem = 0;
  function videoProblem(what, err) {
    B.lastProblem = what + (err ? ' (' + (err.name || err.message) + ')' : '');
    if (now() - lastVideoProblem < 60000) return;
    lastVideoProblem = now();
    var bv = $('bvideo');
    logEvent('video_no_visible', { motivo: what, error: err && (err.name || err.message) || null,
      codigo: bv.error ? bv.error.code : null, origen: String(bv.currentSrc || '').slice(0, 12), sw: !!(navigator.serviceWorker && navigator.serviceWorker.controller) });
  }
  $('bvideo').addEventListener('error', function () { videoProblem('error del reproductor de video'); });

  // Video de fondo (comerciales en silencio mientras suena la música). Van ROTANDO: cuando termina uno, empieza
  // el siguiente de la lista (antes se repetía siempre el primero). Con un solo comercial, ese se repite en ciclo.
  // Se renueva también si el comercial ya no está en la programación (eliminado o reemplazado) o si al iniciar no había.
  function refreshLoop() {
    var man = P.backup.manifest; if (!P.backup.active || !man || !man.ads.length) return;
    var ids = man.ads.map(function (a) { return a.id; });
    if (B.loopUrl && ids.indexOf(B.loopId) >= 0) {
      // Si cambió la cantidad de comerciales, se ajusta sin cortar el que se ve. Nunca durante un comercial al aire:
      // con loop activo no termina y no vuelve la música.
      if (!B.current) $('bvideo').loop = man.ads.length < 2;
      return;
    }
    showLoop(man.ads[0]);
  }

  function nextLoop() {
    var man = P.backup.manifest; if (!P.backup.active || !man || !man.ads.length) return;
    var ids = man.ads.map(function (a) { return a.id; });
    var i = ids.indexOf(B.loopId); // si ya no existe (-1), se empieza por el primero
    showLoop(man.ads[(i + 1) % man.ads.length]);
  }

  // Algunos navegadores de TV pausan la música (<audio>) cuando empieza a reproducirse otro video, aunque esté en
  // silencio. Con un solo comercial nunca pasaba (el fondo se repite sin reiniciarse); con dos o más, el fondo cambia
  // de comercial y la música se quedaba callada. Si la música se pausa sin que nosotros lo pidamos, se reanuda.
  function keepMusic() {
    var ba = $('baudio');
    if (!P.backup.active || !B.songPlaying || B.current || B.idle || ba.ended || !ba.paused) return;
    var p = ba.play();
    if (p && p['catch']) p['catch'](function () { askForSound(); });
    logEvent('musica_reanudada', null);
  }
  $('baudio').addEventListener('pause', function () { setTimeout(keepMusic, 400); });
  setInterval(keepMusic, 5000);

  function showLoop(ad) {
    var token = B.loopToken = (B.loopToken || 0) + 1;
    videoUrl(ad.url).then(function (u) {
      if (token !== B.loopToken || !P.backup.active) { try { URL.revokeObjectURL(u); } catch (e) { /* ignore */ } return; }
      var old = B.loopUrl; B.loopUrl = u; B.loopId = ad.id;
      if (!B.current) {
        var bv = $('bvideo'); var man = P.backup.manifest;
        bv.loop = !man || man.ads.length < 2; bv.muted = true; bv.src = u;
        bv.onended = function () { if (!B.current) nextLoop(); };
        var p = bv.play(); if (p && p['catch']) p['catch'](function (er) { videoProblem('no se pudo iniciar el video de fondo', er); });
        setTimeout(keepMusic, 800);
      }
      B.loopMiss = 0;
      if (old && old !== u) setTimeout(function () { try { URL.revokeObjectURL(old); } catch (e) { /* ignore */ } }, 5000);
    })['catch'](function () {
      // Ese comercial no está guardado en el TV: se intenta con el siguiente (una vuelta como máximo).
      var man = P.backup.manifest;
      if (token !== B.loopToken || !man) return;
      B.loopMiss = (B.loopMiss || 0) + 1;
      if (B.loopMiss < man.ads.length) { B.loopId = ad.id; nextLoop(); } else { B.loopMiss = 0; }
    });
  }
  window.RMDM_video = { mode: function () { return videoMode; }, failed: function () { return B.videoFailed; }, B: B }; // pruebas
  window.RMDM_loop = function () { return { id: B.loopId, hasUrl: !!B.loopUrl }; }; // diagnóstico y pruebas

  // Aplica de inmediato "Pausar la música" / "Pausar publicidad" del panel en modo local.
  // Si el comercial no se puede reproducir (error del TV o se traba), nunca termina y la radio quedaba en silencio
  // para siempre esperando. Ahora se salta y vuelve la música.
  function abortAd(why) {
    if (!B.current) return;
    var bv = $('bvideo');
    videoProblem('comercial saltado: ' + why);
    logEvent('comercial_saltado', { motivo: why, adId: B.current.adId });
    B.current = null; bv.onended = null; bv.onerror = null;
    try { bv.pause(); bv.muted = true; } catch (e) { /* ignore */ }
    B.songsSince = 0; B.loopUrl = null; B.loopId = null;
    var man = P.backup.manifest;
    if (!man || !man.ads.length) B.blockLeft = 0; // si quedan comerciales, el bloque sigue con el siguiente
    if (man && man.songs.length && !man.musicPaused) { nextBackupItem(); refreshLoop(); }
    else setTimeout(nextBackupItem, 5000); // solo comerciales: reintenta sin quedar en un ciclo rápido
  }

  function applyLocalSettings() {
    var man = P.backup.manifest; if (!P.backup.active || !man) return;
    refreshLoop();
    var ba = $('baudio');
    if (man.musicPaused && B.songPlaying) {
      B.songPlaying = false; ba.onended = null; try { ba.pause(); } catch (e) { /* ignore */ }
      B.songsSince = 99; nextBackupItem();
    } else if (B.idle) { nextBackupItem(); }
  }

  setInterval(function () {
    if (!P.backup.active || B.current) return;
    var bv = $('bvideo');
    if (!B.loopUrl || bv.error) { B.loopUrl = null; refreshLoop(); }
    else if (bv.paused) { var p = bv.play(); if (p && p['catch']) p['catch'](function () { /* ignore */ }); }
  }, 30000);

  // Vigila que el video realmente avance. Si no avanza (o da error) durante ~15 s, se registra en el panel y se
  // prueba la otra forma de entregarlo (como máximo 2 cambios por carga de página).
  B.vStuck = 0; B.vLastT = -1; B.vSwitches = 0; B.videoFailed = false;
  setInterval(function () {
    var bv = $('bvideo');
    var expect = P.backup.active && (B.current || B.loopUrl);
    if (!expect) { B.vStuck = 0; B.vLastT = -1; B.videoFailed = false; return; }
    var t = bv.currentTime || 0;
    var moving = !bv.error && !bv.paused && t !== B.vLastT;
    B.vLastT = t;
    if (moving) { B.vStuck = 0; B.videoFailed = false; return; }
    if (B.current && B.adStartedAt && now() - B.adStartedAt > B.adMaxMs) { abortAd('no terminó a tiempo'); return; }
    if (bv.paused && !bv.error) return; // en pausa a propósito (p. ej. esperando la pulsación de sonido)
    B.vStuck++;
    if (B.current && B.vStuck >= 3) { abortAd('el video no avanza'); return; }
    if (B.vStuck < 3) return;
    B.videoFailed = true;
    videoProblem('el video no avanza (modo ' + videoMode + ')');
    var sw = navigator.serviceWorker && navigator.serviceWorker.controller;
    if (B.vSwitches < 2 && !B.current && (videoMode === 'sw' || sw)) {
      B.vSwitches++; B.vStuck = 0;
      videoMode = videoMode === 'sw' ? 'blob' : 'sw';
      lsSet('rmdm-video-mode', videoMode);
      logEvent('video_cambio_modo', { modo: videoMode });
      B.loopUrl = null; B.loopId = null; refreshLoop();
    }
  }, 5000);

  // Actualización automática: los televisores solo tienen un control sencillo (sin F5). Cuando el servidor tiene una
  // versión nueva del reproductor, la página se recarga sola en un momento tranquilo (al terminar una canción,
  // nunca en medio de un comercial). En modo local la música ya descargada no se vuelve a bajar.
  function scheduleSelfUpdate() {
    if (B.updatePending) return;
    B.updatePending = true;
    logEvent('actualizacion_reproductor', null);
    var deadline = now() + 10 * 60 * 1000;
    var t = setInterval(function () {
      var midAd = P.backup.active && B.current;
      var midSong = P.backup.active && B.songPlaying && now() < deadline;
      if (!midAd && !midSong) { clearInterval(t); safeReload(); }
    }, 1000);
  }

  // Si no hay comercial de fondo (o el TV no logra mostrar el video), en vez de pantalla negra se ve
  // el fondo de la marca con el nombre de la canción.
  function updateNowPlaying() {
    var bv = $('bvideo'); var np = $('nowplaying'); if (!np) return;
    // Solo se tapa el video si no hay comerciales o si se comprobó que el video no avanza (no por medidas del
    // tamaño del video, que algunos televisores reportan en 0 aunque se vea bien).
    var videoOk = (!!B.current || !!B.loopUrl) && !B.videoFailed;
    np.className = (P.backup.active && !videoOk) ? 'screen' : 'screen hidden';
    var s = B.nowSong;
    $('npTitle').textContent = B.current ? 'Mensaje comercial' : (s ? (s.title || 'Música') : '');
    $('npArtist').textContent = !B.current && s && s.artist ? s.artist : '';
    // Línea de diagnóstico abajo a la izquierda: dice por qué no se ve el comercial (para poder arreglarlo con una foto).
    var why = $('npWhy');
    if (why && np.className === 'screen') {
      var man = P.backup.manifest;
      var ua = (navigator.userAgent.match(/(Chrome|Firefox|Version)\/\d+/) || [''])[0];
      why.textContent = 'Diag: comerciales ' + (man ? man.ads.length : 0) + '/' + (P.backup.adsTotal == null ? '?' : P.backup.adsTotal) +
        ' | ' + (B.loopUrl ? 'video cargado' : 'sin video') + (B.videoFailed ? ', no avanza' : '') +
        (bv.error ? ', error ' + bv.error.code : '') + ' | rs ' + bv.readyState + ' t ' + Math.round(bv.currentTime || 0) +
        ' | modo ' + videoMode + (navigator.serviceWorker && navigator.serviceWorker.controller ? ' sw' : '') +
        ' | ' + (B.lastProblem || P.backup.adErr || '-') + ' | ' + (P.backup.status || '') + ' | ' + ua;
    }
  }
  setInterval(updateNowPlaying, 3000);

  // Recarga la página solo si el servidor responde bien en ese momento; si no, vuelve a intentar en 1 minuto.
  // (Antes, si el PC del almacén se estaba reiniciando justo al recargar, el TV quedaba en «Página web no disponible».)
  function safeReload() {
    flush(function () {
      http('GET', API + '/state?_=' + now(), null, function (err) {
        if (err) { setTimeout(safeReload, 60000); return; }
        location.reload();
      });
    });
  }

  function startLocal() {
    var why = backupCapable();
    if (why) { showWait('Este televisor no permite el modo local', why + '. Use el link sin "?local=1".'); return; }
    function go() {
      if (!P.backup.active && P.backup.ready && P.backup.manifest) startBackup();
      if (P.backup.active) hideWait();
    }
    if (P.backup.ready && P.backup.manifest) go(); // ya descargado antes: arranca de inmediato sin Internet
    // Si el TV ya tiene música guardada, suena YA con eso y lo nuevo se baja por detrás. Antes, al recargarse
    // (al prender el TV o al actualizarse), mostraba «Descargando…» y no sonaba hasta bajar todo lo nuevo.
    var saved = !P.backup.active && P.backup.manifest;
    (saved ? startWithCached(P.backup.manifest) : Promise.resolve(false)).then(function () {
    if (!P.backup.active) showWait('Descargando música y comerciales…', 'Solo la primera vez');
    downloadBackup(function (err) {
      if (!err) return go();
      if (P.backup.ready) return go();
      if (P.backup.active) return;
      showWait('No se pudo descargar la programación', (P.backup.status || '') + ' — reintentando en 30 s');
      setTimeout(startLocal, 30000);
    });
    });
  }

  // Orden aleatorio sin repetir: se baraja la lista completa y se recorre; al terminarla se vuelve a barajar,
  // evitando que el primero de la nueva vuelta sea el mismo que acaba de sonar.
  // El orden aleatorio se guarda en el TV: así suenan TODAS las canciones (y todos los comerciales) antes de repetir,
  // aunque el TV se recargue o se apague (antes, cada recarga barajaba de nuevo y volvían a sonar las mismas).
  B.bags = lsGet('rmdm-bags-' + SLUG, {}) || {};
  window.RMDM_pick = function (k, l) { return pickFromBag(k, l); };
  function pickFromBag(kind, list) {
    var bag = B.bags[kind];
    var ids = list.map(function (x) { return x.id; });
    var has = function (arr, id) { return arr.indexOf(id) >= 0; };
    if (bag) {
      bag.queue = bag.queue.filter(function (id) { return has(ids, id); }); // quita lo eliminado
      bag.played = (bag.played || []).filter(function (id) { return has(ids, id); });
      // Lo nuevo (recién subido o recién descargado en el TV) entra en esta misma ronda, en un lugar al azar.
      ids.forEach(function (id) {
        if (!has(bag.queue, id) && !has(bag.played, id)) bag.queue.splice(Math.floor(Math.random() * (bag.queue.length + 1)), 0, id);
      });
    }
    if (!bag || !bag.queue.length) {
      var q = ids.slice();
      for (var i = q.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = q[i]; q[i] = q[j]; q[j] = t; }
      if (bag && q.length > 1 && q[0] === bag.last) { var t2 = q[0]; q[0] = q[q.length - 1]; q[q.length - 1] = t2; }
      bag = B.bags[kind] = { queue: q, played: [], last: bag ? bag.last : null };
    }
    var id = bag.queue.shift(); bag.last = id; bag.played.push(id);
    lsSet('rmdm-bags-' + SLUG, B.bags);
    for (var k = 0; k < list.length; k++) if (list[k].id === id) return list[k];
    return list[0];
  }

  function scheduleReturnToLive() {
    if (B.returnPending) return;
    // Vuelve a la señal central al terminar lo que suena en el respaldo (sin cortes bruscos), máximo 5 minutos.
    B.returnPending = true;
    B.returnDeadline = now() + 5 * 60 * 1000;
  }
  setInterval(function () {
    if (P.backup.active && B.returnPending && now() > B.returnDeadline && !B.current) stopBackup();
  }, 2000);

  function stopBackup() {
    var ba = $('baudio'); var bv = $('bvideo');
    // Desvanecimiento corto para evitar un salto de audio.
    var steps = 10; var i = 0;
    var fade = setInterval(function () {
      i++; try { ba.volume = Math.max(0, 1 - i / steps); } catch (e) { /* ignore */ }
      if (i >= steps) {
        clearInterval(fade);
        try { ba.pause(); bv.pause(); ba.removeAttribute('src'); bv.removeAttribute('src'); ba.volume = 1; } catch (e) { /* ignore */ }
        while (B.urls.length) { try { URL.revokeObjectURL(B.urls.shift()); } catch (e) { /* ignore */ } }
        if (B.loopUrl) { try { URL.revokeObjectURL(B.loopUrl); } catch (e) { /* ignore */ } }
        B.loopUrl = null; B.loopId = null; B.loopToken = (B.loopToken || 0) + 1; bv.onended = null;
        $('backup').className = 'hidden';
        P.backup.active = false; B.returnPending = false;
        logEvent('respaldo_fin', null);
        P.disconnectedAt = P.disconnectedAt || now();
        setState('reconectando');
        boot();
      }
    }, 150);
  }

  // ---------------------------------------------------------------- pantalla completa
  (function () {
    var btn = $('fsBtn'); if (!btn) return;
    var d = document, el = d.documentElement, hideT = null;
    function isFs() { return !!(d.fullscreenElement || d.webkitFullscreenElement || d.mozFullScreenElement || d.msFullscreenElement); }
    function toggle() {
      try {
        if (isFs()) { var x = d.exitFullscreen || d.webkitExitFullscreen || d.mozCancelFullScreen || d.msExitFullscreen; if (x) { var r = x.call(d); if (r && r['catch']) r['catch'](function () {}); } }
        else { var f = el.requestFullscreen || el.webkitRequestFullscreen || el.mozRequestFullScreen || el.msRequestFullscreen; if (f) { var r2 = f.call(el); if (r2 && r2['catch']) r2['catch'](function () {}); } }
      } catch (e) { /* ignore */ }
    }
    function refresh() { var on = isFs(); $('fsIn').style.display = on ? 'none' : ''; $('fsOut').style.display = on ? '' : 'none'; btn.title = on ? 'Salir de pantalla completa' : 'Pantalla completa'; }
    function show() { btn.className = 'fs-btn show'; d.body.className = 'pointer'; clearTimeout(hideT); hideT = setTimeout(function () { btn.className = 'fs-btn'; d.body.className = ''; }, 3000); }
    btn.onclick = function (e) { e.stopPropagation(); toggle(); show(); };
    ['mousemove', 'touchstart', 'click'].forEach(function (ev) { d.addEventListener(ev, show); });
    ['fullscreenchange', 'webkitfullscreenchange', 'mozfullscreenchange', 'MSFullscreenChange'].forEach(function (ev) { d.addEventListener(ev, refresh); });
    d.addEventListener('keydown', function (e) { if (e.keyCode === 70) toggle(); }); // tecla F
    refresh();
  })();

  // ---------------------------------------------------------------- inicio
  window.addEventListener('online', function () { if (!LOCAL && !P.backup.active && P.state !== 'reproduciendo') restartLive(); });
  window.addEventListener('offline', function () { onSignalLost('el dispositivo perdió Internet'); });
  if (navigator.wakeLock && navigator.wakeLock.request) { try { navigator.wakeLock.request('screen')['catch'](function () { /* ignore */ }); } catch (e) { /* ignore */ } }

  logEvent('inicio', { ua: navigator.userAgent.slice(0, 160) });
  registerSW();
  checkCachedBackup();
  boot();
  setTimeout(heartbeatLoop, 1500);
  // El respaldo se descarga cuando la señal ya está estable, y se revisa cada 30 minutos.
  (function scheduleBackup() {
    if (!P.cfg) { setTimeout(scheduleBackup, 2000); return; }
    if (LOCAL) { setInterval(function () { downloadBackup(applyLocalSettings); }, 60 * 60 * 1000); return; } // los cambios llegan por el reporte; esto es solo una revisión de seguridad cada hora
    setTimeout(downloadBackup, ((P.cfg.player && P.cfg.player.backupDownloadDelaySeconds) || 60) * 1000);
    setInterval(downloadBackup, 30 * 60 * 1000);
  })();
  window.RMDM = P; // expuesto para diagnóstico y pruebas automatizadas
})();
