'use strict';
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

/*
 * Хранилище задач: Map в памяти + meta.json в папке каждой задачи.
 * Структура на диске:
 *   DATA_DIR/jobs/<id>/meta.json    — состояние (какие части получены и т.д.)
 *   DATA_DIR/jobs/<id>/source.bin   — исходный файл (части пишутся сразу по своим смещениям)
 *   DATA_DIR/jobs/<id>/output.<ext> — результат
 * После перезапуска сервера незавершённые загрузки продолжаются с того же места.
 */

const jobsDir = path.join(config.dataDir, 'jobs');
const jobs = new Map();
const chains = new Map(); // очередь записей meta.json на задачу
const ID_RE = /^[0-9a-f]{32}$/;

const jobDir = (id) => path.join(jobsDir, id);
const sourcePath = (id) => path.join(jobDir(id), 'source.bin');
const outputPath = (job) => path.join(jobDir(job.id), `output.${job.targetExt}`);

async function init() {
  await fsp.mkdir(jobsDir, { recursive: true });
  for (const name of await fsp.readdir(jobsDir)) {
    if (!ID_RE.test(name)) continue;
    try {
      const raw = JSON.parse(await fsp.readFile(path.join(jobDir(name), 'meta.json'), 'utf8'));
      const job = { ...raw, received: new Set(raw.received || []), queued: false };
      if (job.status === 'processing') {
        job.status = 'error';
        job.error = 'Обработка прервана перезапуском сервера. Загрузите файл заново.';
      }
      jobs.set(job.id, job);
    } catch {
      await fsp.rm(jobDir(name), { recursive: true, force: true }); // папка-сирота без meta.json
    }
  }
}

async function create({ filename, size, targetExt, mode, chunkSize }) {
  const id = crypto.randomBytes(16).toString('hex');
  const now = Date.now();
  const job = {
    id,
    filename,
    size,
    targetExt,
    mode,
    chunkSize,
    totalChunks: Math.ceil(size / chunkSize),
    status: 'uploading', // uploading | processing | done | error
    progress: 0,
    queued: false,
    error: null,
    outputName: null,
    outputSize: null,
    received: new Set(),
    createdAt: now,
    updatedAt: now,
  };
  await fsp.mkdir(jobDir(id), { recursive: true });
  await fsp.writeFile(sourcePath(id), ''); // пустой файл; части пишутся по смещениям (флаг r+)
  jobs.set(id, job);
  await save(job);
  return job;
}

function save(job) {
  const prev = chains.get(job.id) || Promise.resolve();
  const next = prev
    .then(async () => {
      const { cancelled, ...rest } = job;
      const data = JSON.stringify({ ...rest, received: [...job.received] });
      const tmp = path.join(jobDir(job.id), 'meta.json.tmp');
      await fsp.writeFile(tmp, data);
      await fsp.rename(tmp, path.join(jobDir(job.id), 'meta.json'));
    })
    .catch(() => {}); // папку могли удалить — это нормально
  chains.set(job.id, next);
  return next;
}

async function remove(id) {
  const job = jobs.get(id);
  if (job) job.cancelled = true;
  jobs.delete(id);
  await (chains.get(id) || Promise.resolve());
  chains.delete(id);
  await fsp.rm(jobDir(id), { recursive: true, force: true });
}

function view(job, withChunks = false) {
  return {
    id: job.id,
    filename: job.filename,
    size: job.size,
    chunkSize: job.chunkSize,
    totalChunks: job.totalChunks,
    targetExt: job.targetExt,
    mode: job.mode,
    status: job.status,
    progress: job.progress,
    queued: job.queued,
    error: job.error,
    outputName: job.outputName,
    outputSize: job.outputSize,
    receivedCount: job.received.size,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    ...(withChunks ? { received: [...job.received] } : {}),
  };
}

module.exports = {
  ID_RE,
  init,
  create,
  save,
  remove,
  view,
  jobDir,
  sourcePath,
  outputPath,
  get: (id) => jobs.get(id),
  all: () => [...jobs.values()],
};
