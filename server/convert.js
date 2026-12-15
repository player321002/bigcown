'use strict';
const { spawn, spawnSync } = require('child_process');
const fsp = require('fs').promises;
const path = require('path');
const config = require('./config');
const store = require('./store');

/*
 * Обработка не читает файл в память:
 *  - rename    — fs.rename внутри одной папки (мгновенно, без копирования);
 *  - remux     — FFmpeg `-c copy`: переписывает контейнер, потоки не перекодируются;
 *  - transcode — FFmpeg перекодирует под выбранный формат.
 * FFmpeg запускается дочерним процессом, прогресс читается из `-progress pipe:1`.
 */

const probe = spawnSync(config.ffmpegPath, ['-version'], { stdio: 'ignore' });
const ffmpegAvailable = !probe.error && probe.status === 0;

const children = new Map(); // jobId -> ChildProcess
const queue = [];
let active = 0;

function enqueue(job) {
  job.queued = true;
  queue.push(job);
  pump();
}

function pump() {
  while (active < config.maxConcurrent && queue.length) {
    const job = queue.shift();
    if (job.cancelled) continue;
    active++;
    job.queued = false;
    convert(job)
      .catch(() => {})
      .finally(() => {
        active--;
        pump();
      });
  }
}

function probeDuration(src) {
  return new Promise((resolve) => {
    const p = spawn(
      config.ffprobePath,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=noprint_wrappers=1:nokey=1', src],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let out = '';
    p.stdout.on('data', (d) => (out += d));
    p.on('error', () => resolve(0));
    p.on('close', () => {
      const n = parseFloat(out);
      resolve(Number.isFinite(n) ? n : 0);
    });
  });
}

async function runFfmpeg(job, src, out) {
  const duration = await probeDuration(src);
  const args = ['-nostdin', '-y', '-hide_banner', '-loglevel', 'error', '-progress', 'pipe:1', '-nostats', '-i', src];
  if (job.mode === 'remux') args.push('-map', '0:v?', '-map', '0:a?', '-c', 'copy');
  args.push(out); // формат выходного контейнера FFmpeg выбирает по расширению

  await new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    children.set(job.id, child);

    let errTail = '';
    child.stderr.on('data', (d) => (errTail = (errTail + d).slice(-4000)));

    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line); // у FFmpeg оба поля в микросекундах
        if (m && duration > 0) {
          job.progress = Math.min(99, Math.floor((Number(m[1]) / 1e6 / duration) * 100));
        }
      }
    });

    child.on('error', (e) => {
      children.delete(job.id);
      reject(new Error(`Не удалось запустить FFmpeg: ${e.message}`));
    });
    child.on('close', (code) => {
      children.delete(job.id);
      if (code === 0) return resolve();
      reject(new Error(job.cancelled ? 'Отменено' : errTail.trim() || `FFmpeg завершился с кодом ${code}`));
    });
  });
}

async function convert(job) {
  const src = store.sourcePath(job.id);
  const out = store.outputPath(job);
  const base = path.parse(job.filename).name || 'file';

  try {
    if (job.mode === 'rename') {
      await fsp.rename(src, out);
    } else {
      if (!ffmpegAvailable) throw new Error('FFmpeg не найден на сервере');
      await runFfmpeg(job, src, out);
      if (config.deleteSourceAfterConvert) await fsp.rm(src, { force: true });
    }
    const st = await fsp.stat(out);
    job.outputName = `${base}.${job.targetExt}`;
    job.outputSize = st.size;
    job.progress = 100;
    job.status = 'done';
    job.error = null;
  } catch (e) {
    if (job.cancelled) return;
    job.status = 'error';
    job.error = e.message;
    await fsp.rm(out, { force: true }).catch(() => {});
  }
  job.updatedAt = Date.now();
  await store.save(job);
}

function kill(id) {
  const c = children.get(id);
  if (c) c.kill('SIGKILL');
}

/** Остановить обработку и удалить все файлы задачи. */
async function purge(id) {
  const job = store.get(id);
  if (job) job.cancelled = true;
  kill(id);
  await store.remove(id);
}

module.exports = { ffmpegAvailable, enqueue, purge };
