'use strict';
const express = require('express');
const path = require('path');
const config = require('./config');
const store = require('./store');
const cleanup = require('./cleanup');
const converter = require('./convert');
const api = require('./api');

async function main() {
  await store.init();

  const app = express();
  app.disable('x-powered-by');
  app.use('/api', api);
  app.use(express.static(path.join(__dirname, '..', 'public')));

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    const status = err.status || 500;
    if (status >= 500) console.error(err);
    if (res.headersSent) return res.end();
    res.status(status).json({ error: err.message || 'Внутренняя ошибка' });
  });

  const server = app.listen(config.port, () => {
    console.log(`BigConv: http://localhost:${config.port}`);
    console.log(`Данные: ${config.dataDir}`);
    console.log(`Часть: ${Math.round(config.chunkSize / 2 ** 20)} МБ, лимит размера: ${config.maxFileBytes > 0 ? config.maxFileBytes + ' байт' : 'нет'}`);
    console.log(`FFmpeg: ${converter.ffmpegAvailable ? 'найден' : 'НЕ найден (доступна только смена расширения)'}`);
  });

  // Большие файлы и медленные каналы: никаких серверных таймаутов на запрос
  server.requestTimeout = 0;
  server.timeout = 0;
  server.keepAliveTimeout = 75_000;

  cleanup.start();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
