'use strict';
const express = require('express');
const fs = require('fs');
const fsp = fs.promises;
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const config = require('./config');
const store = require('./store');
const converter = require('./convert');

const router = express.Router();
const MODES = ['rename', 'remux', 'transcode'];

const httpError = (status, message) => Object.assign(new Error(message), { status });

router.param('id', (req, res, next, id) => {
  if (!store.ID_RE.test(id)) return next(httpError(400, 'Некорректный id задачи'));
  const job = store.get(id);
  if (!job) return next(httpError(404, 'Задача не найдена (возможно, уже очищена)'));
  req.job = job;
  next();
});

router.get('/config', (req, res) => {
  res.json({
    chunkSize: config.chunkSize,
    parallel: config.parallel,
    maxFileBytes: config.maxFileBytes,
    ffmpeg: converter.ffmpegAvailable,
  });
});

async function ensureFreeSpace(size, mode) {
  if (!config.freeSpaceFactor) return;
  const factor = mode === 'rename' ? 1 : config.freeSpaceFactor;
  const st = await fsp.statfs(config.dataDir);
  const free = Number(st.bavail) * Number(st.bsize);
  if (free < size * factor) {
    throw httpError(507, `Недостаточно места на диске: нужно около ${Math.ceil((size * factor) / 2 ** 30)} ГБ, свободно ${Math.floor(free / 2 ** 30)} ГБ`);
  }
}

// 1. Создать задачу
router.post('/jobs', express.json({ limit: '64kb' }), async (req, res, next) => {
  try {
    const { filename, size, targetExt, mode } = req.body || {};
    const ext = String(targetExt || '').toLowerCase().replace(/^\./, '');
    if (typeof filename !== 'string' || !filename.trim()) throw httpError(400, 'Не указано имя файла');
    if (!Number.isSafeInteger(size) || size <= 0) throw httpError(400, 'Некорректный размер файла (пустые файлы не поддерживаются)');
    if (!/^[a-z0-9]{1,10}$/.test(ext)) throw httpError(400, 'Расширение: латиница и цифры, до 10 символов');
    if (!MODES.includes(mode)) throw httpError(400, 'Неизвестный режим');
    if (mode !== 'rename' && !converter.ffmpegAvailable) throw httpError(400, 'FFmpeg не найден на сервере: доступен только режим смены расширения');
    if (config.maxFileBytes > 0 && size > config.maxFileBytes) throw httpError(413, 'Файл больше лимита, заданного администратором (MAX_FILE_BYTES)');
    await ensureFreeSpace(size, mode);

    const safeName = filename.replace(/[\\/\u0000-\u001f]/g, '_').slice(-200);
    const job = await store.create({ filename: safeName, size, targetExt: ext, mode, chunkSize: config.chunkSize });
    res.status(201).json(store.view(job, true));
  } catch (e) {
    next(e);
  }
});

// 2. Состояние задачи (для докачки: список уже полученных частей)
router.get('/jobs/:id', (req, res) => {
  res.json(store.view(req.job, req.job.status === 'uploading'));
});

// 3. Приём одной части — поток напрямую в файл по смещению, без буферизации в RAM
router.put('/jobs/:id/chunks/:index', async (req, res, next) => {
  const job = req.job;
  try {
    if (job.status !== 'uploading') throw httpError(409, 'Загрузка этой задачи уже завершена');
    const idx = Number(req.params.index);
    if (!Number.isInteger(idx) || idx < 0 || idx >= job.totalChunks) throw httpError(400, 'Неверный номер части');

    const start = idx * job.chunkSize;
    const expected = Math.min(job.chunkSize, job.size - start);
    if (Number(req.headers['content-length']) !== expected) throw httpError(400, `Размер части должен быть ${expected} байт`);

    let got = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        got += chunk.length;
        if (got > expected) return cb(new Error('Получено больше данных, чем заявлено'));
        cb(null, chunk);
      },
    });
    const target = fs.createWriteStream(store.sourcePath(job.id), { flags: 'r+', start });

    try {
      await pipeline(req, counter, target);
    } catch (e) {
      if (e.code === 'ENOSPC') throw httpError(507, 'На сервере закончилось место на диске');
      if (e.code === 'ERR_STREAM_PREMATURE_CLOSE' || req.aborted) return res.end(); // клиент оборвал соединение (пауза) — нормально
      throw e;
    }
    if (got !== expected) throw httpError(400, 'Часть получена не полностью');

    job.received.add(idx);
    job.updatedAt = Date.now();
    store.save(job);
    res.json({ ok: true, received: job.received.size });
  } catch (e) {
    next(e);
  }
});

// 4. Все части на месте — запустить обработку
router.post('/jobs/:id/process', async (req, res, next) => {
  try {
    const job = req.job;
    if (job.status !== 'uploading') throw httpError(409, 'Задача уже обрабатывается или завершена');
    if (job.received.size !== job.totalChunks) {
      throw httpError(409, `Получено ${job.received.size} из ${job.totalChunks} частей`);
    }
    const st = await fsp.stat(store.sourcePath(job.id));
    if (st.size !== job.size) throw httpError(409, 'Размер собранного файла не совпадает с заявленным — загрузите файл заново');

    job.status = 'processing';
    job.progress = 0;
    job.updatedAt = Date.now();
    await store.save(job);
    converter.enqueue(job);
    res.json(store.view(job));
  } catch (e) {
    next(e);
  }
});

// 5. Скачать результат (потоково, с поддержкой Range/докачки)
router.get('/jobs/:id/download', (req, res, next) => {
  const job = req.job;
  if (job.status !== 'done') return next(httpError(409, 'Результат ещё не готов'));
  res.download(store.outputPath(job), job.outputName, { dotfiles: 'allow' }, (err) => {
    if (err && !res.headersSent) next(err);
  });
});

// 6. Ручная очистка: остановить обработку и удалить все временные файлы
router.delete('/jobs/:id', async (req, res, next) => {
  try {
    await converter.purge(req.job.id);
    res.status(204).end();
  } catch (e) {
    next(e);
  }
});

module.exports = router;
