'use strict';
const path = require('path');

const MB = 1024 * 1024;

function num(name, def) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return def;
  const n = Number(raw);
  return Number.isFinite(n) ? n : def;
}

/**
 * Все настройки — через переменные окружения.
 * В коде НЕТ жёсткого лимита на размер файла: MAX_FILE_BYTES=0 (по умолчанию) означает «без ограничений».
 * Реальным пределом остаётся свободное место на диске (DATA_DIR) и настройки веб-сервера.
 */
module.exports = {
  port: num('PORT', 3000),
  dataDir: path.resolve(process.env.DATA_DIR || './data'),

  chunkSize: Math.round(num('CHUNK_SIZE_MB', 32) * MB), // размер части, которую режет клиент
  parallel: Math.max(1, num('UPLOAD_PARALLEL', 3)), // параллельных частей на клиенте

  maxFileBytes: num('MAX_FILE_BYTES', 0), // 0 = без ограничений (по желанию задайте, например 214748364800)
  freeSpaceFactor: num('FREE_SPACE_FACTOR', 2), // сколько свободного места нужно относительно размера файла; 0 = не проверять

  ffmpegPath: process.env.FFMPEG_PATH || 'ffmpeg',
  ffprobePath: process.env.FFPROBE_PATH || 'ffprobe',
  maxConcurrent: Math.max(1, num('CONVERT_CONCURRENCY', 1)), // одновременных обработок

  deleteSourceAfterConvert: process.env.DELETE_SOURCE_AFTER_CONVERT !== 'false',

  // Автоочистка (0 = отключить правило)
  ttlDoneHours: num('TTL_DONE_HOURS', 24), // готовые и упавшие задачи
  ttlAbandonedHours: num('TTL_ABANDONED_HOURS', 48), // заброшенные незавершённые загрузки
  cleanupIntervalMin: Math.max(1, num('CLEANUP_INTERVAL_MIN', 10)),
};
