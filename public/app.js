(() => {
  'use strict';

  const $ = (s) => document.querySelector(s);
  const el = {
    drop: $('#drop'), file: $('#file'), dropTitle: $('#dropTitle'), dropMeta: $('#dropMeta'),
    ext: $('#ext'), mode: $('#mode'), modeHint: $('#modeHint'),
    start: $('#start'), pause: $('#pause'), cancel: $('#cancel'),
    job: $('#job'), badge: $('#badge'), pct: $('#pct'), bar: $('#bar'), barFill: $('#barFill'),
    l1: $('#sLabel1'), l2: $('#sLabel2'), l3: $('#sLabel3'),
    sDone: $('#sDone'), sSpeed: $('#sSpeed'), sEta: $('#sEta'), sChunks: $('#sChunks'),
    mapWrap: $('#mapWrap'), map: $('#map'), note: $('#note'), lastNote: $('#lastNote'),
    result: $('#result'), dl: $('#dl'), clean: $('#clean'), again: $('#again'),
  };

  const S = { PENDING: 0, FLIGHT: 1, DONE: 2, FAIL: 3 };
  const COLORS = { 0: '#cbd5da', 1: '#d9902b', 2: '#0e7c7b', 3: '#b83a3a' };
  const MAX_ATTEMPTS = 6;
  const LAST = 'bigconv:last';
  const HINTS = {
    remux: 'FFmpeg переписывает контейнер, видео и звук копируются как есть. Быстро, качество не меняется. Субтитры и вложения не переносятся. Если кодеки не подходят новому контейнеру, выберите «Перекодировать».',
    transcode: 'FFmpeg перекодирует звук и видео под выбранный формат. Долго и сильно грузит процессор сервера.',
    rename: 'Файл не читается и не копируется: меняется только расширение. Подходит, когда содержимое уже в нужном формате.',
  };

  let cfg = { chunkSize: 32 * 2 ** 20, parallel: 3, ffmpeg: true };
  let file = null;
  let job = null;
  let states = null; // Uint8Array: состояние каждой части
  let doneBytes = 0;
  const inflight = new Map(); // индекс части -> отправлено байт
  const xhrs = new Set();
  let stop = false; // пауза или остановка из-за ошибки
  let paused = false;
  let running = false;
  let phase = 'idle'; // idle | prepare | upload | paused | process | done | error
  let poll = null;
  let samples = [];

  // ---------- утилиты ----------
  const fmtBytes = (n) => {
    const u = ['Б', 'КБ', 'МБ', 'ГБ', 'ТБ'];
    let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n >= 100 || i === 0 ? Math.round(n) : n.toFixed(1)} ${u[i]}`;
  };
  const fmtTime = (s) => {
    if (!Number.isFinite(s) || s < 0) return '—';
    s = Math.round(s);
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = s % 60;
    return h ? `${h} ч ${m} мин` : m ? `${m} мин ${sec} с` : `${sec} с`;
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const resumeKey = (f) => `bigconv:${f.name}:${f.size}:${f.lastModified}`;
  const chunkLen = (i) => Math.min(job.chunkSize, file.size - i * job.chunkSize);

  async function api(path, opts) {
    const r = await fetch(path, opts);
    if (!r.ok) {
      let msg = `Ошибка ${r.status}`;
      try { msg = (await r.json()).error || msg; } catch { /* ответ без JSON */ }
      throw Object.assign(new Error(msg), { status: r.status });
    }
    return r.status === 204 ? null : r.json();
  }

  function note(text, isError = false) {
    el.note.textContent = text || '';
    el.note.classList.toggle('error', !!isError);
  }

  // ---------- интерфейс ----------
  const BADGES = {
    prepare: 'Подготовка', upload: 'Загрузка частей', paused: 'Пауза',
    queued: 'Ожидание очереди', process: 'Обработка', done: 'Готово', error: 'Ошибка',
  };

  function setPhase(p) {
    phase = p;
    const key = p === 'process' && job && job.queued ? 'queued' : p;
    el.badge.textContent = BADGES[key] || '';
    el.badge.dataset.phase = key === 'paused' ? 'prepare' : key;
    el.job.hidden = p === 'idle';

    const uploading = p === 'upload' || p === 'paused' || p === 'prepare';
    el.start.hidden = !(p === 'idle' || (p === 'error' && !job)); // повторный запуск, только если задача не создалась
    el.pause.hidden = !(p === 'upload' || p === 'paused');
    el.pause.textContent = p === 'paused' ? 'Продолжить' : 'Пауза';
    el.cancel.hidden = !(uploading || p === 'process');
    el.mapWrap.hidden = !uploading;
    el.result.hidden = !(p === 'done' || p === 'error');
    el.dl.hidden = p !== 'done';
    el.clean.textContent = p === 'done' ? 'Удалить временные файлы' : 'Очистить и закрыть';
    el.l1.textContent = p === 'process' || p === 'done' ? 'Обработка' : 'Передано';
    el.l2.textContent = p === 'process' || p === 'done' ? 'Файл' : 'Скорость';
    el.l3.textContent = p === 'done' ? 'Размер результата' : 'Осталось';
    lockInputs(p !== 'idle' && p !== 'error');
    render();
  }
  let uploadFailed = false;

  function lockInputs(locked) {
    el.file.disabled = locked;
    el.ext.disabled = locked;
    el.mode.disabled = locked;
    el.drop.style.pointerEvents = locked ? 'none' : '';
  }

  function updateStartEnabled() {
    el.start.disabled = !file;
  }

  function render() {
    if (phase === 'idle') return;
    let pct = 0;
    let indeterminate = false;

    if (phase === 'upload' || phase === 'paused' || phase === 'prepare') {
      let sent = doneBytes;
      for (const v of inflight.values()) sent += v;
      sent = Math.min(sent, file ? file.size : sent);
      pct = file && file.size ? (sent / file.size) * 100 : 0;

      const now = performance.now();
      samples.push({ t: now, b: sent });
      while (samples.length > 2 && now - samples[0].t > 6000) samples.shift();
      const a = samples[0], b = samples[samples.length - 1];
      const speed = b.t > a.t && phase === 'upload' ? ((b.b - a.b) / (b.t - a.t)) * 1000 : 0;

      el.sDone.textContent = file ? `${fmtBytes(sent)} из ${fmtBytes(file.size)}` : '—';
      el.sSpeed.textContent = speed > 0 ? `${fmtBytes(speed)}/с` : '—';
      el.sEta.textContent = speed > 0 && file ? fmtTime((file.size - sent) / speed) : '—';
      if (states) {
        let d = 0;
        for (const s of states) if (s === S.DONE) d++;
        el.sChunks.textContent = `${d} из ${states.length}`;
      }
      drawMap();
    } else if (job) {
      pct = job.progress || 0;
      indeterminate = phase === 'process' && job.mode !== 'rename' && pct === 0;
      el.sDone.textContent = phase === 'done' ? 'Завершена' : job.queued ? 'В очереди' : `${Math.round(pct)}%`;
      el.sSpeed.textContent = job.outputName || job.filename;
      el.sEta.textContent = phase === 'done' && job.outputSize != null ? fmtBytes(job.outputSize) : '—';
      el.sChunks.textContent = `${job.receivedCount} из ${job.totalChunks}`;
      if (phase === 'done') pct = 100;
    }

    pct = Math.max(0, Math.min(100, pct));
    el.pct.textContent = `${Math.floor(pct)}%`;
    el.barFill.style.width = `${pct}%`;
    el.bar.classList.toggle('indeterminate', indeterminate);
    el.bar.setAttribute('aria-valuenow', String(Math.floor(pct)));
  }

  function drawMap() {
    if (!states || !el.map.clientWidth) return;
    const dpr = window.devicePixelRatio || 1;
    const width = el.map.clientWidth;
    const gap = 2;
    let cell = 14;
    let cols = 1, rows = 1;
    for (; cell >= 2; cell--) {
      cols = Math.max(1, Math.floor((width + gap) / (cell + gap)));
      rows = Math.ceil(states.length / cols);
      if (rows * (cell + gap) <= 180) break;
    }
    const height = rows * (cell + gap) - gap;
    if (el.map.width !== Math.round(width * dpr) || el.map.height !== Math.round(height * dpr)) {
      el.map.width = Math.round(width * dpr);
      el.map.height = Math.round(height * dpr);
      el.map.style.height = `${height}px`;
    }
    const ctx = el.map.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    for (let i = 0; i < states.length; i++) {
      ctx.fillStyle = COLORS[states[i]];
      ctx.fillRect((i % cols) * (cell + gap), Math.floor(i / cols) * (cell + gap), cell, cell);
    }
  }

  // ---------- выбор файла ----------
  function setFile(f) {
    file = f || null;
    if (file) {
      el.dropTitle.textContent = file.name;
      el.dropMeta.textContent = `${fmtBytes(file.size)} · ${Math.ceil(file.size / cfg.chunkSize)} частей по ${fmtBytes(cfg.chunkSize)}`;
    } else {
      el.dropTitle.textContent = 'Выберите файл или перетащите сюда';
      el.dropMeta.textContent = 'Ограничения по размеру в приложении нет';
    }
    updateStartEnabled();
  }

  el.file.addEventListener('change', () => setFile(el.file.files[0]));
  ['dragenter', 'dragover'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.add('over'); }));
  ['dragleave', 'drop'].forEach((ev) => el.drop.addEventListener(ev, (e) => { e.preventDefault(); el.drop.classList.remove('over'); }));
  el.drop.addEventListener('drop', (e) => { if (e.dataTransfer.files[0]) setFile(e.dataTransfer.files[0]); });
  el.mode.addEventListener('change', () => (el.modeHint.textContent = HINTS[el.mode.value]));

  // ---------- загрузка по частям ----------
  async function startUpload() {
    note('');
    uploadFailed = false;
    const ext = el.ext.value.trim().toLowerCase().replace(/^\./, '');
    if (!/^[a-z0-9]{1,10}$/.test(ext)) return note('Укажите расширение: латиница и цифры, до 10 символов.', true);

    job = null;
    setPhase('prepare');
    const key = resumeKey(file);
    try {
      // Докачка: тот же файл + те же параметры → продолжаем прежнюю задачу
      const savedId = localStorage.getItem(key);
      if (savedId) {
        try {
          const j = await api(`/api/jobs/${savedId}`);
          if (j.status === 'uploading' && j.size === file.size && j.targetExt === ext && j.mode === el.mode.value) job = j;
          else await api(`/api/jobs/${savedId}`, { method: 'DELETE' }).catch(() => {});
        } catch { /* задача уже очищена на сервере */ }
        if (!job) localStorage.removeItem(key);
      }
      if (!job) {
        job = await api('/api/jobs', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ filename: file.name, size: file.size, targetExt: ext, mode: el.mode.value }),
        });
      }
      localStorage.setItem(key, job.id);
      localStorage.setItem(LAST, job.id);

      states = new Uint8Array(job.totalChunks);
      doneBytes = 0;
      for (const i of job.received || []) { states[i] = S.DONE; doneBytes += chunkLen(i); }
      if (doneBytes > 0) note(`Найдена незавершённая загрузка: продолжаем с места остановки (${fmtBytes(doneBytes)} уже на сервере).`);
      runUploader();
    } catch (e) {
      failEarly(e.message);
    }
  }

  function failEarly(message) {
    job = null;
    setPhase('error');
    note(message, true);
  }

  function putChunk(i) {
    return new Promise((resolve, reject) => {
      const start = i * job.chunkSize;
      const blob = file.slice(start, start + chunkLen(i)); // Slice API: файл не читается в память целиком
      const x = new XMLHttpRequest();
      xhrs.add(x);
      x.open('PUT', `/api/jobs/${job.id}/chunks/${i}`);
      x.setRequestHeader('Content-Type', 'application/octet-stream');
      x.timeout = 10 * 60 * 1000;
      inflight.set(i, 0);
      x.upload.onprogress = (e) => inflight.set(i, e.loaded);
      x.onload = () => {
        xhrs.delete(x);
        if (x.status >= 200 && x.status < 300) return resolve();
        let msg = `HTTP ${x.status}`;
        try { msg = JSON.parse(x.responseText).error || msg; } catch { /* не JSON */ }
        reject(Object.assign(new Error(msg), { status: x.status }));
      };
      x.onerror = () => { xhrs.delete(x); reject(new Error('Сетевая ошибка')); };
      x.ontimeout = () => { xhrs.delete(x); reject(new Error('Таймаут передачи части')); };
      x.onabort = () => { xhrs.delete(x); reject(Object.assign(new Error('abort'), { aborted: true })); };
      x.send(blob);
    });
  }

  async function backoff(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (stop) throw Object.assign(new Error('abort'), { aborted: true });
      await sleep(200);
    }
  }

  // Повтор только упавшей части, остальные части не затрагиваются
  async function sendWithRetry(i) {
    for (let attempt = 0; ; ) {
      try {
        await putChunk(i);
        return;
      } catch (e) {
        if (e.aborted) throw e;
        const fatal = e.status >= 400 && e.status < 500 && e.status !== 408 && e.status !== 429;
        if (fatal || ++attempt >= MAX_ATTEMPTS) throw e;
        await backoff(Math.min(1000 * 2 ** attempt, 15000));
      }
    }
  }

  async function runUploader() {
    stop = false;
    paused = false;
    running = true;
    samples = [];
    uploadFailed = false;
    for (let i = 0; i < states.length; i++) if (states[i] === S.FAIL) states[i] = S.PENDING;
    setPhase('upload');

    let next = 0;
    let haltError = null;
    const takeIndex = () => {
      while (next < states.length && states[next] !== S.PENDING) next++;
      return next < states.length ? next++ : -1;
    };

    const worker = async () => {
      for (;;) {
        if (stop) return;
        const i = takeIndex();
        if (i < 0) return;
        states[i] = S.FLIGHT;
        try {
          await sendWithRetry(i);
          states[i] = S.DONE;
          doneBytes += chunkLen(i);
          inflight.delete(i);
        } catch (e) {
          inflight.delete(i);
          if (e.aborted) { states[i] = S.PENDING; return; }
          states[i] = S.FAIL;
          if (!haltError) haltError = e;
          stop = true;
          xhrs.forEach((x) => x.abort());
          return;
        }
      }
    };
    await Promise.all(Array.from({ length: cfg.parallel }, worker));
    running = false;
    inflight.clear();

    if (haltError) {
      uploadFailed = true;
      paused = true;
      setPhase('paused');
      note(`Часть не отправилась: ${haltError.message}. Проверьте соединение и нажмите «Продолжить» — уже загруженное не пропадёт.`, true);
      return;
    }
    if (paused) { setPhase('paused'); return; }
    if (states.every((s) => s === S.DONE)) await finishUpload();
  }

  function togglePause() {
    if (phase === 'upload') {
      paused = true;
      stop = true;
      xhrs.forEach((x) => x.abort());
      note('Пауза. Уже загруженные части сохранены на сервере.');
    } else if (phase === 'paused' && !running) {
      note('');
      runUploader();
    }
  }

  async function finishUpload() {
    setPhase('prepare');
    try {
      job = await api(`/api/jobs/${job.id}/process`, { method: 'POST' });
      localStorage.removeItem(resumeKey(file));
      note('');
      startPolling();
    } catch (e) {
      uploadFailed = false;
      setPhase('error');
      note(e.message, true);
    }
  }

  // ---------- статус обработки ----------
  function startPolling() {
    stopPolling();
    const tick = async () => {
      try {
        job = await api(`/api/jobs/${job.id}`);
      } catch (e) {
        if (e.status === 404) { stopPolling(); resetAll('Задача удалена на сервере.'); }
        return;
      }
      if (job.status === 'processing') { setPhase('process'); }
      else if (job.status === 'done') { stopPolling(); el.dl.href = `/api/jobs/${job.id}/download`; el.dl.setAttribute('download', job.outputName || ''); setPhase('done'); note(`Готово: ${job.outputName}`); }
      else if (job.status === 'error') { stopPolling(); uploadFailed = false; setPhase('error'); note(job.error || 'Ошибка обработки', true); }
    };
    tick();
    poll = setInterval(tick, 1000);
  }
  function stopPolling() { if (poll) clearInterval(poll); poll = null; }

  // ---------- очистка ----------
  async function purge() {
    const id = job && job.id;
    if (id) await api(`/api/jobs/${id}`, { method: 'DELETE' }).catch(() => {});
    if (file) localStorage.removeItem(resumeKey(file));
    localStorage.removeItem(LAST);
    resetAll('Временные файлы удалены.');
  }

  function resetAll(message = '') {
    stop = true;
    xhrs.forEach((x) => x.abort());
    stopPolling();
    job = null; states = null; doneBytes = 0; inflight.clear(); uploadFailed = false; paused = false;
    setFile(null);
    el.file.value = '';
    note('');
    setPhase('idle');
    el.lastNote.textContent = message;
  }

  el.start.addEventListener('click', () => { el.lastNote.textContent = ''; startUpload(); });
  el.pause.addEventListener('click', togglePause);
  el.cancel.addEventListener('click', () => {
    if (confirm('Отменить обработку и удалить временные файлы на сервере?')) purge();
  });
  el.clean.addEventListener('click', purge);
  el.again.addEventListener('click', () => {
    // «Новый файл»: результат остаётся на сервере до очистки по TTL
    const keep = job && job.status === 'done' ? 'Предыдущий результат остаётся на сервере до автоочистки.' : '';
    resetAll(keep);
  });

  window.addEventListener('resize', () => { if (states) drawMap(); });
  setInterval(render, 250);

  // ---------- старт ----------
  (async function init() {
    el.modeHint.textContent = HINTS[el.mode.value];
    try { cfg = { ...cfg, ...(await api('/api/config')) }; } catch { /* сервер недоступен */ }
    if (!cfg.ffmpeg) {
      el.mode.querySelector('[value="remux"]').disabled = true;
      el.mode.querySelector('[value="transcode"]').disabled = true;
      el.mode.value = 'rename';
      el.modeHint.textContent = 'FFmpeg не найден на сервере — доступна только смена расширения.';
    }
    // Вернуться к задаче после перезагрузки страницы
    const last = localStorage.getItem(LAST);
    if (!last) return;
    try {
      const j = await api(`/api/jobs/${last}`);
      job = j;
      if (j.status === 'uploading') {
        job = null;
        el.ext.value = j.targetExt;
        el.mode.value = j.mode;
        el.modeHint.textContent = HINTS[j.mode];
        el.lastNote.textContent = `Есть незавершённая загрузка «${j.filename}» (${j.receivedCount} из ${j.totalChunks} частей). Выберите тот же файл и нажмите «Начать» — загрузка продолжится с места остановки.`;
      } else {
        el.dl.href = `/api/jobs/${j.id}/download`;
        startPolling();
      }
    } catch {
      localStorage.removeItem(LAST);
    }
  })();
})();
