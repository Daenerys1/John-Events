import { loadConfig } from './config.js';
import { openDb } from './db/client.js';
import { EventBot } from './discord/bot.js';
import { log } from './util/log.js';

const config = loadConfig();
const db = openDb(config.databasePath);
const bot = new EventBot(config, db);

async function shutdown(signal: string) {
  log.info(`${signal} received, shutting down`);
  await bot.stop().catch(() => undefined);
  process.exit(0);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('unhandledRejection', (e) => log.error('Unhandled rejection', e));

await bot.start();
