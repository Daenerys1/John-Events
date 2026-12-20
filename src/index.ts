import { loadConfig } from './config.js';
import { startDailyBackups } from './db/backup.js';
import { openDb, sqliteOf } from './db/client.js';
import { EventBot } from './discord/bot.js';
import { log } from './util/log.js';
import { buildServer } from './web/server.js';

const config = loadConfig();
const db = openDb(config.databasePath);
const bot = new EventBot(config, db);
const stopBackups = startDailyBackups(sqliteOf(db), config.databasePath);

async function shutdown(signal: string) {
  log.info(`${signal} received, shutting down`);
  stopBackups();
  await bot.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('Unhandled rejection', e));

await bot.start();

if (config.web) {
  const app = await buildServer({ config, ...bot.services, actions: bot.actions, directory: bot.directory });
  await app.listen({ port: config.web.port, host: config.web.host });
  log.info(`Settings website on port ${config.web.port} (${config.websiteUrl})`);
} else {
  log.info('Settings website is off (set WEBSITE_URL, DISCORD_CLIENT_ID, DISCORD_CLIENT_SECRET, SESSION_SECRET to turn it on)');
}
