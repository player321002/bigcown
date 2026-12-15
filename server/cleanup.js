'use strict';
const config = require('./config');
const store = require('./store');
const converter = require('./convert');

const HOUR = 3600 * 1000;

/** Удаляет старые задачи, чтобы диск не переполнялся. Ручная очистка — DELETE /api/jobs/:id. */
async function sweep() {
  const now = Date.now();
  for (const job of store.all()) {
    const age = now - job.updatedAt;
    const finished = job.status === 'done' || job.status === 'error';
    const staleFinished = finished && config.ttlDoneHours > 0 && age > config.ttlDoneHours * HOUR;
    const staleUpload = job.status === 'uploading' && config.ttlAbandonedHours > 0 && age > config.ttlAbandonedHours * HOUR;
    if (staleFinished || staleUpload) {
      await converter.purge(job.id).catch(() => {});
      console.log(`[cleanup] удалена задача ${job.id} (${job.status})`);
    }
  }
}

function start() {
  sweep();
  setInterval(sweep, config.cleanupIntervalMin * 60 * 1000).unref();
}

module.exports = { start, sweep };
